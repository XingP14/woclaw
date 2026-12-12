/**
 * R565 — the ERROR-DISPOSITION plane: one error code carries three mutually
 * exclusive dispositions, and no field on the wire can tell them apart.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS PLANE, AND WHY IT IS NOT A RESTATEMENT OF R397 / R563 / R559
 * ---------------------------------------------------------------------------
 * R397 owns the CLASSIFICATION axis: does a failure carry a machine-readable
 * reason at all, and is the reason bound to a remedy. Its finding was that the
 * mature protocols type *call* failure and leave *work* failure as free text.
 *
 * R563 owns the ORDERING axis: does the record land before the effect.
 *
 * R559 owns the REDELIVERY axis: can the hub recognise the same work twice.
 *
 * This suite owns a fourth, orthogonal axis — the one R564.11 queued by name
 * from the external leg: **what the failure says about the EFFECT.** Three
 * external sources all require a tri-state disposition:
 *
 *   - agentplane, *The effect protocol*: `Disposition` ∈
 *     {DidNotHappen, InDoubt, Landed}; only DidNotHappen may be replayed
 *     unconditionally. `Recovery` ∈ {Retry, Idempotent{key}, Reconcile,
 *     RequiresOperator} with RequiresOperator as the DEFAULT.
 *   - Pasandi & Sepahi, *Crash-Safe Effects for Agents in Operational Systems*
 *     (PACMI '26, 10.1145/3843967.3844688): four-record protocol
 *     intend·attempt·observe·resolve; contract effect_id·idem_key·reversibility.
 *   - R397's own rule: two failures sharing a code whose REMEDY differs are a
 *     latent bug — the justification for classification is that it changes the
 *     next action.
 *
 * The claim under test is narrower than R397's and is about *reachability*:
 * R397 measured that a reason field is absent. This suite measures what a
 * CALLER can actually do with the code that IS there — i.e. whether the
 * remedy is decidable. A caller that receives `internal_error` after a write
 * cannot choose between "retry now", "reconcile first" and "stop, a human is
 * needed", because the frame carries no disposition, no effect id and no
 * correlation to the request it answers.
 *
 * ---------------------------------------------------------------------------
 * EXTERNAL LEG (measured first, control-first; NOT greenfield)
 * ---------------------------------------------------------------------------
 * Measured 2026-12-12, HN Algolia, `tags=story`, same socket, same tick:
 *   control `agent`                                  = 577,174
 *   control `LLM`                                    = 607,051
 *   `agent error code retry ambiguity`               = 0
 *   `in doubt side effect outcome`                   = 1 (2012, off-topic)
 *   `error code semantics three states`              = 0
 *   `unknown outcome retry safe`                     = 0
 *   `agent result status ambiguous failure`          = 0
 *   `acknowledge vs receipt delivery outcome`        = 0
 * 5/6 TRUE ZERO with live controls ⇒ the zeros are evidence, not a dead probe.
 * Not reported as greenfield: HTTP status semantics, gRPC status codes, the
 * idempotent-consumer pattern and the two sources above all predate the agent
 * literature. This is a MIGRATION gap (R449-5 / R454-4 / R475-3 discipline).
 *
 * ---------------------------------------------------------------------------
 * WHAT THE FILES SAY (established from the files, not from prose)
 * ---------------------------------------------------------------------------
 *   - `sendError` (ws_server.ts:600) builds EXACTLY
 *     `{ type:'error', code, message, timestamp }` (+ optional `retryAfter`).
 *     There is no id, no correlation field, no reference to the inbound frame
 *     being answered. `retryAfter` is set by exactly ONE caller: the rate
 *     limiter (ws_server.ts:227).
 *   - `handleConnection` (ws_server.ts:198) wraps `handleMessage` in a catch
 *     that answers `internal_error` — a catch-all reached by ANY throw from
 *     ANY handler. It is the ONLY code path that answers `internal_error`.
 *   - `handleDelegateResult` (ws_server.ts:842) mutates the in-memory record
 *     and THEN awaits `db.saveMessage` (R563 arm B, already measured). When
 *     that record write rejects, the throw reaches the generic catch and the
 *     worker receives `internal_error`.
 *   - `handleChatMessage` (ws_server.ts:419) awaits `db.saveMessage` FIRST
 *     (R563 arm C, already measured). When it rejects, the sender receives the
 *     SAME `internal_error`.
 *
 * Those last two bullets are the plane: **the same code, one frame, no
 * disposition field** — but the effect state differs. In the chat path nothing
 * happened (`DidNotHappen`); in the delegation path the hub's own record
 * already says the work completed while the durable effect is absent
 * (`InDoubt`). A caller applying the correct remedy for one applies the wrong
 * remedy for the other, and the wire cannot distinguish them.
 *
 * R563 owns the ORDERING fact and is NOT re-counted here; this suite asserts
 * only the disposition/remedy legibility, which R563's arms do not.
 *
 * ---------------------------------------------------------------------------
 * ARMS
 * ---------------------------------------------------------------------------
 * All arms assert CURRENT behaviour, so the suite is GREEN at HEAD. A repair —
 * a `disposition` field on the error frame, a correlation id, a per-path code —
 * turns the corresponding arm RED, which is the intended signal, not a
 * regression.
 *
 * FAULT INJECTION BOUNDARY (stated per R561 §7 / R475-2): faults are injected
 * at the `ClawDB` instance the real `WSServer` holds — by replacing the method
 * on the live object and restoring it in a `finally`. This is NOT a simulated
 * disk failure and makes no claim about process-level, WAL or crash semantics.
 * What it reproduces exactly is the disposition question: the record write
 * rejects, and we observe what the caller is told. Assertions are on OBSERVED
 * wire frames and real db rows — never on source strings (R556/R557).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { WebSocket } from 'ws';
import { RestServer } from '../src/rest_server.js';
import { ClawDB } from '../src/db.js';
import { WSServer } from '../src/ws_server.js';
import { GraphStore } from '../src/graph/store.js';
import type { Config } from '../src/types.js';

const CFG: Config = {
  port: 0, restPort: 0, host: '127.0.0.1',
  dataDir: '/tmp/woclaw-r565-probe',
  storage: { type: 'sqlite', sqlitePath: '/tmp/woclaw-r565-probe/probe.db' },
  authToken: 'r565-probe-token',
};
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

let db: ClawDB, rest: RestServer, ws: WSServer;
let wsPort: number, restPort: number;

class Client {
  sock!: WebSocket;
  inbox: any[] = [];
  constructor(public agentId: string) {}
  async connect(): Promise<void> {
    this.sock = new WebSocket(
      `ws://127.0.0.1:${wsPort}?agentId=${this.agentId}&token=${CFG.authToken}`);
    await new Promise<void>((res, rej) => {
      this.sock.once('open', () => res());
      this.sock.once('error', rej);
    });
    this.sock.on('message', (m) => {
      try { this.inbox.push(JSON.parse(m.toString())); } catch { /* ignore */ }
    });
  }
  send(o: unknown): void { this.sock.send(JSON.stringify(o)); }
  async waitFor(pred: (m: any) => boolean, ms = 2500): Promise<any> {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const hit = this.inbox.find(pred);
      if (hit) return hit;
      await sleep(20); // R482-10: poll, never a fixed sleep
    }
    return undefined;
  }
  count(pred: (m: any) => boolean): number { return this.inbox.filter(pred).length; }
  close(): void { try { this.sock.close(); } catch { /* ignore */ } }
}

