/**
 * R559 — the delegation delivery plane: the hub records that work finished,
 * but nothing in the system can recognise the SAME work arriving twice.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS PLANE, AND WHY IT IS NOT A RESTATEMENT OF R482
 * ---------------------------------------------------------------------------
 * R482 took the MEMORY-WRITE plane: `duplicate = existing.value === serialized`
 * (one column read) against a six-column writer. That is a *content* predicate
 * on a *state* write. This suite takes the *message delivery* plane, which is
 * the plane the external literature (AIES v2.0 message-provenance, Azure's
 * Idempotent Consumer pattern, QueenMQ's "exactly-once is about effects, not
 * delivery") says is where at-least-once actually bites: a redelivered
 * delegation result.
 *
 * The two planes are genuinely orthogonal:
 *   - R482: does the hub suppress a repeated WRITE to the same key?
 *   - R559: does the hub suppress a repeated DELIVERY of the same work?
 * A hub can be perfect at the first and hopeless at the second.
 *
 * ---------------------------------------------------------------------------
 * WHAT THE FILES SAY (established from the files, not the prose)
 * ---------------------------------------------------------------------------
 * `handleDelegateResult` (ws_server.ts:841-890):
 *
 *     const delegation = this.delegations.get(msg.id ?? '');
 *     if (!delegation || delegation.toAgent !== agentId) { ...not_found...; return; }
 *     delegation.status = msg.status === 'done' ? 'done' : 'failed';
 *     delegation.result = msg.result;  ... progress = 100; completedAt = now();
 *     if (delegation.topic) { await this.db.saveMessage({ id: uuidv4(), ... });
 *                             broadcast to topic; send to each recipient }
 *     this.sendDelegationUpdate(delegation.id, delegation.fromAgent);
 *
 * Three facts fall out of that body, and they are the whole finding:
 *
 *   F1  There is NO terminal-state guard. The guard that exists for CANCEL is
 *       `WSServer.isDelegationCancellable(status)` (ws_server.ts:906-908), and
 *       it is explicitly shared with REST ("It is exported so rest_server.ts
 *       routes through the same predicate"). The RESULT path has no such
 *       predicate at all — `delegation.status` is assigned unconditionally.
 *       So `delegate_result` on a `done` delegation is accepted, rewrites
 *       `result`/`completedAt`, and RE-BROADCASTS to the topic.
 *
 *   F2  The re-broadcast carries a FRESH `uuidv4()` id (db.saveMessage and
 *       topics.broadcast each mint their own). The `messages` table's PRIMARY
 *       KEY is `id` (db.ts:441-447 SQLite / :1027-1034 MySQL). A second
 *       delivery therefore cannot collide with the first at the storage layer
 *       — the database's own dedup key is defeated by the writer, not by the
 *       reader. Two rows, two broadcasts, two sets of recipients. The dedup
 *       key EXISTS and is UNIQUE — and the writer generates a new one per
 *       attempt instead of carrying the caller's id.
 *
 *   F3  The delegator is told twice. `sendDelegationUpdate` fires again with
 *       the second result. Nothing distinguishes "the worker finished" from
 *       "the worker finished again", because there is no attempt counter, no
 *       idempotency key, and no receipt.
 *
 * The external contract says this is the *default* hazard of any at-least-once
 * bus and that the fix lives in the consumer ("the consumer's job is to make
 * 'at least once' observationally equivalent to 'exactly once'"), with the
 * dedup key stored IN THE SAME TRANSACTION as the side effect. WoClaw has the
 * storage primitive (a PRIMARY KEY) but no key to put in it.
 *
 * ---------------------------------------------------------------------------
 * ARMS (all assert CURRENT behaviour; GREEN at HEAD, by the directory's
 * convention. A repair — an attempt counter, an idempotency key carried on
 * the inbound frame, a terminal-state guard on the result path — turns the
 * corresponding arm RED, which is the intended signal, not a regression.)
 * ---------------------------------------------------------------------------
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
  dataDir: '/tmp/woclaw-r559-probe',
  storage: { type: 'sqlite', sqlitePath: '/tmp/woclaw-r559-probe/probe.db' },
  authToken: 'r559-probe-token',
};
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

let db: ClawDB, rest: RestServer, ws: WSServer;
let wsPort: number, restPort: number;
let H: Record<string, string>;

/** A connected WS client with a message inbox. */
class Client {
  sock!: WebSocket;
  inbox: any[] = [];
  constructor(public agentId: string) {}
  async connect(): Promise<void> {
    this.sock = new WebSocket(`ws://127.0.0.1:${wsPort}?agentId=${this.agentId}&token=${CFG.authToken}`);
    await new Promise<void>((res, rej) => {
      this.sock.once('open', () => res());
      this.sock.once('error', rej);
    });
    this.sock.on('message', (m) => {
      try { this.inbox.push(JSON.parse(m.toString())); } catch { /* ignore */ }
    });
  }
  send(o: unknown): void { this.sock.send(JSON.stringify(o)); }
  /** Wait until `pred` matches something in the inbox, or time out. */
  async waitFor(pred: (m: any) => boolean, ms = 2500): Promise<any> {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const hit = this.inbox.find(pred);
      if (hit) return hit;
      await sleep(20);
    }
    return undefined;
  }
  count(pred: (m: any) => boolean): number { return this.inbox.filter(pred).length; }
  close(): void { try { this.sock.close(); } catch { /* ignore */ } }
}

