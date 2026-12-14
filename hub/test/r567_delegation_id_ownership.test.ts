/**
 * R567 — the delegation IDENTITY plane: one flat Map is a shared namespace,
 * and a caller-supplied id lets ANY writer overwrite ANY other delegation.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS PLANE, AND WHY IT IS NOT R559 / R562 / R415 / R494 / R482
 * ---------------------------------------------------------------------------
 * R559 (delivery idempotency) asked: a RESULT already delivered and delivered
 * again — is it accepted? It measured redelivery of the same id to the SAME
 * delegation record.
 *
 * R562 (durability) asked: does the delegation record survive a restart?
 * R415/R416 (cancel state guard) asked: can DELETE rewrite a terminal record?
 * R494 (subject binding) asked: is the token bound to an agentId?
 * R482 (memory dedup) asked: does a repeated memory write dedupe by value?
 *
 * NONE of them asked the question this round asks: **who owns an
 * identifier?** `delegations` is ONE flat `Map<string, Delegation>`
 * (ws_server.ts:35) written by TWO transports — `handleDelegateRequest`
 * (`this.delegations.set(id, delegation)`, ws_server.ts:763) and REST's
 * `createDelegation` (`this.delegations.set(d.id, d)`, ws_server.ts:939,
 * called from rest_server.ts:882) — and NEITHER writer checks
 * `delegations.has(id)`. Every connected agent AND the `rest-api` principal
 * share ONE key space. A second create with the same id does not collide —
 * it REPLACES the record, and the displaced delegator is never told.
 *
 * ---------------------------------------------------------------------------
 * EXTERNAL LEG (measured first, control-first; NOT greenfield)
 * ---------------------------------------------------------------------------
 * HN Algolia, `tags=story`, 2026-12-15 01:1x CST:
 *   control `agent`                                   = 606,848
 *   control `LLM`                                     = 608,419
 *   `delegation task id collision`                    = 0
 *   `duplicate task id agent overwrite`               = 0
 *   `client supplied id collision namespace`          = 0
 *   `agent delegation identifier ownership`           = 0
 *   `idempotency key per client scope`                = 1  (2pt, 2026-03, off-topic)
 *   `same id overwrite record agent`                  = 1  (4pt, 2026-08, off-topic)
 * 4/6 TRUE ZERO with both controls live ⇒ the zeros are evidence, not a dead
 * probe. NOT reported as greenfield: the mechanism is old and solved:
 *   - IETF draft-ietf-httpapi-idempotency-key-header-09 §2.2: a key "MUST be
 *     unique" and "a resource MAY define what makes a key unique ... a
 *     composite key MAY be implemented by combining the idempotency key sent
 *     by the client with other client specific attributes known only to the
 *     resource"; §5 names the data-leak class when keys are not scoped.
 *   - RFC 9110 / REST practice: POST with a client-chosen id that already
 *     exists ⇒ 409 Conflict (or documented idempotent-return); PUT to a
 *     client-chosen id is idempotent by definition.
 * MIGRATION gap (R449-5 / R454-4 / R475-3 discipline).
 *
 * ---------------------------------------------------------------------------
 * WHAT THE FILES SAY (established from the files, then measured)
 * ---------------------------------------------------------------------------
 *   - `delegations` is a `Map<string, Delegation>` keyed by a caller-chosen
 *     `id`. `delegations.has(` appears **0** times in hub/src (code lines);
 *     `id_conflict` / `already_exists` / `idTaken` = 0.
 *   - `handleDelegateRequest` (ws_server.ts:741-770) validates presence of
 *     `id/toAgent/task` and immediately `this.delegations.set(id, ...)`.
 *   - REST `POST /delegations` (rest_server.ts:863-899) accepts an optional
 *     caller-supplied `id` (`const id = requestedId || uuidv4()`), builds a
 *     fresh record and calls `createDelegation` (unconditional `set`).
 *   - `docs/S12-1-DELEGATION-PROTOCOL.md:126` documents the POST body as
 *     `{ toAgent, task, topic? }` — the `id` field the server honours is NOT
 *     in the contract — and §5 claims "Agent 只能操作自己的委托".
 *   - `sendDelegationUpdate` (ws_server.ts:944-960) notifies
 *     `delegation.fromAgent` — the field of the record *after* the write, so
 *     whoever just overwrote it receives the update, not the displaced party.
 *
 * ---------------------------------------------------------------------------
 * THE FINDINGS (each measured against a REAL WSServer + REAL RestServer)
 * ---------------------------------------------------------------------------
 *   F1  A REST POST with an existing delegation id REPLACES the record a live
 *       agent owns: `fromAgent` becomes `rest-api`, `task` is replaced, and
 *       the original delegator receives ZERO notification.
 *   F2  A WS `delegate_request` from ANY connected agent naming an existing
 *       id replaces another agent's delegation the same way; the worker
 *       receives a second `delegate_incoming`.
 *   F3  The terminal-state guard R415 built (`isDelegationCancellable`,
 *       DELETE ⇒ 409) is bypassable through the CREATE path: a `done`
 *       delegation refuses DELETE (409) and then accepts a same-id POST,
 *       which resets it to `requested` (result dropped) — after which
 *       DELETE answers 200.
 *   F4  The contract documents a POST body without `id` while the server
 *       honours a caller-supplied id in a shared namespace.
 *
 * ---------------------------------------------------------------------------
 * POLARITY / ARM ROLES
 * ---------------------------------------------------------------------------
 *   DEFECT-PIN     a repair SHOULD flip it RED
 *   CONTROL        a repair MUST NOT flip it (a stable fact about the surface)
 *
 * One suite, one polarity (R512-14 / R461 arm G). Zero production change.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { WebSocket } from 'ws';
import { ClawDB } from '../src/db.js';
import { WSServer } from '../src/ws_server.js';
import { RestServer } from '../src/rest_server.js';
import { GraphStore } from '../src/graph/store.js';
import { existsSync, rmSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..', 'src');
const REPO = join(HERE, '..', '..');

const TOKEN = 'r567-idplane-token';
const DATA_DIR = '/tmp/woclaw-r567-' + Date.now();
const CFG: any = {
  port: 0, restPort: 0, host: '127.0.0.1', dataDir: DATA_DIR,
  storage: { type: 'sqlite', sqlitePath: `${DATA_DIR}/test.db` },
  authToken: TOKEN,
};

let db: ClawDB, ws: WSServer, rest: RestServer, graph: GraphStore;
let wsPort = 0, restPort = 0;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

class Client {
  sock!: WebSocket;
  inbox: any[] = [];
  constructor(public agentId: string) {}
  async connect(): Promise<void> {
    this.sock = new WebSocket(`ws://127.0.0.1:${wsPort}?agentId=${this.agentId}&token=${TOKEN}`);
    await new Promise<void>((res, rej) => {
      this.sock.once('open', () => res());
      this.sock.once('error', rej);
    });
    this.sock.on('message', (m) => { try { this.inbox.push(JSON.parse(m.toString())); } catch { /* keep */ } });
  }
  send(o: unknown): void { this.sock.send(JSON.stringify(o)); }
  async waitFor(pred: (m: any) => boolean, ms = 2000): Promise<any> {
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

async function call(path: string, init: { method?: string; body?: string } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` };
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`http://127.0.0.1:${restPort}${path}`, {
    method: init.method ?? 'GET', headers,
    ...(init.body !== undefined ? { body: init.body } : {}),
  });
  const text = await res.text();
  let json: any; try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, text, json };
}

