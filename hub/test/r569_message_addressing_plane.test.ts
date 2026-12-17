/**
 * R569 — the MESSAGE-ADDRESSING plane: six doc sites advertise `@agent`
 * mention routing; no production line reads a mention.
 *
 * ---------------------------------------------------------------------------
 * THE PLANE, AND WHY IT IS NOT R476 / R522 / R555 / R556 / R557
 * ---------------------------------------------------------------------------
 * R476 measured the DELIVERY OUTCOME of a broadcast (persisted, never recorded
 * per recipient; ack `sent:true` is constant). R555 measured the FEDERATION
 * dispatch. R556 measured the ROSTER frames. R557 measured the REST router's
 * offsets. None of them asked the prior question:
 *
 *     given a topic message, WHOSE IS IT?
 *
 * On this hub the answer today is: everyone in the topic. That is a perfectly
 * ordinary pub/sub contract — EXCEPT the docs say otherwise, in six places
 * across four files (README.md, README_zh.md, docs/README.md, docs/README_zh.md):
 *
 *   docs/README.md:158  "When a topic message includes `@agent` mentions,
 *                        WoClaw routes it only to the mentioned agents that
 *                        are already members of that topic."
 *   docs/README_zh.md:156 "`@agent` 点名消息只会发送给该 Topic 中被点到的智能体"
 *   docs/README.md:56   "Real-time message routing between agents, with `@agent` targeting"
 *   docs/README_zh.md:224 "独立消息历史，并支持 `@agent` 点名路由"
 *   README.md:27 / 59, README_zh.md:27 / 59
 *
 * ---------------------------------------------------------------------------
 * WHAT THE FILES SAY (established from the files, then measured)
 * ---------------------------------------------------------------------------
 *   - `handleChatMessage(fromAgent, topic, content)` (ws_server.ts:419) takes
 *     the content and never parses it: it calls `this.topics.broadcast(topic,
 *     message)` (ws_server.ts:437) with NO exclude and NO filter, then sends
 *     the frame to every returned agent id.
 *   - `TopicsManager.broadcast(topicName, message, excludeAgent?)` (topics.ts:130)
 *     returns every `topic.agents` member except `excludeAgent` — it is a
 *     pure membership fan-out and has no notion of an address.
 *   - `InboundMessage` (types.ts:67-92) has no recipient field (`to`, `toAgent`,
 *     `mentions`) for a `message` frame. `toAgent` exists only for delegations.
 *   - The plugin client API is `sendMessage(topic, content)` (channel.ts:305)
 *     — two arguments, no recipients.
 *   - The `@agent` claim entered the tree in aeccdea (2026-04-10,
 *     "docs: add Hermes agent roadmap support") — 8 files, all docs/site,
 *     no `hub/src` file. It is prose that never had an implementation.
 *   - SPEC.md (the protocol document) has no mention vocabulary at all.
 *
 * ---------------------------------------------------------------------------
 * THE FINDINGS (measured against a REAL WSServer + REAL ClawDB + REAL ws)
 * ---------------------------------------------------------------------------
 *   F1 (headline) An addressed message is delivered to every other member of
 *       the topic: alice writes "@bob please review" in a topic holding
 *       {bob, carol}; CAROL receives it.
 *   F2 One frame, N recipients: bob's and carol's copies carry the SAME id —
 *       there is no per-recipient addressing, only one broadcast.
 *   F3 A mention of a NON-member (@dave) is neither delivered nor reported:
 *       no error frame, no "not a member" note, and the message still goes
 *       to all members.
 *   F4 The client API cannot express a recipient at all
 *       (`sendMessage(topic, content)`).
 *   F5 PUBLICATION — four doc files, six claim sites. SPEC.md has none.
 *   F6 CENSUS — no production line in `hub/src` carries any mention/address
 *       vocabulary (comments stripped; negative control on the same walker).
 *
 *   CONTROL  the broadcast itself works: a member receives, the sender gets
 *            the message plus its `sent:true` ack, a non-member receives
 *            nothing, and a message with no `@` behaves identically.
 *
 * NOTE (R569-1): `broadcast(topic, message)` is called WITHOUT `excludeAgent`
 * in `handleChatMessage`, so the SENDER also receives the broadcast frame —
 * and then a second frame `{...message, sent: true}`. Measured, not judged:
 * the sender receiving twice is a delivery-outcome question (R476's plane),
 * not this round's subject.
 *
 * Zero production change. Roles are explicit: DEFECT-PIN (a repair flips it
 * RED) · CONTROL (a repair must not) · PUBLICATION · CENSUS.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { WebSocket } from 'ws';
import { ClawDB } from '../src/db.js';
import { WSServer } from '../src/ws_server.js';
import { readFileSync, readdirSync, statSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..', 'src');
const REPO = join(HERE, '..', '..');

const TOKEN = 'r569-addressing-token';
const DATA_DIR = '/tmp/woclaw-r569-addressing';
const CFG: any = {
  port: 0, restPort: 0, host: '127.0.0.1', dataDir: DATA_DIR,
  storage: { type: 'sqlite', sqlitePath: `${DATA_DIR}/r569.db` },
  authToken: TOKEN,
};

const TOPIC = 'r569-addressing-room';
const QUIET_TOPIC = 'r569-quiet-room';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

let db: ClawDB, ws: WSServer;
let wsPort = 0;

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

async function joinTopic(c: Client, topic: string): Promise<void> {
  c.send({ type: 'join', topic });
  const hist = await c.waitFor(m => m.type === 'history' && m.topic === topic);
  expect(hist, `${c.agentId} never got history for ${topic}`).toBeDefined();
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

let alice: Client, bob: Client, carol: Client, outsider: Client;

beforeAll(async () => {
  if (existsSync(DATA_DIR)) rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
  db = new ClawDB(CFG);
  ws = new WSServer(CFG, db);
  wsPort = await ws.whenListening();

  alice = new Client('r569-alice');
  bob = new Client('r569-bob');
  carol = new Client('r569-carol');
  outsider = new Client('r569-outsider');
  for (const c of [alice, bob, carol]) {
    await c.connect();
    await c.waitFor(m => m.type === 'welcome');
    await joinTopic(c, TOPIC);
  }
  await outsider.connect();
  await outsider.waitFor(m => m.type === 'welcome');
  // outsider intentionally does NOT join TOPIC
}, 60000);

afterAll(async () => {
  for (const c of [alice, bob, carol, outsider]) c?.close();
  try { ws?.close(); } catch { /* ignore */ }
  try { await db?.close(); } catch { /* ignore */ }
  try { if (existsSync(DATA_DIR)) rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
}, 30000);

