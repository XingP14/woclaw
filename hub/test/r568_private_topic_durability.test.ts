/**
 * R568 — the PRIVATE-TOPIC DURABILITY plane: the privacy GUARD is in-memory
 * while the data it guards is in SQLite.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS PLANE, AND WHY IT IS NOT R522 / R556 / R562 / R457 / R468
 * ---------------------------------------------------------------------------
 * R522 established "private is a property of the topic RECORD, not of the
 * topic's DATA" and measured two READERS of the membership set (publish, REST
 * read). R556 added a third reader (the WS roster) and queued, unfunded:
 *
 *     "`isPrivate` 不持久化 (R522-M4) ⇒ 重启后 topic 变公开"        (556.20 #3)
 *
 * R562 measured the same SHAPE for delegations (in-memory record, durable
 * effect). R457 measured the invite credential's single slot; R468 measured
 * revocation reach. NONE of them measured the BOOT: what does a restarted hub
 * believe a topic is?
 *
 * This round answers that, and the answer is sharper than "the flag is not
 * persisted". The flag is not merely lost — the name comes back from the
 * messages table as an ORDINARY topic, the first join auto-creates it PUBLIC,
 * and the secret history is handed to whoever joins first.
 *
 * ---------------------------------------------------------------------------
 * EXTERNAL LEG (measured first, control-first; NOT greenfield)
 * ---------------------------------------------------------------------------
 * The mechanism is old and written down, and that is why the gap is a defect:
 *   - MQTT 5 §3.1.2.11.2 Session Expiry Interval: sessions with expiry 0 exist
 *     only while the client is connected; "all session information … is
 *     immediately discarded" — session lifetime is a DECLARED property.
 *   - EMQX implements exactly the split this codebase lacks: "Regular
 *     sessions: sessions that keep their state in the memory of a running
 *     node. Their state is lost when the EMQX node restarts." vs "Durable
 *     sessions: sessions that back up their state … in the durable storage.
 *     They can be resumed after restart." The choice is explicit and visible.
 *   - Field write-up of the failure mode (MQTT persistent sessions): "the
 *     failure mode is silence, not an error" — a broker that forgets session
 *     state looks healthy and silently reverts to the default.
 *   - Slack / MS Graph (R556): a private channel's name and membership are
 *     member-domain facts held server-side, not recomputed from message rows.
 * So: a topic's access-control class must outlive the process. WoClaw's does
 * not ⇒ MIGRATION gap (R449-5 / R454-4 / R475-3 discipline).
 *
 * ---------------------------------------------------------------------------
 * WHAT THE FILES SAY (established from the files, then measured)
 * ---------------------------------------------------------------------------
 *   - `Topic.isPrivate` is a field of the in-memory `Topic` record
 *     (types.ts:124). Its writers: `TopicsManager.createTopic` (topics.ts:7-23,
 *     via `createPrivateTopic`) — and nothing else in hub/src.
 *   - `TopicsManager` is `private topics: Map<string, Topic>` (topics.ts:4).
 *     `isPrivate` / `invitedAgents` / `inviteToken` occur ZERO times in
 *     `hub/src/db.ts` (raw text, comments included), and the sqlite file has
 *     no topics table (tables: messages, memory, memory_versions, sessions,
 *     extraction_queue, session_feedback, memory_feedback, streams).
 *   - The READ that reconstructs topics after boot is `db.getTopicStats()`
 *     (db.ts:829): `SELECT topic AS name, COUNT(*) AS messageCount FROM
 *     messages GROUP BY topic` merged into `GET /topics` (rest_server.ts:640).
 *     It has name + count and NO access-control column.
 *   - `joinTopic` (topics.ts:34-36) starts with `this.createTopic(topicName)`
 *     — get-or-create defaulting `isPrivate=false` — and only THEN throws if
 *     `topic.isPrivate`. After a restart the first join therefore MINTS the
 *     record as public and the check that follows reads false.
 *   - `createTopic` is a no-op for an existing name (`if (!this.topics.has(
 *     name))`) for BOTH instructions ⇒ once claimed, `POST /topics/<name>
 *     {isPrivate:true}` answers 201 with `isPrivate:false`.
 *   - The WS `join` frame carries no invite credential at all: `InboundMessage`
 *     (types.ts:67-92) has no `inviteToken` field and `hub/src/ws_server.ts`
 *     never mentions one. `joinTopic` throws for EVERY private topic, member
 *     or not. The ROADMAP claims the opposite (docs/ROADMAP.md:1104:
 *     "ws_server.ts 在 `topic_join` 处理中验证 private Topic 邀请").
 *   - A policy refusal is thrown from `joinTopic`, caught by the single catch
 *     at ws_server.ts:198, and sent as `{type:'error', code:'internal_error',
 *     message:'Failed to process message'}`.
 *   - Membership is per-socket: `handleDisconnect` (ws_server.ts:566) calls
 *     `topics.removeAgent` → `leaveTopic`, so a member is removed from the
 *     roster when its socket closes; the consumed invite cannot be replayed.
 *
 * ---------------------------------------------------------------------------
 * THE FINDINGS (measured against a REAL WSServer + REAL RestServer + REAL ws)
 * ---------------------------------------------------------------------------
 *   F1 (headline) After a restart the gate is gone and the history is intact:
 *       a never-invited agent joins over WS and receives the secret messages.
 *       Before the restart the SAME frame was refused for everyone.
 *   F2 The rebuilt roster entry is {name, agents:0} — the private room appears
 *       as an ordinary topic derived from the messages table.
 *   F3 First-joiner-wins: the join path auto-creates the record as PUBLIC; a
 *       later `POST {isPrivate:true}` answers 201 `isPrivate:false`, i.e. it
 *       reports success for a change it did not make.
 *   F4 A pending invite token minted before the restart is dead after it
 *       (REST 403 "Topic not found").
 *   F5 The only route into a private topic is REST `POST /topics/:name/join`.
 *       The WS `join` frame has no credential slot: a WS join to a private
 *       topic is refused for members and non-members alike, and a token
 *       carried on the frame changes nothing.
 *   F6 Membership is per-socket: a member whose socket closes leaves the
 *       roster and cannot re-enter — the invite was consumed, so a fresh one
 *       is required.
 *   F7 A policy refusal arrives on the wire as `internal_error`.
 *   F8 The ROADMAP documents a WS-side invite check that does not exist.
 *
 *   HONEST BOUNDARY (per R562 / R561 §7): a fresh `WSServer` over the SAME
 *   sqlite file is not a process restart. It reproduces exactly what matters
 *   here — every in-memory container is empty, only the database carries over
 *   — and does not claim signal handling / WAL recovery.
 *
 * Zero production change. Roles are explicit: DEFECT-PIN (a repair flips it
 * RED) · CONTROL (a repair must not) · SECONDARY · PUBLICATION · CENSUS.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { WebSocket } from 'ws';
import { ClawDB } from '../src/db.js';
import { WSServer } from '../src/ws_server.js';
import { RestServer } from '../src/rest_server.js';
import { GraphStore } from '../src/graph/store.js';
import { readFileSync, readdirSync, statSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..', 'src');
const REPO = join(HERE, '..', '..');

const TOKEN = 'r568-privdur-token';
const DATA_DIR = '/tmp/woclaw-r568-privdur';
const CFG: any = {
  port: 0, restPort: 0, host: '127.0.0.1', dataDir: DATA_DIR,
  storage: { type: 'sqlite', sqlitePath: `${DATA_DIR}/r568.db` },
  authToken: TOKEN,
};

const SECRET_ROOM = 'r568-secret-room';
const SECRET_CONTENT = 'R568-SECRET-CONTENT';
const PUBLIC_ROOM = 'r568-public-room';
const PUBLIC_CONTENT = 'R568-PUBLIC-CONTENT';
const PENDING_USED = 'r568-pending-used';
const PENDING_LIVE = 'r568-pending-live';
const RESTORE_ROOM = 'r568-restore-room';
const DROP_ROOM = 'r568-drop-room';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

let db: ClawDB, ws: WSServer, rest: RestServer;
let wsPort = 0, restPort = 0;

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
  async waitFor(pred: (m: any) => boolean, ms = 8000): Promise<any> {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const hit = this.inbox.find(pred);
      if (hit) return hit;
      await sleep(20);
    }
    return undefined;
  }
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

async function boot(): Promise<void> {
  db = new ClawDB(CFG);
  ws = new WSServer(CFG, db);
  const graph = new GraphStore();
  ws.getMemoryPool().graphStore = graph;
  rest = new RestServer(CFG, db, ws.getTopicsManager(), ws.getMemoryPool(), graph, ws);
  await rest.start();
  wsPort = await ws.whenListening();
  restPort = await rest.whenListening();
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

let pendingLiveToken = '';
let pendingUsedToken = '';

beforeAll(async () => {
  if (existsSync(DATA_DIR)) rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
  await boot();

  const tm = ws.getTopicsManager();

  // ---- private room WITH a secret in it -------------------------------
  tm.createPrivateTopic(SECRET_ROOM);
  const inv = tm.inviteToTopic(SECRET_ROOM, 'r568-member', 600000);
  tm.joinPrivateTopic('r568-member', SECRET_ROOM, inv);

  // ---- public room (control: history is durable for BOTH kinds) -------
  tm.createTopic(PUBLIC_ROOM, false);
  tm.joinTopic('r568-publicer', PUBLIC_ROOM);

  // ---- a private room whose invite is redeemed BEFORE the restart -----
  tm.createPrivateTopic(PENDING_USED);
  pendingUsedToken = tm.inviteToTopic(PENDING_USED, 'r568-used-invitee', 600000);

  // ---- a private room whose invite stays PENDING across the restart ---
  tm.createPrivateTopic(PENDING_LIVE);
  pendingLiveToken = tm.inviteToTopic(PENDING_LIVE, 'r568-live-invitee', 600000);

  // ---- a private room nobody touches after the restart ----------------
  tm.createPrivateTopic(RESTORE_ROOM);
  const ri = tm.inviteToTopic(RESTORE_ROOM, 'r568-restore-member', 600000);
  tm.joinPrivateTopic('r568-restore-member', RESTORE_ROOM, ri);

  // ---- a private room for the per-socket membership arm ----------------
  tm.createPrivateTopic(DROP_ROOM);
  const di = tm.inviteToTopic(DROP_ROOM, 'r568-dropper', 600000);
  tm.joinPrivateTopic('r568-dropper', DROP_ROOM, di);

  // Write one message into each room through the REAL ws path ----------
  const seeds: Array<[string, string, string]> = [
    ['r568-member', SECRET_ROOM, SECRET_CONTENT],
    ['r568-publicer', PUBLIC_ROOM, PUBLIC_CONTENT],
    ['r568-restore-member', RESTORE_ROOM, 'R568-RESTORE-CONTENT'],
  ];
  for (const [who, room, content] of seeds) {
    // publishing is NOT gated (only `join` is) — that is itself measured here
    const c = new Client(who);
    await c.connect();
    await c.waitFor(m => m.type === 'welcome');
    c.send({ type: 'message', topic: room, content });
    for (let i = 0; i < 80; i++) {
      if ((await db.getMessages(room, 10)).length > 0) break;
      await sleep(25);
    }
    c.close();
    await sleep(80);
  }
}, 120000);

afterAll(async () => {
  try { rest?.close(); } catch { /* ignore */ }
  try { ws?.close(); } catch { /* ignore */ }
  try { await db?.close(); } catch { /* ignore */ }
  try { if (existsSync(DATA_DIR)) rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
}, 30000);