function walkTs(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir).sort()) {
    if (entry.startsWith('.') || entry === 'node_modules' || entry === 'dist') continue;
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) walkTs(p, out);
    else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

const stripComments = (txt: string): string =>
  txt.split('\n')
    .map(l => l.replace(/\/\/.*$/, ''))
    .filter(l => !/^\s*(\*|\/\*)/.test(l))
    .join('\n');

beforeAll(async () => {
  if (existsSync(DATA_DIR)) rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
  db = new ClawDB(CFG);
  ws = new WSServer(CFG, db);
  graph = new GraphStore();
  ws.getMemoryPool().graphStore = graph;
  rest = new RestServer(CFG, db, ws.getTopicsManager(), ws.getMemoryPool(), graph, ws);
  await rest.start();
  wsPort = await ws.whenListening();
  restPort = await rest.whenListening();
});

afterAll(async () => {
  try { rest?.close(); } catch { /* ignore */ }
  try { ws?.close(); } catch { /* ignore */ }
  try { await db?.close(); } catch { /* ignore */ }
  if (existsSync(DATA_DIR)) rmSync(DATA_DIR, { recursive: true, force: true });
});

describe('R567: the delegation identity plane — one flat namespace, caller-supplied ids', () => {

  it('A. CENSUS (DEFECT-PIN): no collision vocabulary in code — the id map has no guard', () => {
    const files = walkTs(SRC);
    expect(files.length).toBeGreaterThan(20);
    const VOCAB = ['delegations.has(', 'already_exists', 'id_conflict', 'idTaken', 'id_taken', 'alreadyExists'];
    const CONTROL = ['delegations.set(', 'delegations.get(', 'requestedId'];
    const code = files.map(f => stripComments(readFileSync(f, 'utf8'))).join('\n');
    for (const w of VOCAB) expect(code.includes(w), `vocabulary ${w} must be absent`).toBe(false);
    for (const c of CONTROL) expect(code.includes(c), `control ${c} must be present`).toBe(true);
  });

  it('B. DEFECT-PIN (headline): a REST POST with an existing id replaces a live agent\'s delegation, silently', async () => {
    const A = new Client('r567-b-delegator');
    const B = new Client('r567-b-worker');
    await A.connect(); await B.connect();

    A.send({ type: 'delegate_request', id: 'r567-b-1', toAgent: 'r567-b-worker',
      task: { description: 'A task' } });
    const st = await A.waitFor(m => m.type === 'delegate_status' && m.id === 'r567-b-1');
    expect(st).toBeDefined();
    await B.waitFor(m => m.type === 'delegate_incoming' && m.id === 'r567-b-1');

    const before = await call('/delegations/r567-b-1');
    expect(before.json.delegation.fromAgent).toBe('r567-b-delegator');

    const post = await call('/delegations', { method: 'POST', body: JSON.stringify({
      id: 'r567-b-1', toAgent: 'r567-b-worker', task: { description: 'REST REPLACEMENT' } }) });
    expect(post.status).toBe(200);
    expect(post.json.success).toBe(true);

    const after = await call('/delegations/r567-b-1');
    expect(after.json.delegation.fromAgent).toBe('rest-api');            // the record changed owner
    expect(after.json.delegation.task.description).toBe('REST REPLACEMENT');

    await sleep(150);
    // The displaced delegator got NO frame about the overwrite.
    expect(A.count(m => m.type === 'delegate_status')).toBe(1);

    // And the original task no longer appears under its delegator's listing.
    const mine = await call('/delegations?fromAgent=r567-b-delegator');
    expect(mine.status).toBe(200);
    expect(JSON.stringify(mine.json)).not.toContain('r567-b-1');

    A.close(); B.close();
  });

  it('C. DEFECT-PIN: a WS delegate_request naming an existing id replaces another agent\'s delegation', async () => {
    const A = new Client('r567-c-a');
    const C = new Client('r567-c-c');
    const B = new Client('r567-c-b');
    await A.connect(); await C.connect(); await B.connect();

    A.send({ type: 'delegate_request', id: 'r567-c-1', toAgent: 'r567-c-b',
      task: { description: 'A2 task' } });
    await A.waitFor(m => m.type === 'delegate_status' && m.id === 'r567-c-1');
    await B.waitFor(m => m.type === 'delegate_incoming' && m.id === 'r567-c-1');

    C.send({ type: 'delegate_request', id: 'r567-c-1', toAgent: 'r567-c-b',
      task: { description: 'C2 REPLACEMENT' } });
    await sleep(250);

    const rec = await call('/delegations/r567-c-1');
    expect(rec.json.delegation.fromAgent).toBe('r567-c-c');
    expect(rec.json.delegation.task.description).toBe('C2 REPLACEMENT');

    // The original delegator was told nothing about the replacement.
    expect(A.count(m => m.type === 'delegate_status' && m.id === 'r567-c-1')).toBe(1);
    // The worker was asked to perform two different tasks under one id.
    expect(B.count(m => m.type === 'delegate_incoming' && m.id === 'r567-c-1')).toBe(2);

    A.close(); C.close(); B.close();
  });

  it('D. DEFECT-PIN: the terminal-state guard is bypassable through the create path', async () => {
    const A = new Client('r567-d-a');
    const B = new Client('r567-d-b');
    await A.connect(); await B.connect();

    A.send({ type: 'delegate_request', id: 'r567-d-1', toAgent: 'r567-d-b', task: { description: 'D task' } });
    await B.waitFor(m => m.type === 'delegate_incoming' && m.id === 'r567-d-1');
    B.send({ type: 'delegate_result', id: 'r567-d-1', status: 'done', result: 'DONE' });
    await A.waitFor(m => m.type === 'delegate_status' && m.status === 'done' && m.id === 'r567-d-1');

    // The guard R415/R416 built exists: a done delegation refuses DELETE.
    const del1 = await call('/delegations/r567-d-1', { method: 'DELETE' });
    expect(del1.status).toBe(409);

    // ...but create with the same id resets it to `requested` (result discarded).
    const post = await call('/delegations', { method: 'POST', body: JSON.stringify({
      id: 'r567-d-1', toAgent: 'r567-d-b', task: { description: 'D reset' } }) });
    expect(post.status).toBe(200);
    expect(post.json.status).toBe('requested');

    const rec = await call('/delegations/r567-d-1');
    expect(rec.json.delegation.status).toBe('requested');
    expect(rec.json.delegation.result).toBeUndefined();

    // Now the same DELETE that was refused is accepted.
    const del2 = await call('/delegations/r567-d-1', { method: 'DELETE' });
    expect(del2.status).toBe(200);
    expect(del2.json.delegation.status).toBe('cancelled');

    A.close(); B.close();
  });

  it('E. CONTROL: distinct ids from two agents coexist and keep their own owners', async () => {
    const A = new Client('r567-e-a');
    const C = new Client('r567-e-c');
    const B = new Client('r567-e-b');
    await A.connect(); await C.connect(); await B.connect();

    A.send({ type: 'delegate_request', id: 'r567-e-1', toAgent: 'r567-e-b', task: { description: 'E1' } });
    C.send({ type: 'delegate_request', id: 'r567-e-2', toAgent: 'r567-e-b', task: { description: 'E2' } });
    await A.waitFor(m => m.type === 'delegate_status' && m.id === 'r567-e-1');
    await C.waitFor(m => m.type === 'delegate_status' && m.id === 'r567-e-2');

    const r1 = await call('/delegations/r567-e-1');
    const r2 = await call('/delegations/r567-e-2');
    expect(r1.json.delegation.fromAgent).toBe('r567-e-a');
    expect(r2.json.delegation.fromAgent).toBe('r567-e-c');

    A.close(); C.close(); B.close();
  });

  it('F. DEFECT-PIN (publication): the documented POST body has no `id`, but the server honours one', () => {
    const doc = readFileSync(join(REPO, 'docs', 'S12-1-DELEGATION-PROTOCOL.md'), 'utf8');
    const postLine = doc.split('\n').find(l => /POST \/delegations\s+body:/.test(l)) ?? '';
    expect(postLine).toContain('toAgent, task');
    expect(postLine).not.toMatch(/\bid\b/);

    const restSrc = readFileSync(join(SRC, 'rest_server.ts'), 'utf8');
    expect(restSrc).toContain('const { id: requestedId, toAgent, task, topic } = data;');
    expect(restSrc).toContain('const id = requestedId || uuidv4();');
  });

  it('G. CONTROL: a POST without an id mints a fresh id; two such creates do not collide', async () => {
    const r1 = await call('/delegations', { method: 'POST', body: JSON.stringify({
      toAgent: 'r567-g-none', task: { description: 'G1' } }) });
    const r2 = await call('/delegations', { method: 'POST', body: JSON.stringify({
      toAgent: 'r567-g-none', task: { description: 'G2' } }) });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r1.json.id).toBeTruthy();
    expect(r2.json.id).toBeTruthy();
    expect(r1.json.id).not.toBe(r2.json.id);
  });
});