describe('R559: the delivery plane — a redelivered delegation result is accepted and re-broadcast', () => {
  beforeAll(async () => {
    const fs = await import('fs');
    fs.rmSync(CFG.dataDir!, { recursive: true, force: true });
    fs.mkdirSync(CFG.dataDir!, { recursive: true });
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
  });
  afterAll(async () => { void db; void rest; void ws; });

  it('A — the vocabulary the external contract names is absent from the delivery path', async () => {
    // Negative control for the sweep below: the same walker DOES find the
    // vocabularies that DO exist in the repo, so a zero is evidence.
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

    const SUBJECT = [
      'idempotency_key', 'idempotencyKey', 'attempt', 'delivery_attempt',
      'dedup_key', 'dedupKey', 'receipt', 'replay_guard', 'seen_at', 'processed_at',
    ];
    // Control vocabularies: these DO exist somewhere in src/.
    const CONTROL = ['delegation', 'progress', 'updatedAt', 'topic', 'authToken'];

    // R449-14 discipline: read CODE lines, not prose. `receipt` occurs exactly
    // once in src/ -- ws_server.ts:409, the comment "Confirm receipt to
    // sender" -- and a comment is not a field, a column, or a key. Rather
    // than widen the subject vocabulary until it goes green, the reader is
    // restricted to code lines, and the comment is pinned separately as the
    // fact it is.
    const stripComments = (txt: string): string =>
      txt.split('\n')
        .map(l => l.replace(/\/\/.*$/, ''))
        .filter(l => !/^\s*(\*|\/\*)/.test(l))
        .join('\n');

    const subjectHits: string[] = [];
    const controlHits: string[] = [];
    for (const f of files) {
      const raw = fs.readFileSync(f, 'utf8');
      const code = stripComments(raw);
      for (const s of SUBJECT) if (code.includes(s)) subjectHits.push(`${path.basename(f)}:${s}`);
      for (const c of CONTROL) if (code.includes(c)) controlHits.push(`${path.basename(f)}:${c}`);
    }

    expect(controlHits.length).toBeGreaterThan(0); // the walker works
    // The subject vocabulary is absent from CODE -- the plane is UNREPRESENTABLE,
    // not merely unimplemented.
    expect(subjectHits).toEqual([]);

    // The prose occurrence is real but is not a mechanism: pin it as the fact
    // it is, so a future reader cannot "fix" this arm by deleting a comment.
    const wsRaw = fs.readFileSync(path.resolve(__dirname, '../src/ws_server.ts'), 'utf8');
    expect(wsRaw).toContain('// Confirm receipt to sender');
  });

  it('B — a redelivered delegate_result is ACCEPTED: the terminal record is rewritten', async () => {
    const delegator = new Client('r559-delegator');
    const worker = new Client('r559-worker');
    await delegator.connect();
    await worker.connect();

    delegator.send({ type: 'delegate_request', id: 'r559-d-1', toAgent: 'r559-worker',
      task: { description: 'R559 redelivery probe' }, topic: 'r559-topic' });
    await delegator.waitFor((m) => m.type === 'delegate_status' && m.status === 'requested');
    await worker.waitFor((m) => m.type === 'delegate_incoming');

    // First delivery: the real result.
    worker.send({ type: 'delegate_result', id: 'r559-d-1', status: 'done', result: 'FIRST' });
    const first = await delegator.waitFor((m) => m.type === 'delegate_status' && m.status === 'done');
    expect(first).toBeDefined();
    expect(first.result).toBe('FIRST');

    // Second delivery: the SAME work, redelivered. Same id, same status.
    worker.send({ type: 'delegate_result', id: 'r559-d-1', status: 'done', result: 'SECOND' });
    await sleep(400);

    const rest2 = await fetch(`http://127.0.0.1:${restPort}/delegations/r559-d-1`, { headers: H });
    const body: any = await rest2.json();
    const d = body.delegation ?? body.data?.delegation;

    // The terminal record was REWRITTEN. Nothing refused the redelivery.
    expect(d.status).toBe('done');
    expect(d.result).toBe('SECOND');   // <-- F1: the first result is gone
    expect(d.error).toBeFalsy();

    delegator.close();
    worker.close();
  });

  it('C — the redelivery is RE-BROADCAST to the topic: two rows, two recipient deliveries', async () => {
    const delegator = new Client('r559-delegator-c');
    const worker = new Client('r559-worker-c');
    const watcher = new Client('r559-watcher');
    await delegator.connect();
    await worker.connect();
    await watcher.connect();

    // The watcher is in the topic so it can observe the broadcast.
    //
    // The hub's join ack is `type: 'history'` (ws_server.ts:461-467) — there is
    // NO 'joined' frame. My first draft waited for 'joined'/'join', so it always
    // burned the full 2500 ms timeout and only passed by luck: the message
    // landed in the inbox a few ms later, between the timeout and the count.
    // That is a race dressed as a wait, and it is exactly why this arm took
    // 2983 ms in every run (and 31 s once). Assert on the frame the hub
    // actually sends, and make the wait's failure LOUD.
    watcher.send({ type: 'join', topic: 'r559-topic-c' });
    const joined = await watcher.waitFor((m) => m.type === 'history' && m.topic === 'r559-topic-c');
    expect(joined).toBeDefined();

    delegator.send({ type: 'delegate_request', id: 'r559-d-2', toAgent: 'r559-worker-c',
      task: { description: 'R559 rebroadcast probe' }, topic: 'r559-topic-c' });
    await delegator.waitFor((m) => m.type === 'delegate_status' && m.status === 'requested');
    await worker.waitFor((m) => m.type === 'delegate_incoming');

    worker.send({ type: 'delegate_result', id: 'r559-d-2', status: 'done', result: 'X' });
    await watcher.waitFor((m) => m.type === 'message' && m.content?.includes('r559-d-2'));
    const afterFirst = watcher.count((m) => m.type === 'message' && m.content?.includes('r559-d-2'));

    // Redeliver.
    worker.send({ type: 'delegate_result', id: 'r559-d-2', status: 'done', result: 'X' });
    await sleep(400);

    const afterSecond = watcher.count((m) => m.type === 'message' && m.content?.includes('r559-d-2'));

    // F2: the redelivery reached the recipient a SECOND time.
    expect(afterFirst).toBe(1);
    expect(afterSecond).toBe(2);

    // And the storage layer has TWO rows, with DIFFERENT ids — the PRIMARY KEY
    // that could have deduped them is defeated by the writer minting a new id.
    //
    // R482-11 lesson: do not read the SQLite FILE to count rows. The DB runs in
    // WAL mode (db.ts:438), so committed rows live in the `-wal` sidecar until a
    // checkpoint — the main file legitimately contained ZERO occurrences of the
    // delegation id. Count through the storage API instead.
    const rows = await db.getMessages('r559-topic-c', 100);
    const mine = rows.filter(r => r.content.includes('r559-d-2'));
    expect(mine.length).toBe(2);
    // Two rows, two DIFFERENT primary keys — the writer minted a fresh uuidv4()
    // for each attempt instead of carrying the caller's id.
    expect(new Set(mine.map(r => r.id)).size).toBe(2);

    delegator.close();
    worker.close();
    watcher.close();
  });

  it('D — the delegator receives TWO completion notifications and cannot tell them apart', async () => {
    const delegator = new Client('r559-delegator-d');
    const worker = new Client('r559-worker-d');
    await delegator.connect();
    await worker.connect();

    delegator.send({ type: 'delegate_request', id: 'r559-d-3', toAgent: 'r559-worker-d',
      task: { description: 'R559 notification probe' } });
    await delegator.waitFor((m) => m.type === 'delegate_status' && m.status === 'requested');
    await worker.waitFor((m) => m.type === 'delegate_incoming');

    worker.send({ type: 'delegate_result', id: 'r559-d-3', status: 'done', result: 'R' });
    await delegator.waitFor((m) => m.type === 'delegate_status' && m.status === 'done');
    const doneFrames = delegator.count((m) => m.type === 'delegate_status' && m.status === 'done');
    expect(doneFrames).toBe(1);

    worker.send({ type: 'delegate_result', id: 'r559-d-3', status: 'done', result: 'R' });
    await sleep(400);

    // F3: a second, indistinguishable 'done' frame.
    const doneFrames2 = delegator.count((m) => m.type === 'delegate_status' && m.status === 'done');
    expect(doneFrames2).toBe(2);

    delegator.close();
    worker.close();
  });

  it('E — the CANCEL path has a shared terminal-state predicate; the RESULT path has none', async () => {
    // The contrast is the point: the codebase demonstrably knows how to express
    // "this delegation is already finished, refuse" — it did it for cancel,
    // and it did it as a SHARED predicate precisely to stop the two callers
    // drifting. The result path never got one.
    const fs = await import('fs');
    const path = await import('path');
    const wsSrc = fs.readFileSync(path.resolve(__dirname, '../src/ws_server.ts'), 'utf8');

    const cancelGuard = wsSrc.includes('isDelegationCancellable');
    expect(cancelGuard).toBe(true);

    // The result handler assigns status with NO guard in front of it.
    //
    // R446-5 lesson: the slice must CLOSE at the right boundary. Slicing up to
    // `private handleDelegateCancel` swallowed the `isDelegationCancellable`
    // static method AND its docblock, so the arm measured a window containing
    // the very thing it claimed was absent. Close the window at the static
    // predicate's own declaration.
    const resultStart = wsSrc.indexOf('private async handleDelegateResult');
    const resultEnd = wsSrc.indexOf('static isDelegationCancellable');
    expect(resultStart).toBeGreaterThan(-1);
    expect(resultEnd).toBeGreaterThan(resultStart);
    const resultHandler = wsSrc.slice(resultStart, resultEnd);
    expect(resultHandler).toContain("delegation.status = msg.status === 'done'");
    // No guard call inside the result handler.
    expect(resultHandler).not.toContain('isDelegationCancellable');
    // And the window is closed at the right place: the predicate text that
    // follows it is what we must NOT see.
    expect(wsSrc.slice(resultEnd, resultEnd + 200)).toContain('isDelegationCancellable');
  });

  it('F — NEGATIVE CONTROL: a delegation that never receives a result stays pending, and the reader is honest about it', async () => {
    // If the suite's HTTP reader were broken, every other arm would be
    // vacuous. Prove the reader works on a record that was NOT redelivered.
    const delegator = new Client('r559-delegator-f');
    const worker = new Client('r559-worker-f');
    await delegator.connect();
    await worker.connect();

    delegator.send({ type: 'delegate_request', id: 'r559-d-4', toAgent: 'r559-worker-f',
      task: { description: 'R559 control probe' } });
    await delegator.waitFor((m) => m.type === 'delegate_status' && m.status === 'requested');
    await worker.waitFor((m) => m.type === 'delegate_incoming');
    worker.send({ type: 'delegate_response', id: 'r559-d-4', status: 'accepted' });
    await delegator.waitFor((m) => m.type === 'delegate_status' && m.status === 'accepted');
    await sleep(200);

    const res = await fetch(`http://127.0.0.1:${restPort}/delegations/r559-d-4`, { headers: H });
    const body: any = await res.json();
    const d = body.delegation ?? body.data?.delegation;
    expect(d).toBeDefined();
    expect(d.status).toBe('accepted');
    expect(d.result).toBeUndefined();

    delegator.close();
    worker.close();
  });
});
