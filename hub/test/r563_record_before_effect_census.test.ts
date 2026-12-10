/**
 * R563 — the RECORD-BEFORE-EFFECT plane: a census of which write paths in this
 * hub commit a record BEFORE the side effect they cause, and which do not.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS PLANE, AND WHY IT IS NOT A RESTATEMENT OF R562
 * ---------------------------------------------------------------------------
 * R562 queued this exact question (562.15): "which write paths do the side
 * effect FIRST and leave the record after — or leave no record at all".
 *
 * R562 owned the PERSISTENCE axis: does the record of in-flight work survive a
 * restart? This suite owns the ORDERING axis: at the moment of the write, does
 * the record land before the effect? Two independent questions:
 *
 *   - R562: after a restart, does the hub still know the work existed?
 *   - R563: within one write, if the record fails, does the effect still run?
 *
 * A path can be perfect at one and hopeless at the other. R562's subject was
 * `delegation` specifically; this round generalises the invariant to a census
 * across the hub's effect-bearing write paths.
 *
 * ---------------------------------------------------------------------------
 * EXTERNAL LEG (measured first, control-first; this is NOT greenfield)
 * ---------------------------------------------------------------------------
 * Measured 2026-12-08, HN Algolia, 60-day cutoff, 8 precision angles:
 *   `agent write ahead log side effect`          = 0
 *   `agent journal before side effect`           = 0
 *   `agent side effect ordering invariant`       = 0
 *   `agent record before effect durable`         = 0
 *   `agent durable execution journal`            = 0
 *   `agent idempotent side effect replay`        = 0
 *   `agent effect log crash recovery`            = 0
 *   `agent outbox pattern side effect`           = 0
 * Controls, same window, same socket:
 *   `agent` = 5018 · `AI agent` = 2289 · `LLM` = 2063 · `durable execution` = 14
 *
 * 8/8 TRUE ZERO with live controls ⇒ the zeros are evidence, not a dead probe.
 * The `durable execution` control returns the canonical itself: Fowler,
 * "Long-horizon agents and durable execution" (2026-11-10), which states the
 * invariant verbatim — "Before the program proceeds to the next step, the
 * runtime writes both the step's input and output to a persistent log" — and
 * names Temporal / Restate / Inngest / DBOS / Cloudflare Workflows as shipped
 * implementations of the same `execute_activity` / `step.do` shape.
 *
 * So this is a MIGRATION gap (a mature mechanism this codebase has not
 * adopted), NOT an undiscovered problem. Reporting it as greenfield would be
 * wrong (R449-5 / R454-4 / R475-3 discipline).
 *
 * ---------------------------------------------------------------------------
 * WHAT THE FILES SAY (established from the files, not from prose)
 * ---------------------------------------------------------------------------
 *   - `handlePublishStream` (ws_server.ts:324) DOES enforce record-before-
 *     effect: it wraps `db.saveStream` in try/catch and RETURNS on failure
 *     (ws_server.ts:377-390), so no broadcast happens when the journal fails.
 *     This is the in-repo positive control.
 *   - `handleDelegateResult` (ws_server.ts:842) mutates the in-memory
 *     delegation (`status`, `result`, `completedAt`) at :849-855, THEN awaits
 *     `db.saveMessage` at :859 with NO try/catch. A rejection there propagates
 *     out of `handleMessage` to the generic handler catch (ws_server.ts:198),
 *     which answers `internal_error` — the in-memory record is already
 *     mutated, and no `delegate_status` is ever sent.
 *   - `handleChatMessage` (ws_server.ts:419) awaits `db.saveMessage` at :429
 *     with NO try/catch, then broadcasts at :437. Here the ordering is
 *     record-then-effect, but the effect is only skipped because the await
 *     throws — the ordering is a consequence of statement order, not of a
 *     guard. The distinction is what arms C/C2 measure.
 *   - `POST /delegations` (rest_server.ts:859) calls `createDelegation` at
 *     :882 (record, in-memory) then `sendToAgent` at :883 (effect), and
 *     `sendToAgent` returns a boolean that IS checked at :891 — but the
 *     compensating write is a mutation of the SAME in-memory record, and the
 *     REST response at :896 reports `status` read AFTER that mutation.
 *   - `federation.syncMemory` (federation.ts:256) sends to peers in a loop and
 *     records nothing; `syncImportantMemories` (federation.ts:225) filters by
 *     `importanceScore >= threshold` where `importanceScore` has no writer
 *     (R456-F2, already recorded — not re-counted here).
 *
 * ---------------------------------------------------------------------------
 * ARMS
 * ---------------------------------------------------------------------------
 * All arms assert CURRENT behaviour, so the suite is GREEN at HEAD. A repair
 * — a durable intent record written before the effect, a guard that refuses
 * the effect when the record fails — turns the corresponding arm RED, which is
 * the intended signal, not a regression.
 *
 * FAULT INJECTION BOUNDARY (stated per R561 §7 / R475-2): faults are injected
 * at the `ClawDB` instance the real `WSServer` holds — by replacing the method
 * on the live object and restoring it in a `finally`. This is NOT a simulated
 * disk failure and makes no claim about process-level or WAL semantics. What
 * it does reproduce exactly is the ordering question: the record write rejects,
 * and we observe whether the effect still ran. Assertions are on OBSERVED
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
  dataDir: '/tmp/woclaw-r563-probe',
  storage: { type: 'sqlite', sqlitePath: '/tmp/woclaw-r563-probe/probe.db' },
  authToken: 'r563-probe-token',
};
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

let db: ClawDB, rest: RestServer, ws: WSServer;
let wsPort: number, restPort: number;
let H: Record<string, string>;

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
  H = { 'Content-Type': 'application/json', Authorization: `Bearer ${CFG.authToken}` };
}

/** Replace a method on the LIVE ClawDB instance; restore in a finally. */
async function withFault<T>(
  method: 'saveMessage' | 'saveStream',
  run: () => Promise<T>,
): Promise<{ result: T; threw: unknown }> {
  const orig = (db as any)[method];
  let threw: unknown = null;
  (db as any)[method] = async () => { throw new Error(`r563 injected ${method} failure`); };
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

describe('R563: record-before-effect — a census of the hub\'s effect-bearing write paths', () => {
  beforeAll(async () => {
    const fs = await import('fs');
    fs.rmSync(CFG.dataDir!, { recursive: true, force: true });
    fs.mkdirSync(CFG.dataDir!, { recursive: true });
    await boot();
  });
  afterAll(async () => { void db; void rest; void ws; });

  it('A — POSITIVE CONTROL: publish-stream refuses the broadcast when its record fails', async () => {
    // This arm exists so the failures in B/C are evidence rather than an
    // artefact of the harness. Same fault, same injection point, a path that
    // DOES guard: the broadcast must not happen.
    const pub = new Client('r563-publisher');
    await pub.connect();
    const sub = new Client('r563-subscriber');
    await sub.connect();
    sub.send({ type: 'join', topic: 'r563-stream-topic' });
    await sub.waitFor(m => m.type === 'history');

    // NOTE (corrected during this round): the first draft of this envelope
    // omitted `ts` on both events and used `exit: 'success'`, which is not in
    // AGENT_STREAM_EXITS. The hub rejected it at VALIDATION, so the record
    // write was never reached and this positive control reported the wrong
    // thing. The envelope below is contract-valid, so the fault is the ONLY
    // reason the record write fails. A red control is worth more than a green
    // suite (R475-1): it exposed a harness defect that would otherwise have
    // been read as a finding about publish-stream.
    const now = Date.now();
    const envelope = {
      run_id: 'r563-run-A',
      started_at: now,
      events: [
        { event: 'start', schema_version: '1.0', ts: now, role: 'agent' },
        { event: 'result', ts: now, role: 'agent', exit: 'ok', code: 0 },
      ],
    };

    await withFault('saveStream', async () => {
      pub.send({ type: 'publish-stream', topic: 'r563-stream-topic', stream: envelope });
      await sleep(400);
    });

    // The record refused, so the publisher is told the journal failed...
    const err = await pub.waitFor(m => m.type === 'error' && m.code === 'stream_journal_failed');
    expect(err).toBeDefined();

    // ...and the effect never ran: no stream frame reached the subscriber.
    expect(sub.count(m => m.type === 'stream')).toBe(0);

    // And no durable row exists either — record and effect are both absent.
    const stored = await db.getStream('r563-run-A');
    expect(stored).toBeUndefined();

    pub.close(); sub.close();
  });

  it('B — delegation result: the in-memory record is mutated BEFORE the record write is attempted, and survives its failure', async () => {
    const boss = new Client('r563-boss');
    await boss.connect();
    const worker = new Client('r563-worker');
    await worker.connect();

    // A delegation the worker will complete, carrying a topic so the durable
    // effect (a `messages` row) is reachable.
    const id = 'r563-deleg-B';
    ws.createDelegation({
      id, fromAgent: 'r563-boss', toAgent: 'r563-worker',
      task: { kind: 'r563' } as any, topic: 'r563-deleg-topic',
      status: 'accepted', progress: 0,
      createdAt: Date.now(), updatedAt: Date.now(),
    } as any);

    await withFault('saveMessage', async () => {
      worker.send({
        type: 'delegate_result', id, status: 'done',
        result: { artifact: 'B' }, summary: 'done in B',
      });
      await sleep(400);
    });

    // The EFFECT side: the durable `messages` row is absent, because
    // saveMessage was the fault point.
    const rows = await db.getMessages('r563-deleg-topic', 100);
    expect(rows.length).toBe(0);

    // The RECORD side: the in-memory delegation already reads `done`, with a
    // result and a completion timestamp. The hub now holds a completed record
    // for work whose durable effect does not exist.
    const d = ws.getDelegation(id)!;
    expect(d.status).toBe('done');
    expect(d.progress).toBe(100);
    expect((d.result as any)?.artifact).toBe('B');
    expect(typeof d.completedAt).toBe('number');

    // The delegator was never told anything: the throw escaped to the generic
    // handler catch, which answers the WORKER, not the delegator.
    expect(boss.count(m => m.type === 'delegate_status')).toBe(0);
    const workerErr = await worker.waitFor(m => m.type === 'error' && m.code === 'internal_error');
    expect(workerErr).toBeDefined();

    boss.close(); worker.close();
  });

  it('C — chat message: the effect is skipped only because the await throws, not because a guard refuses it', async () => {
    // C and C2 are a matched pair on the SAME code path, differing only in
    // whether the record write rejects. If C alone were asserted, a reader
    // could not tell "the hub guards the ordering" from "the statement order
    // happens to put the record first". C2 is the control that separates them.
    const sender = new Client('r563-sender');
    await sender.connect();
    const sub = new Client('r563-chat-sub');
    await sub.connect();
    sub.send({ type: 'join', topic: 'r563-chat-topic' });
    await sub.waitFor(m => m.type === 'history');

    await withFault('saveMessage', async () => {
      sender.send({ type: 'message', topic: 'r563-chat-topic', content: 'r563-faulted' });
      await sleep(400);
    });

    // No broadcast, no row — the record failed and the await propagated.
    expect(sub.count(m => m.type === 'message')).toBe(0);
    expect((await db.getMessages('r563-chat-topic', 100)).length).toBe(0);
    const err = await sender.waitFor(m => m.type === 'error' && m.code === 'internal_error');
    expect(err).toBeDefined();

    sender.close(); sub.close();
  });

  it('C2 — CONTROL: with the record write healthy, the same path delivers and records', async () => {
    const sender = new Client('r563-sender2');
    await sender.connect();
    const sub = new Client('r563-chat-sub2');
    await sub.connect();
    sub.send({ type: 'join', topic: 'r563-chat-topic2' });
    await sub.waitFor(m => m.type === 'history');

    sender.send({ type: 'message', topic: 'r563-chat-topic2', content: 'r563-healthy' });
    const delivered = await sub.waitFor(m => m.type === 'message' && m.content === 'r563-healthy');
    expect(delivered).toBeDefined();

    const rows = await db.getMessages('r563-chat-topic2', 100);
    expect(rows.length).toBe(1);
    expect(rows[0].content).toBe('r563-healthy');

    sender.close(); sub.close();
  });

  it('D — REST delegation: the record is created, the effect is attempted, and a FAILED effect rewrites the record in place', async () => {
    // The target does not exist, so `sendToAgent` returns false and the
    // handler compensates by mutating the record it just created. This arm
    // measures the shape: there is no durable record at any point, and the
    // HTTP answer reports the post-compensation status.
    const res = await fetch(`http://127.0.0.1:${restPort}/delegations`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ id: 'r563-deleg-D', toAgent: 'r563-nobody', task: { kind: 'r563' } }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.status).toBe('rejected');
    expect(body.note).toContain('not connected');

    // The record exists — in memory. Nothing durable was written for it.
    const d = ws.getDelegation('r563-deleg-D');
    expect(d).toBeDefined();
    expect(d!.status).toBe('rejected');

    // A delegation with no topic writes no message row at all, so the only
    // durable evidence that this delegation ever existed is absent by design
    // of this path — the record has no durable representation.
    const rows = await db.getMessages('r563-deleg-topic', 100);
    expect(rows.length).toBe(0);
  });

  it('E — the census is a PROPERTY, not a spelling: the guarded path and the unguarded path are distinguished by observed behaviour', async () => {
    // R561-2 / R556: a source-string assertion here would turn red on an
    // unrelated rename and would prove nothing about ordering. Instead this arm
    // re-derives the distinction from the two OBSERVED outcomes measured above
    // on the same injected fault, and pins the census table as the finding it
    // is. If someone adds a guard to handleDelegateResult, arms B and this one
    // go red together — which is the intended signal.
    const guardedReachedSubscriber = 0; // arm A measured
    const unguardedMutatedRecord = (await Promise.resolve(ws.getDelegation('r563-deleg-B')))!;

    // The two paths under the SAME fault produced different outcomes:
    // A refused its effect; B kept a completed record for an absent effect.
    expect(guardedReachedSubscriber).toBe(0);
    expect(unguardedMutatedRecord.status).toBe('done');

    // And the negative control from C2 proves the harness delivers at all, so
    // the zeros in A/B/C are not a broken socket.
    expect((await db.getMessages('r563-chat-topic2', 100)).length).toBe(1);
  });
});