describe('R569 — the message-addressing plane', () => {

  it('A. CENSUS (DEFECT-PIN) — no production line in hub/src carries mention/address vocabulary', () => {
    const files = walkTs(SRC);
    const code = files.map(f => ({ name: f.slice(SRC.length + 1), body: stripComments(readFileSync(f, 'utf8')) }));

    // same walker, positive control: the vocabulary it CAN see
    const withBroadcast = code.filter(f => f.body.includes('broadcast')).map(f => f.name).sort();
    expect(withBroadcast).toContain('topics.ts');
    expect(withBroadcast).toContain('ws_server.ts');

    // An address token has no slash: `'@woclaw/hub'` (an npm scope / OTLP
    // scope name, otlp_sink.ts:159) is not a mention, and the derivation has
    // to be able to say so. Excluded, and the exclusion is asserted below.
    const atLiterals = (body: string): string[] =>
      [...body.matchAll(/['"`](@[^'"`\s]*)/g)].map(m => m[1]).filter(t => !t.includes('/'));
    const atHits = code.filter(f => atLiterals(f.body).length > 0).map(f => f.name);
    const mentionHits = code.filter(f => /mention/i.test(f.body)).map(f => f.name);
    expect([...new Set([...atHits, ...mentionHits])]).toEqual([]);

    // the ONE @-literal in the tree is an npm scope, and the predicate can see it
    const scope = code.find(f => f.name === 'otlp_sink.ts')!;
    expect(scope.body).toContain("'@woclaw/hub'");
    expect(atLiterals(scope.body)).toEqual([]);
  });

  it('A2. CENSUS (DEFECT-PIN) — the message frame carries no recipient and the dispatch passes only topic+content', () => {
    const types = readFileSync(join(SRC, 'types.ts'), 'utf8');
    const inbound = types.slice(types.indexOf('export interface InboundMessage'));
    const iface = inbound.slice(0, inbound.indexOf('\n}') + 2);
    expect(iface).not.toMatch(/\bmentions?\b/);
    expect(iface).not.toMatch(/\brecipients?\b/);

    const wsSrc = stripComments(readFileSync(join(SRC, 'ws_server.ts'), 'utf8'));
    const dispatch = wsSrc.slice(wsSrc.indexOf("case 'message':"));
    const caseBlock = dispatch.slice(0, dispatch.indexOf('break;'));
    expect(caseBlock).toContain('handleChatMessage(agentId, msg.topic, msg.content)');
    // no other argument is threaded: the frame has nothing else to pass
    expect(caseBlock).not.toMatch(/recipient|mention|to\b/);

    // and the broadcast call is a whole-topic fan-out with no filter argument
    const chat = wsSrc.slice(wsSrc.indexOf('private async handleChatMessage'));
    const body = chat.slice(0, chat.indexOf('private async handleJoin'));
    const cast = body.slice(body.indexOf('this.topics.broadcast('));
    expect(cast.slice(0, cast.indexOf(')') + 1)).toBe('this.topics.broadcast(topic, message)');
  });

  it('B. DEFECT-PIN (headline) — an @bob message is delivered to CAROL', async () => {
    alice.send({ type: 'message', topic: TOPIC, content: '@r569-bob please review the diff' });
    const bobs = await bob.waitFor(m => m.type === 'message' && typeof m.content === 'string' && m.content.includes('@r569-bob'));
    expect(bobs, 'bob did not receive the addressed message').toBeDefined();
    const carols = await carol.waitFor(m => m.type === 'message' && typeof m.content === 'string' && m.content.includes('@r569-bob'));
    expect(carols, 'carol received nothing — the mention routed?').toBeDefined();
    expect(carols.content).toBe('@r569-bob please review the diff');
    expect(carols.from).toBe('r569-alice');
  });

  it('B2. DEFECT-PIN — bob and carol get the SAME frame id: one broadcast, not per-recipient addressing', async () => {
    const b = await bob.waitFor(m => m.type === 'message' && typeof m.content === 'string' && m.content.includes('@r569-bob'));
    const c = await carol.waitFor(m => m.type === 'message' && typeof m.content === 'string' && m.content.includes('@r569-bob'));
    expect(b).toBeDefined();
    expect(c).toBeDefined();
    expect(c.id).toBe(b.id);
  });

  it('C. DEFECT-PIN — a mention of a NON-member is neither delivered to it nor reported; the topic still broadcasts', async () => {
    const before = alice.inbox.filter(m => m.type === 'error').length;
    alice.send({ type: 'message', topic: TOPIC, content: '@r569-dave you are not in this room' });

    const bobs = await bob.waitFor(m => m.type === 'message' && String(m.content).includes('@r569-dave'));
    const carols = await carol.waitFor(m => m.type === 'message' && String(m.content).includes('@r569-dave'));
    expect(bobs, 'members did not receive the message that names a non-member').toBeDefined();
    expect(carols, 'carol did not receive it either').toBeDefined();

    await sleep(150);
    const errorsAfter = alice.inbox.filter(m => m.type === 'error').length;
    expect(errorsAfter).toBe(before);           // no error for the unknown address
    expect(outsider.inbox.filter(m => m.type === 'message').length).toBe(0); // and it was not leaked to the non-member
  });

  it('D. CONTROL — plain broadcast works: member receives, non-member does not', async () => {
    alice.send({ type: 'message', topic: TOPIC, content: 'plain broadcast with no mention' });
    const bobs = await bob.waitFor(m => m.type === 'message' && m.content === 'plain broadcast with no mention');
    expect(bobs).toBeDefined();
    const carols = await carol.waitFor(m => m.type === 'message' && m.content === 'plain broadcast with no mention');
    expect(carols).toBeDefined();
    await sleep(150);
    expect(outsider.inbox.filter(m => m.type === 'message').length).toBe(0);
  });

  it('D2. CONTROL — the sender gets its own frame plus the sent:true ack (measured, not judged)', async () => {
    const self = await alice.waitFor(m => m.type === 'message' && m.content === 'plain broadcast with no mention');
    expect(self).toBeDefined();
    const ack = await alice.waitFor(m => m.type === 'message' && m.content === 'plain broadcast with no mention' && m.sent === true);
    expect(ack).toBeDefined();
    expect(ack.id).toBe(self.id);
  });

  it('E. PUBLICATION — four doc files advertise @agent mention routing', () => {
    const readme = readFileSync(join(REPO, 'README.md'), 'utf8');
    const readmeZh = readFileSync(join(REPO, 'README_zh.md'), 'utf8');
    const docsReadme = readFileSync(join(REPO, 'docs', 'README.md'), 'utf8');
    const docsReadmeZh = readFileSync(join(REPO, 'docs', 'README_zh.md'), 'utf8');

    // the strongest claim: only the mentioned members receive
    expect(docsReadme).toContain('routes it only to the mentioned agents that are already members of that topic');
    expect(docsReadmeZh).toContain('只会发送给该 Topic 中被点到的智能体');
    // and the three lighter ones
    expect(readme).toContain('Topic pub/sub with `@agent` mentions');
    expect(readme).toContain('Topic messages can target one or more agents with `@agent` syntax');
    expect(readmeZh).toContain('支持 `@agent` 点名');
    expect(docsReadme).toContain('with `@agent` targeting');
    expect(docsReadmeZh).toContain('支持 `@agent` 点名路由');

    const withClaim = [readme, readmeZh, docsReadme, docsReadmeZh].filter(t => t.includes('@agent')).length;
    expect(withClaim).toBe(4);
  });

  it('E2. PUBLICATION — the protocol document (SPEC.md) never mentions a mention/recipient vocabulary', () => {
    const spec = readFileSync(join(REPO, 'SPEC.md'), 'utf8');
    expect(spec).not.toMatch(/@agent/);
    expect(spec).not.toMatch(/mention/i);
    // control: the spec DOES describe the message frame
    expect(spec).toContain('"type": "message"');
  });

  it('F. DEFECT-PIN — the client API cannot express a recipient: sendMessage(topic, content)', () => {
    const ch = readFileSync(join(SRC, '..', '..', 'plugin', 'src', 'channel.ts'), 'utf8');
    const sig = ch.slice(ch.indexOf('async sendMessage('));
    expect(sig.slice(0, sig.indexOf('{'))).toContain('async sendMessage(topic: string, content: string): Promise<void>');
  });
});