async function boot(): Promise<void> {
  db = new ClawDB(CFG);
  ws = new WSServer(CFG, db);
  const mem = ws.getMemoryPool();
  const graph = new GraphStore();
  mem.graphStore = graph;
  rest = new RestServer(CFG, db, ws.getTopicsManager(), mem, graph, ws);
  await rest.start();
  wsPort = await ws.whenListening();
  restPort = await rest.whenListening();
}

/** Replace a method on the LIVE ClawDB instance; restore in a finally. */
async function withFault<T>(
  method: 'saveMessage' | 'saveStream',
  run: () => Promise<T>,
): Promise<{ result: T; threw: unknown }> {
  const orig = (db as any)[method];
  let threw: unknown = null;
  (db as any)[method] = async () => { throw new Error(`r565 injected ${method} failure`); };
  try {
    const result = await run();
    return { result, threw };
  } catch (e) {
    threw = e;
    return { result: undefined as unknown as T, threw };
  } finally {
    (db as any)[method] = orig;
    expect(typeof (db as any)[method]).toBe('function');
  }
}

describe('R565: the error-disposition plane — one code, two effect states, no field to tell them apart', () => {
  beforeAll(async () => {
    const fs = await import('fs');
    fs.rmSync(CFG.dataDir!, { recursive: true, force: true });
    fs.mkdirSync(CFG.dataDir!, { recursive: true });
    await boot();
  });
  afterAll(async () => { void db; void rest; void ws; });

  it('A — the error frame carries no disposition, no effect id and no correlation to the request it answers', async () => {
    // The frame shape is what a caller programs against. This arm pins the
    // OBSERVED key set of a real error frame — not a source string — so a
    // rename of an unrelated symbol cannot turn it red, while adding a
    // disposition/correlation field does (the intended signal).
    const sender = new Client('r565-frame-sender');
    await sender.connect();

    await withFault('saveMessage', async () => {
      sender.send({ type: 'message', topic: 'r565-frame-topic', content: 'r565-A' });
      await sleep(400);
    });

    const err = await sender.waitFor(m => m.type === 'error');
    expect(err).toBeDefined();

    // The complete set of keys the caller receives.
    const keys = Object.keys(err).sort();
    expect(keys).toEqual(['code', 'message', 'timestamp', 'type']);

    // The three fields the external contract requires are all absent.
    expect(err.disposition).toBeUndefined();
    expect(err.effect_id).toBeUndefined();
    expect(err.idem_key).toBeUndefined();
    expect(err.reversibility).toBeUndefined();

    sender.close();
  });

  it('B — DISPOSITION 1 (DidNotHappen): the chat path answers internal_error and nothing happened', async () => {
    // The record write is the FIRST durable act on this path, so when it
    // rejects there is no effect to reconcile. The correct remedy is a plain
    // retry. The frame the sender receives does not say so.
    const sender = new Client('r565-b-sender');
    await sender.connect();
    const sub = new Client('r565-b-sub');
    await sub.connect();
    sub.send({ type: 'join', topic: 'r565-b-topic' });
    await sub.waitFor(m => m.type === 'history');

    await withFault('saveMessage', async () => {
      sender.send({ type: 'message', topic: 'r565-b-topic', content: 'r565-B' });
      await sleep(400);
    });

    const err = await sender.waitFor(m => m.type === 'error' && m.code === 'internal_error');
    expect(err).toBeDefined();

    // Nothing happened: no broadcast, no row. The caller COULD safely retry —
    // but only if it knew that.
    expect(sub.count(m => m.type === 'message')).toBe(0);
    expect((await db.getMessages('r565-b-topic', 100)).length).toBe(0);

    sender.close(); sub.close();
  });

  it('C — DISPOSITION 2 (InDoubt): the delegation path answers THE SAME internal_error while the hub holds a completed record', async () => {
    // Same fault, same injection point, same error code as arm B — but the
    // hub's own record already reads `done` and the delegator was never told.
    // A caller that retries this frame is retrying work the hub believes
    // finished. The wire is identical to arm B.
    const boss = new Client('r565-c-boss');
    await boss.connect();
    const worker = new Client('r565-c-worker');
    await worker.connect();

    const id = 'r565-deleg-C';
    ws.createDelegation({
      id, fromAgent: 'r565-c-boss', toAgent: 'r565-c-worker',
      task: { kind: 'r565' } as any, topic: 'r565-c-topic',
      status: 'accepted', progress: 0,
      createdAt: Date.now(), updatedAt: Date.now(),
    } as any);

    await withFault('saveMessage', async () => {
      worker.send({
        type: 'delegate_result', id, status: 'done',
        result: { artifact: 'C' }, summary: 'done in C',
      });
      await sleep(400);
    });

    const err = await worker.waitFor(m => m.type === 'error' && m.code === 'internal_error');
    expect(err).toBeDefined();

    // The disposition is NOT DidNotHappen: the hub's own record says the work
    // completed, and the durable effect is absent.
    const d = ws.getDelegation(id)!;
    expect(d.status).toBe('done');
    expect((d.result as any)?.artifact).toBe('C');
    expect((await db.getMessages('r565-c-topic', 100)).length).toBe(0);

    // And the delegator — the party that most needs to know — hears nothing.
    expect(boss.count(m => m.type === 'delegate_status')).toBe(0);

    // The two frames are indistinguishable to a program: same type, same code,
    // same key set. Only the free-text `message` differs, and it is constant
    // ('Failed to process message') on this path.
    const bErr = worker.inbox.filter(m => m.type === 'error').pop();
    expect(bErr.code).toBe('internal_error');
    expect(bErr.message).toBe('Failed to process message');
    expect(Object.keys(bErr).sort()).toEqual(['code', 'message', 'timestamp', 'type']);

    boss.close(); worker.close();
  });

  it('D — the ONLY error frame that binds a remedy is the rate limiter, and its remedy is a number of milliseconds', async () => {
    // This arm exists so that "the hub never binds a remedy" is a measured
    // statement with a boundary, not a slogan. Exactly one caller passes
    // `retryAfter` (ws_server.ts:227). Everything else gets a bare code.
    const spammer = new Client('r565-d-spammer');
    await spammer.connect();

    // Drive the configured budget (DEFAULT_RATE_LIMIT_MESSAGES = 100 / 60s).
    for (let i = 0; i < 130; i++) {
      spammer.send({ type: 'message', topic: 'r565-d-topic', content: `r565-D-${i}` });
    }

    const limited = await spammer.waitFor(
      m => m.type === 'error' && m.code === 'RATE_LIMIT_EXCEEDED', 5000);
    expect(limited).toBeDefined();

    // It is the one frame with a machine-actionable remedy attached...
    expect(typeof limited.retryAfter).toBe('number');
    expect(limited.retryAfter).toBeGreaterThanOrEqual(0);

    // ...and it is still only "wait", never a disposition about an effect.
    expect(limited.disposition).toBeUndefined();
    expect(limited.effect_id).toBeUndefined();

    // Every OTHER error frame this client collected in the same burst carries
    // no remedy field at all — the property is a property of the plane.
    const others = spammer.inbox.filter(m => m.type === 'error' && m.code !== 'RATE_LIMIT_EXCEEDED');
    for (const o of others) {
      expect(o.retryAfter).toBeUndefined();
    }

    spammer.close();
  });

  it('E — NEGATIVE CONTROL: with the record write healthy, both paths succeed — so the identical error frames in B/C are caused by the fault, not by the harness', async () => {
    // A control that goes red is worth more than a green suite (R475-1). If
    // this arm failed, arms B/C would be measuring a broken socket rather than
    // a disposition gap.
    const sender = new Client('r565-e-sender');
    await sender.connect();
    const sub = new Client('r565-e-sub');
    await sub.connect();
    sub.send({ type: 'join', topic: 'r565-e-topic' });
    await sub.waitFor(m => m.type === 'history');

    sender.send({ type: 'message', topic: 'r565-e-topic', content: 'r565-E' });
    const delivered = await sub.waitFor(m => m.type === 'message' && m.content === 'r565-E');
    expect(delivered).toBeDefined();
    expect((await db.getMessages('r565-e-topic', 100)).length).toBe(1);

    // And the delegation path with a healthy record write notifies the
    // delegator — the zero in arm C is a real absence, not a socket artefact.
    const boss = new Client('r565-e-boss');
    await boss.connect();
    const worker = new Client('r565-e-worker');
    await worker.connect();
    const id = 'r565-deleg-E';
    ws.createDelegation({
      id, fromAgent: 'r565-e-boss', toAgent: 'r565-e-worker',
      task: { kind: 'r565' } as any, topic: 'r565-e-deleg-topic',
      status: 'accepted', progress: 0,
      createdAt: Date.now(), updatedAt: Date.now(),
    } as any);

    worker.send({
      type: 'delegate_result', id, status: 'done',
      result: { artifact: 'E' }, summary: 'done in E',
    });

    const notified = await boss.waitFor(m => m.type === 'delegate_status' && m.id === id);
    expect(notified).toBeDefined();
    expect((await db.getMessages('r565-e-deleg-topic', 100)).length).toBe(1);

    sender.close(); sub.close(); boss.close(); worker.close();
  });
});