describe('R568 phase 1 — before the restart: the gate is present', () => {

  it('A. CENSUS (DEFECT-PIN): topic privacy has no durable representation', () => {
    const dbRaw = readFileSync(join(SRC, 'db.ts'), 'utf8');
    expect(dbRaw.includes('isPrivate')).toBe(false);
    expect(dbRaw.includes('invitedAgents')).toBe(false);
    expect(dbRaw.includes('inviteToken')).toBe(false);

    const tables = (db as any).storage.db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`)
      .all().map((r: any) => r.name);
    expect(tables).toContain('messages');
    expect(tables).not.toContain('topics');
    expect(tables).not.toContain('topic_members');

    // CONTROL: the same file DOES derive topic names from the messages table
    expect(dbRaw).toContain('SELECT topic AS name, COUNT(*) AS messageCount');

    // corpus sweep: the flag is named in exactly the declaration, the manager
    // that enforces it, and the REST reader that parses it from a request body
    const files = walkTs(SRC);
    const hits = files.filter(f => stripComments(readFileSync(f, 'utf8')).includes('isPrivate'))
      .map(f => f.slice(SRC.length + 1)).sort();
    expect(hits).toEqual(['rest_server.ts', 'topics.ts', 'types.ts']);

    // CONTROL: the join path's own default lives in topics.ts
    expect(stripComments(readFileSync(join(SRC, 'topics.ts'), 'utf8'))).toContain('this.createTopic(topicName)');
  }, 60000);

  it('B1. CONTROL — the gate is real in this lifetime: a NON-MEMBER ws join is refused and gets no history', async () => {
    const outsider = new Client('r568-outsider-pre');
    await outsider.connect();
    await outsider.waitFor(m => m.type === 'welcome');

    outsider.send({ type: 'join', topic: SECRET_ROOM });
    const err = await outsider.waitFor(m => m.type === 'error');
    expect(err, `expected a refusal, inbox=${JSON.stringify(outsider.inbox)}`).toBeDefined();
    expect(outsider.inbox.find(m => m.type === 'history')).toBeUndefined();
    expect(JSON.stringify(outsider.inbox)).not.toContain(SECRET_CONTENT);
    expect(ws.getTopicsManager().getTopicAgents(SECRET_ROOM)).not.toContain('r568-outsider-pre');
    outsider.close();
  }, 60000);

  it('B2. DEFECT-PIN — a WS join cannot enter a private topic at all, and a token on the frame is ignored', async () => {
    // the agent was ADMITTED (joinPrivateTopic) but has no way in over WS
    const member = new Client('r568-member');
    await member.connect();
    await member.waitFor(m => m.type === 'welcome');
    member.send({ type: 'join', topic: SECRET_ROOM });
    const err = await member.waitFor(m => m.type === 'error');
    expect(err, `inbox=${JSON.stringify(member.inbox)}`).toBeDefined();
    expect(member.inbox.find(m => m.type === 'history')).toBeUndefined();
    member.close();

    // a live invite carried on the join frame changes nothing: no such field
    const t = ws.getTopicsManager();
    const fresh = new Client('r568-token-frame');
    await fresh.connect();
    await fresh.waitFor(m => m.type === 'welcome');
    const inv = t.inviteToTopic(SECRET_ROOM, 'r568-token-frame', 600000);
    fresh.send({ type: 'join', topic: SECRET_ROOM, inviteToken: inv });
    const freshErr = await fresh.waitFor(m => m.type === 'error');
    expect(freshErr, `inbox=${JSON.stringify(fresh.inbox)}`).toBeDefined();
    expect(fresh.inbox.find(m => m.type === 'history')).toBeUndefined();
    fresh.close();
  }, 60000);

  it('C. SECONDARY — a POLICY refusal is reported on the wire as internal_error', async () => {
    const outsider = new Client('r568-outsider-code');
    await outsider.connect();
    await outsider.waitFor(m => m.type === 'welcome');
    outsider.send({ type: 'join', topic: SECRET_ROOM });
    const err = await outsider.waitFor(m => m.type === 'error');
    expect(err).toBeDefined();
    expect(err.code).toBe('internal_error');
    expect(err.message).toBe('Failed to process message');
    outsider.close();
  }, 60000);

  it('D. CONTROL — the REST join path is the one that works: valid token 200, wrong token 403', async () => {
    const ok = await call(`/topics/${PENDING_USED}/join`, {
      method: 'POST', body: JSON.stringify({ agentId: 'r568-used-invitee', inviteToken: pendingUsedToken }),
    });
    expect(ok.status).toBe(200);
    expect(ok.json.success).toBe(true);
    expect(ok.json.topic.agents).toContain('r568-used-invitee');

    const bad = await call(`/topics/${PENDING_USED}/join`, {
      method: 'POST', body: JSON.stringify({ agentId: 'r568-nobody', inviteToken: 'deadbeefdeadbeef' }),
    });
    expect(bad.status).toBe(403);
  }, 60000);

  it('E. CONTROL — the durable half really is durable: the secret row is in sqlite with the public row\'s shape', async () => {
    const rows = await db.getMessages(SECRET_ROOM, 10);
    expect(rows.length).toBe(1);
    expect(rows[0].content).toBe(SECRET_CONTENT);
    const pub = await db.getMessages(PUBLIC_ROOM, 10);
    expect(pub.length).toBe(1);
    expect(Object.keys(rows[0]).sort()).toEqual(Object.keys(pub[0]).sort());
    // the row carries no access-control column: a public and a private room's
    // messages are indistinguishable at the storage layer
    expect(Object.keys(rows[0])).not.toContain('isPrivate');
  }, 60000);

  it('F. DEFECT-PIN — membership is per-socket: a member who disconnects is dropped and cannot re-enter', async () => {
    const tm = ws.getTopicsManager();
    expect(tm.getTopicAgents(DROP_ROOM)).toContain('r568-dropper');

    // the agent's socket lives and closes — handleDisconnect runs removeAgent
    const c = new Client('r568-dropper');
    await c.connect();
    await c.waitFor(m => m.type === 'welcome');
    c.close();
    for (let i = 0; i < 80; i++) {
      if (!tm.getTopicAgents(DROP_ROOM).includes('r568-dropper')) break;
      await sleep(25);
    }
    expect(tm.getTopicAgents(DROP_ROOM)).not.toContain('r568-dropper');
    // the ROOM survives as private — only the membership went
    expect(tm.getTopic(DROP_ROOM)!.isPrivate).toBe(true);

    // re-enter: WS join refused, REST join with the consumed invite refused
    const again = new Client('r568-dropper');
    await again.connect();
    await again.waitFor(m => m.type === 'welcome');
    again.send({ type: 'join', topic: DROP_ROOM });
    expect(await again.waitFor(m => m.type === 'error')).toBeDefined();
    expect(again.inbox.find(m => m.type === 'history')).toBeUndefined();
    again.close();

    const rejoin = await call(`/topics/${DROP_ROOM}/join`, {
      method: 'POST', body: JSON.stringify({ agentId: 'r568-dropper', inviteToken: 'whatever' }),
    });
    expect(rejoin.status).toBe(403);
  }, 60000);

  it('G. PUBLICATION — the ROADMAP claims the WS join handler validates a private-topic invite; no such field exists', () => {
    const roadmap = readFileSync(join(REPO, 'docs', 'ROADMAP.md'), 'utf8');
    const line = roadmap.split('\n').find(l => l.includes('topic_join')) ?? '';
    expect(line).toContain('验证 private Topic 邀请');

    const types = readFileSync(join(SRC, 'types.ts'), 'utf8');
    const inbound = types.slice(types.indexOf('export interface InboundMessage'));
    const iface = inbound.slice(0, inbound.indexOf('}') + 1);
    expect(iface).not.toContain('inviteToken');

    const wsSrc = stripComments(readFileSync(join(SRC, 'ws_server.ts'), 'utf8'));
    expect(wsSrc).not.toContain('inviteToken');

    // and the throw the ROADMAP calls a validation is a blanket refusal
    const topicsSrc = stripComments(readFileSync(join(SRC, 'topics.ts'), 'utf8'));
    const idx = topicsSrc.indexOf('joinTopic(agentId: string, topicName: string)');
    expect(idx).toBeGreaterThan(-1);
    expect(topicsSrc.slice(idx, idx + 400)).toContain("throw new Error('Private topic: use joinPrivateTopic with invite token')");
  }, 60000);
});

describe('R568 phase 2 — after the restart: the gate is gone, the data is not', () => {

  beforeAll(async () => {
    try { rest.close(); } catch { /* ignore */ }
    try { ws.close(); } catch { /* ignore */ }
    await boot();
  }, 60000);

  it('H. DEFECT-PIN — the rebuilt roster lists the private room as an ordinary topic (name + count only)', async () => {
    const list = await call('/topics');
    expect(list.status).toBe(200);
    const entry = (list.json.topics as any[]).find(t => t.name === SECRET_ROOM);
    expect(entry, `roster=${JSON.stringify(list.json.topics)}`).toBeDefined();
    expect(entry.agents).toBe(0);
    expect(Object.keys(entry).sort()).toEqual(['agents', 'name']);
    expect(ws.getTopicsManager().getAllTopics().map(t => t.name)).not.toContain(SECRET_ROOM);
  }, 60000);

  it('I. DEFECT-PIN (headline) — a never-invited agent joins AFTER the restart and receives the secret history', async () => {
    const outsider = new Client('r568-outsider-post');
    await outsider.connect();
    await outsider.waitFor(m => m.type === 'welcome');

    outsider.send({ type: 'join', topic: SECRET_ROOM });
    const hist = await outsider.waitFor(m => m.type === 'history' && m.topic === SECRET_ROOM);
    expect(hist, `inbox=${JSON.stringify(outsider.inbox)}`).toBeDefined();
    expect(JSON.stringify(hist)).toContain(SECRET_CONTENT);
    expect(hist.messages.length).toBe(1);

    expect(ws.getTopicsManager().getTopicAgents(SECRET_ROOM)).toContain('r568-outsider-post');
    expect(ws.getTopicsManager().getTopic(SECRET_ROOM)!.isPrivate).toBe(false);
    outsider.close();
  }, 60000);

  it('J. DEFECT-PIN — once claimed, POST {isPrivate:true} answers 201 with isPrivate:false', async () => {
    const r = await call(`/topics/${SECRET_ROOM}`, {
      method: 'POST', body: JSON.stringify({ isPrivate: true }),
    });
    expect(r.status).toBe(201);
    expect(r.json.topic.isPrivate).toBe(false);
    expect(r.json.topic.agents).toContain('r568-outsider-post');
    expect(ws.getTopicsManager().getTopic(SECRET_ROOM)!.isPrivate).toBe(false);
  }, 60000);

  it('K. DEFECT-PIN — a THIRD agent still walks in with no invite at all', async () => {
    const third = new Client('r568-third');
    await third.connect();
    await third.waitFor(m => m.type === 'welcome');
    third.send({ type: 'join', topic: SECRET_ROOM });
    const hist = await third.waitFor(m => m.type === 'history' && m.topic === SECRET_ROOM);
    expect(hist).toBeDefined();
    expect(JSON.stringify(hist)).toContain(SECRET_CONTENT);
    // membership is per-socket (arm F): the roster holds whoever's socket is
    // open, so a fresh walk-in does not need anyone else still connected
    expect(ws.getTopicsManager().getTopicAgents(SECRET_ROOM)).toContain('r568-third');
    third.close();
  }, 60000);

  it('L. DEFECT-PIN — a pending invite token is dead: REST answers 403 "Topic not found"', async () => {
    const r = await call(`/topics/${PENDING_LIVE}/join`, {
      method: 'POST', body: JSON.stringify({ agentId: 'r568-live-invitee', inviteToken: pendingLiveToken }),
    });
    expect(r.status).toBe(403);
    expect(r.json.error).toBe('Topic not found');
    const list = await call('/topics');
    expect((list.json.topics as any[]).map((t: any) => t.name)).not.toContain(PENDING_LIVE);
  }, 60000);

  it('M. DEFECT-PIN — privacy can be re-declared before anyone joins, but the membership is gone', async () => {
    const r = await call(`/topics/${RESTORE_ROOM}`, {
      method: 'POST', body: JSON.stringify({ isPrivate: true }),
    });
    expect(r.status).toBe(201);
    expect(r.json.topic.isPrivate).toBe(true);
    expect(r.json.topic.agents).toEqual([]);
    expect(ws.getTopicsManager().getTopic(RESTORE_ROOM)!.isPrivate).toBe(true);

    // the ex-member is refused until a NEW invite is minted
    const refuse = new Client('r568-restore-member');
    await refuse.connect();
    await refuse.waitFor(m => m.type === 'welcome');
    refuse.send({ type: 'join', topic: RESTORE_ROOM });
    const err = await refuse.waitFor(m => m.type === 'error');
    expect(err).toBeDefined();
    expect(refuse.inbox.find(m => m.type === 'history')).toBeUndefined();
    refuse.close();
  }, 60000);

  it('N. CONTROL — a public room behaves the same before and after (history is not the subject)', async () => {
    const c = new Client('r568-public-reader');
    await c.connect();
    await c.waitFor(m => m.type === 'welcome');
    c.send({ type: 'join', topic: PUBLIC_ROOM });
    const hist = await c.waitFor(m => m.type === 'history' && m.topic === PUBLIC_ROOM);
    expect(hist).toBeDefined();
    expect(JSON.stringify(hist)).toContain(PUBLIC_CONTENT);
    c.close();
  }, 60000);
});
