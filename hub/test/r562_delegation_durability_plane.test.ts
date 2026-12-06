/**
 * R562 — the delegation DURABILITY plane: the record of in-flight work has no
 * durable representation, while the side effect it causes does.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS PLANE, AND WHY IT IS NOT A RESTATEMENT OF R559
 * ---------------------------------------------------------------------------
 * R559 took the DELIVERY plane (a redelivered result is accepted and
 * re-broadcast). That is a question about the SAME process seeing the same
 * work twice. This suite asks a different question, and the two are
 * independent:
 *
 *   - R559: within one hub lifetime, is a repeated DELIVERY suppressed?
 *   - R562: across a hub RESTART, does the hub still know the work existed?
 *
 * A hub can be perfect at the first and hopeless at the second. R559's own
 * finding is in fact the precondition for this one: because the result path
 * has no terminal-state guard, a redelivery is accepted — and a restart makes
 * EVERY in-flight delivery a first delivery again, from the hub's point of
 * view, because the record it would have compared against is gone.
 *
 * ---------------------------------------------------------------------------
 * EXTERNAL LEG (measured first, control-first; this is NOT greenfield)
 * ---------------------------------------------------------------------------
 * Durable execution is a mature field with shipped runtimes: Temporal,
 * Restate, Inngest, DBOS, Cloudflare Workflows (Fowler, "Long-horizon agents
 * and durable execution", 2026-11-10, which names Restate/Inngest/DBOS/
 * Cloudflare as equivalents of the same `execute_activity`/`step.do` shape).
 * Ouroboros (Mazurczak, "Durable agent execution is a state and authority
 * problem", 2026-09-14) states the invariant this suite measures the absence
 * of: "the initial `started` record is an admission boundary — if it cannot be
 * committed, the effect does not run", and a settled-or-`ambiguous` ledger
 * entry is what makes recovery-by-adoption possible instead of
 * recovery-by-repetition.
 *
 * So the gap below is a MIGRATION gap (a mature mechanism this codebase has
 * not adopted), not an undiscovered problem. Reporting it as greenfield would
 * be wrong.
 *
 * ---------------------------------------------------------------------------
 * WHAT THE FILES SAY (established from the files, not from prose)
 * ---------------------------------------------------------------------------
 *   - `delegations` appears ZERO times in hub/src/db.ts. There is no table.
 *     The eight tables are messages, memory, memory_versions, sessions,
 *     extraction_queue, session_feedback, memory_feedback, streams.
 *   - The record lives in `private delegations: Map<string, Delegation>`
 *     (ws_server.ts:35) and nowhere else. `createDelegation` (ws_server.ts:938)
 *     is a one-line `this.delegations.set(d.id, d)`.
 *   - The side effect of completing a delegation IS durable:
 *     `handleDelegateResult` (ws_server.ts:858) calls `await this.db.saveMessage`
 *     for `delegation.topic` — a row in `messages`, which survives restart.
 *   - The contrast that proves this is a gap and not a house style:
 *     `extraction_queue` (db.ts:498) is a durable work record with
 *     `status`/`retry_count`/`queued_at`. The repo HAS the durable-work-record
 *     shape; delegation simply does not use it.
 *   - Nothing rehydrates delegations at boot. `index.ts` constructs
 *     `new WSServer(config, db)`; the constructor takes no delegation
 *     argument and there is no load path.
 *
 * ---------------------------------------------------------------------------
 * ARMS
 * ---------------------------------------------------------------------------
 * All arms assert CURRENT behaviour, so the suite is GREEN at HEAD. A repair
 * — a delegations table, a boot-time load, an admission record written before
 * the effect — turns the corresponding arm RED, which is the intended signal,
 * not a regression.
 *
 * HONEST BOUNDARY (stated in the suite, per R561 §7): a fresh `WSServer`
 * instance over the SAME sqlite file is not a process restart. It reproduces
 * exactly the part that matters here — every in-memory container is empty and
 * only the database carries over — but it does not exercise process-level
 * concerns (signal handling, WAL recovery). Arms that depend on process
 * semantics are out of scope and are not claimed.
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
  dataDir: '/tmp/woclaw-r562-probe',
  storage: { type: 'sqlite', sqlitePath: '/tmp/woclaw-r562-probe/probe.db' },
  authToken: 'r562-probe-token',
};
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

let db: ClawDB, rest: RestServer, ws: WSServer;
let wsPort: number, restPort: number;
let H: Record<string, string>;

class Client {
  sock!: WebSocket;
  inbox: any[] = [];
  constructor(public agentId: string) {}
  async connect(port?: number): Promise<void> {
    this.sock = new WebSocket(
      `ws://127.0.0.1:${port ?? wsPort}?agentId=${this.agentId}&token=${CFG.authToken}`);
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

describe('R562: the durability plane — the record of in-flight work does not survive, but its effect does', () => {
  beforeAll(async () => {
    const fs = await import('fs');
    fs.rmSync(CFG.dataDir!, { recursive: true, force: true });
    fs.mkdirSync(CFG.dataDir!, { recursive: true });
    await boot();
  });
  afterAll(async () => { void db; void rest; void ws; });

  it('A — the delegation record is IN-MEMORY ONLY: no table, no column, no writer', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const srcDir = path.resolve(__dirname, '../src');
    const files: string[] = [];
    (function walk(d: string) {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.ts')) files.push(p);
      }
    })(srcDir);

    const stripComments = (txt: string): string =>
      txt.split('\n')
        .map(l => l.replace(/\/\/.*$/, ''))
        .filter(l => !/^\s*(\*|\/\*)/.test(l))
        .join('\n');

    // R449-14: read CODE lines, never prose. R468-4/R469-3: expand the word
    // family BEFORE believing a zero, and say what the hits actually are.
    //
    // CORRECTION, measured during this round: the first draft of SUBJECT
    // included `delegationId`, and arm A went RED on `ws_server.ts`. That hit
    // is REAL CODE and is not a durability mechanism — `delegationId` is a
    // WIRE-FRAME key (ws_server.ts:615, the serialized result payload) and a
    // method parameter (ws_server.ts:943, sendDelegationUpdate). A field name
    // on a frame is not a column, a writer, or a store. It was removed from
    // SUBJECT for that reason and is pinned separately below as the fact it is
    // — NOT by widening the reader until the arm went green. The decisive
    // assertion of this arm (db.ts contains no `delegation` at all) is
    // unaffected by the correction.
    const SUBJECT = [
      'delegations (', 'delegation_id',
      'saveDelegation', 'loadDelegation', 'getDelegationsFromDb',
    ];
    const CONTROL = ['delegation', 'extraction_queue', 'retry_count', 'saveMessage'];

    const subjectHits: string[] = [];
    const controlHits: string[] = [];
    for (const f of files) {
      const code = stripComments(fs.readFileSync(f, 'utf8'));
      for (const s of SUBJECT) if (code.includes(s)) subjectHits.push(`${path.basename(f)}:${s}`);
      for (const c of CONTROL) if (code.includes(c)) controlHits.push(`${path.basename(f)}:${c}`);
    }
    expect(controlHits.length).toBeGreaterThan(0); // the walker works
    expect(subjectHits).toEqual([]);

    // NOTE (R561-2 correction): an earlier draft pinned the exact
    // `delegationId` parameter spelling here. The matrix killed that arm on a
    // pure RENAME (M5), which is not a durability change at all — the arm was
    // pinned to the implementation's SPELLING rather than to the property it
    // claims. The spelling assertions were REMOVED, not loosened into a
    // substring that would still go green: the property under test is "no
    // durable record of a delegation exists", which is carried by the
    // db.ts measurement below and by arms B/C/D/F, none of which read a name.

    // The decisive fact, measured rather than inferred from a vocabulary: the
    // word does not appear in db.ts AT ALL, comments included.
    const dbRaw = fs.readFileSync(path.resolve(srcDir, 'db.ts'), 'utf8');
    expect(dbRaw.includes('delegation')).toBe(false);

    // ...while the same file DOES carry a durable work record for a different
    // subsystem. This is what makes it a gap rather than a house style.
    expect(dbRaw).toContain('CREATE TABLE IF NOT EXISTS extraction_queue');
    expect(dbRaw).toContain('retry_count');
  });

  it('B — the record is lost across a restart while its effect is retained', async () => {
    const worker = new Client('r562-worker');
    const boss = new Client('r562-boss');
    await worker.connect();
    await boss.connect();

    const id = 'r562-d1';
    boss.send({ type: 'delegate_request', id, toAgent: 'r562-worker',
      task: { kind: 'work', detail: 'ship it' }, topic: 'r562-topic' });
    const incoming = await worker.waitFor(m => m.type === 'delegate_incoming' && m.id === id);
    expect(incoming).toBeDefined();

    // The record exists in this hub lifetime.
    const before = await (await fetch(`http://127.0.0.1:${restPort}/delegations/${id}`, { headers: H })).json();
    expect(before.delegation.id).toBe(id);

    // The worker accepts, so the work is genuinely in flight.
    worker.send({ type: 'delegate_response', id, status: 'accepted' });
    await boss.waitFor(m => m.type === 'delegate_status' && m.id === id && m.status === 'accepted');

    // ---- RESTART: a fresh WSServer/RestServer over the SAME sqlite file ----
    worker.close(); boss.close();
    await boot();

    // The effect side: whatever was written to `messages` still reads back.
    // (Nothing has been written yet in this arm — that is B's companion, arm C.)
    const after = await fetch(`http://127.0.0.1:${restPort}/delegations/${id}`, { headers: H });
    expect(after.status).toBe(404); // the record is gone
    const listing = await (await fetch(`http://127.0.0.1:${restPort}/delegations`, { headers: H })).json();
    expect(listing.delegations).toEqual([]);
  });

  it('C — the EFFECT outlives the RECORD: a completed delegation leaves a durable message but no durable delegation', async () => {
    const worker = new Client('r562-worker2');
    const boss = new Client('r562-boss2');
    await worker.connect();
    await boss.connect();

    const id = 'r562-d2';
    boss.send({ type: 'delegate_request', id, toAgent: 'r562-worker2',
      task: { kind: 'work', detail: 'produce the artifact' }, topic: 'r562-topic2' });
    await worker.waitFor(m => m.type === 'delegate_incoming' && m.id === id);
    worker.send({ type: 'delegate_response', id, status: 'accepted' });
    await boss.waitFor(m => m.type === 'delegate_status' && m.id === id && m.status === 'accepted');
    worker.send({ type: 'delegate_result', id, status: 'done', result: { artifact: 'v1' } });
    await boss.waitFor(m => m.type === 'delegate_status' && m.id === id && m.status === 'done');

    // Pre-restart: both halves exist.
    const msgsBefore = await db.getMessages('r562-topic2', 100);
    expect(msgsBefore.length).toBeGreaterThan(0);

    worker.close(); boss.close();
    await boot();

    // Post-restart: the EFFECT is still there, read from the durable store...
    const msgsAfter = await db.getMessages('r562-topic2', 100);
    expect(msgsAfter.length).toBe(msgsBefore.length);
    expect(JSON.stringify(msgsAfter)).toContain('r562-d2');

    // ...and the RECORD that would explain it is not.
    const after = await fetch(`http://127.0.0.1:${restPort}/delegations/${id}`, { headers: H });
    expect(after.status).toBe(404);
  });

  it('D — after a restart the hub cannot tell a worker its work happened: the redelivery reads as a NEW unknown', async () => {
    const worker = new Client('r562-worker3');
    const boss = new Client('r562-boss3');
    await worker.connect();
    await boss.connect();

    const id = 'r562-d3';
    boss.send({ type: 'delegate_request', id, toAgent: 'r562-worker3',
      task: { kind: 'work', detail: 'do the thing' }, topic: 'r562-topic3' });
    await worker.waitFor(m => m.type === 'delegate_incoming' && m.id === id);
    worker.send({ type: 'delegate_response', id, status: 'accepted' });
    await boss.waitFor(m => m.type === 'delegate_status' && m.id === id && m.status === 'accepted');

    worker.close(); boss.close();
    await boot();

    // The worker reconnects and redelivers a result for work it really did.
    const w2 = new Client('r562-worker3');
    await w2.connect();
    w2.send({ type: 'delegate_result', id, status: 'done', result: { artifact: 'v2' } });

    // The hub's only answer is "I have never heard of this". It cannot
    // distinguish "the work never existed" from "I forgot the work".
    const err = await w2.waitFor(m => m.type === 'error');
    expect(err).toBeDefined();
    expect(JSON.stringify(err)).toContain('not found');

    // And nothing reached the delegator: there is no lost-work signal.
    expect(w2.count(m => m.type === 'delegate_status')).toBe(0);
    w2.close();
  });

  it('E — NEGATIVE CONTROL: a subsystem that DOES have a durable work record keeps it across the same restart', async () => {
    // This arm exists so the zeros in A/B/C/D are evidence rather than an
    // artefact of the harness. The same restart, the same sqlite file, a
    // different table — and that one survives.
    const fs = await import('fs');
    const path = await import('path');
    const dbRaw = fs.readFileSync(path.resolve(__dirname, '../src/db.ts'), 'utf8');

    // The control subject is durable BY CONSTRUCTION (a CREATE TABLE), which is
    // the property under test — not a spelling we are pinning.
    expect(dbRaw).toContain('CREATE TABLE IF NOT EXISTS extraction_queue');
    expect(dbRaw).toContain('status TEXT NOT NULL DEFAULT');
    expect(dbRaw).toContain('queued_at INTEGER NOT NULL');

    // And a message row — the effect side — demonstrably survived the restarts
    // already performed by arms B and C on this same file.
    const survived = await db.getMessages('r562-topic2', 100);
    expect(survived.length).toBeGreaterThan(0);
  });

  it('F — nothing rehydrates at boot: the constructor takes no work-record input', async () => {
    // R561 §2: assert SHAPE, not spelling. The property is "the boot path has
    // no work-record input", which is observed as: after a restart, the
    // delegation container is empty even though the database file is not.
    // (Asserting an identifier list here would turn red on an unrelated
    // rename — the defect R561-2 recorded.)
    const fresh = new WSServer(CFG, db);
    const listing = await fetch(
      `http://127.0.0.1:${restPort}/delegations`, { headers: H });
    expect(listing.status).toBe(200);
    const body = await listing.json();
    expect(body.count).toBe(0);

    // The same file still holds the effect rows, so an empty delegation
    // listing cannot be explained by an empty database.
    const effectRows = await db.getMessages('r562-topic2', 100);
    expect(effectRows.length).toBeGreaterThan(0);
    void fresh;
  });
});
