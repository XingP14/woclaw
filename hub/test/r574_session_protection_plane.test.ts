/**
 * R574 — the SESSION-PROTECTION plane: three fields claim to keep a session
 * out of the forgetting job's way. One has no reader at all, one is written by
 * an unauthenticated GET that rewrites the whole row, and one is NEGATIVE for
 * the first nine reads.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS IS NOT R570 / R549 / R572 / R463 / R456
 * ---------------------------------------------------------------------------
 * R570 measured the eviction ORDER BY's sign (the age term is reversed, so the
 * newest row leaves first). R549 measured the authorization posture (GET is
 * free, everything else needs a credential). R572 measured the router's edge
 * (unknown path → 405, no Allow header).
 *
 * None of them asked what the SCORE'S INPUTS are, i.e. whether the fields the
 * formula reads are actually written, actually read, and actually protective.
 * That is this round's plane: not the formula, the LEVERS.
 *
 * ---------------------------------------------------------------------------
 * WHAT THE TREE SAYS (read first, measured second)
 * ---------------------------------------------------------------------------
 *   - `rest_server.ts:1123` handleSessionGet: after `getSession(id)` it calls
 *     `sessionStore.incrementAccessCount(id)` — a GET performs a WRITE.
 *   - `requiresAuth = method !== 'GET' || ...` (rest_server.ts:236) ⇒ that
 *     write is reachable with NO credential.
 *   - `session_store.ts:133` incrementAccessCount = read the row, then
 *     `setSession({...existing, accessCount + 1, lastAccessedAt: now})` —
 *     and `setSession` is `INSERT OR REPLACE INTO sessions` over ALL 14
 *     columns (`db.ts:851`). There is no `UPDATE sessions` anywhere in src/
 *     (0 hits), so every counter bump rewrites transcript + summary too.
 *   - `flagged` — the REST route `POST /sessions/:id?action=flag` writes it
 *     (`rest_server.ts:1175` → `flagSession` → `setSession`). No SELECT, no
 *     WHERE, no ORDER BY in src/ ever mentions it ⇒ the flag protects nothing.
 *   - `handleSessionCreate` hardcodes `accessCount: 0`, `flagged: false`,
 *     `extracted: false` ⇒ a client cannot create a protected session either.
 *
 * ---------------------------------------------------------------------------
 * THE FINDINGS (measured against a REAL RestServer + REAL ClawDB)
 * ---------------------------------------------------------------------------
 *   A1  a session flagged through the REST flag endpoint is still an eviction
 *       candidate (flagged=true, importance 0.5 — returned by
 *       getEvictionCandidates(3,3,50)).
 *   A2  CENSUS: `flagged` never appears inside any SQL string in src/ — the
 *       field has a writer and ZERO readers.
 *   B1  an ANONYMOUS `GET /sessions/<id>` increments accessCount in the DB
 *       (0 → 1) and stamps lastAccessedAt (a read that writes, no credential).
 *   B2  the response body is stale by one: GET#1 returns accessCount 0 while
 *       the stored row is already 1 (the increment happens after the body's
 *       row was read).
 *   B3  CENSUS: the write is a whole-row INSERT OR REPLACE. Instrumenting
 *       `db.setSession` shows one call per GET, each carrying the full
 *       100 KB transcript ⇒ a read of a big session rewrites the big payload.
 *   B4  the same two operations at the STORE API (updateSession +
 *       incrementAccessCount, both awaited) lose the transcript 100% of the
 *       time — both read the row first, both write the whole row back.
 *   C1  the counter's protection is NEGATIVE for the first nine reads: of two
 *       twins, the one that was read sorts FIRST (is evicted first) at k=1..8,
 *       and only passes the never-read twin at k≥10.
 *   E   CONTROL (honest negative): over HTTP with the router's id shape, 8
 *       concurrent GETs do NOT clobber a PUT (0/60) — Node's single-threaded
 *       better-sqlite3 path serialises them. The unguarded shape only bites at
 *       the store API / on an async backend (B4).
 *
 * ---------------------------------------------------------------------------
 * POLARITY
 * ---------------------------------------------------------------------------
 * Every arm's title carries its role. DEFECT-PIN arms assert the OBSERVED
 * (defective) behaviour, so a repair flips them RED on purpose. CONTROL arms
 * assert a stable fact a repair must NOT flip. CENSUS arms read the source.
 *
 * Zero production change.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { ClawDB } from '../src/db.js';
import { SessionStore } from '../src/session_store.js';
import { RestServer } from '../src/rest_server.js';
import { WSServer } from '../src/ws_server.js';
import { GraphStore } from '../src/graph/store.js';
import { existsSync, rmSync, mkdirSync, readFileSync, readdirSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = join(HERE, '..', 'src');

function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
}

/** SQL line comments live INSIDE the template literals, so the TS stripper
 *  cannot see them. db.ts:524 is a real one (`-- R92.7 ...`). A census that
 *  reads SQL must ignore them (R574: found by the M5 negative control, which
 *  turned the census red by adding nothing but a comment). */
function stripSqlComments(src: string): string {
  return src.split('\n').map(l => (/^\s*--/.test(l) ? '' : l)).join('\n');
}

const TOKEN = 'r574-protection-token';
const DATA_DIR = '/tmp/woclaw-r574-' + Date.now();
const DAY = 24 * 60 * 60 * 1000;

const CFG: any = {
  port: 0,
  restPort: 0,
  host: '127.0.0.1',
  dataDir: DATA_DIR,
  storage: { type: 'sqlite', sqlitePath: `${DATA_DIR}/test.db` },
  authToken: TOKEN,
};

let db: ClawDB;
let ws: WSServer;
let rest: RestServer;
let graph: GraphStore;
let port = 0;

interface Resp { status: number; body: string; json: any }

async function call(path: string, method = 'GET', opts: { auth?: boolean; body?: any } = {}): Promise<Resp> {
  const headers: Record<string, string> = {};
  if (opts.auth !== false) headers.authorization = `Bearer ${TOKEN}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const body = await res.text();
  let json: any;
  try { json = JSON.parse(body); } catch { /* non-JSON is itself a datum */ }
  return { status: res.status, body, json };
}

/** The router resolves `/sessions/<seg>` to the id `/<seg>` (R557 F4). */
function seed(id: string, extra: Partial<any> = {}) {
  const now = Date.now();
  return db.setSession({
    id, agentId: 'a', framework: 'openclaw',
    startedAt: now - 30 * DAY, endedAt: now - 30 * DAY,
    transcript: '[]', importance: 0.5,
    accessCount: 0, lastAccessedAt: now - 30 * DAY,
    tags: [], extracted: false, flagged: false, createdAt: now - 30 * DAY,
    ...extra,
  } as any);
}

beforeAll(async () => {
  if (existsSync(DATA_DIR)) rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
  db = new ClawDB(CFG);
  ws = new WSServer(CFG, db);
  graph = new GraphStore();
  ws.getMemoryPool().graphStore = graph;
  rest = new RestServer(CFG, db, ws.getTopicsManager(), ws.getMemoryPool(), graph, ws);
  await rest.start();
  port = await rest.whenListening();
});

afterAll(async () => {
  try { rest?.close(); } catch { /* not started */ }
  try { ws?.close(); } catch { /* already closed */ }
  try { await db?.close(); } catch { /* already closed */ }
  if (existsSync(DATA_DIR)) rmSync(DATA_DIR, { recursive: true, force: true });
});

describe('R574 — the session-protection plane', () => {

  // ══ A1 DEFECT-PIN — a flagged session is still scheduled for deletion ══
  it('A1. DEFECT-PIN: a session flagged through the REST flag endpoint is still an eviction candidate', async () => {
    await seed('/fl');                       // importance 0.5, 30 days stale
    const r = await call('/sessions/fl?action=flag', 'POST', { body: { flagged: true } });
    expect(r.status).toBe(200);

    const row = await db.getSession('/fl');
    expect(row?.flagged, 'the flag really was written').toBe(true);

    const cand = await db.getEvictionCandidates(3.0, 3.0, 50);
    const ids = cand.sessions.map(s => s.id);
    expect(ids, 'the flag was written and read by nobody').toContain('/fl');
    await db.deleteSession('/fl');
  });

  // ══ A2 CENSUS — `flagged` appears in no SQL string in src/ ══
  it('A2. CENSUS: `flagged` has a writer and zero SQL readers anywhere in src/', async () => {
    const files = readdirSync(SRC_DIR).filter(f => f.endsWith('.ts'));
    let sqlHits: string[] = [];
    let totalMentions = 0;
    for (const f of files) {
      const src = stripSqlComments(stripComments(readFileSync(join(SRC_DIR, f), 'utf8')));
      const lines = src.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (/\bflagged\b/.test(lines[i])) {
          totalMentions++;
          // a SQL clause, not a JS field: the word sits after SELECT/WHERE/AND/ORDER
          if (/\b(SELECT|WHERE|AND|ORDER BY|SET)\b[^`'"]*\bflagged\b/.test(lines[i])) {
            sqlHits.push(`${f}:${i + 1}`);
          }
        }
      }
    }
    expect(sqlHits, 'no query reads the flag').toEqual([]);
    expect(totalMentions, 'the walker is not blind — the field IS mentioned').toBeGreaterThan(0);

    // non-vacuity: the same walker DOES see a SQL column that is read
    const dbSrc = stripComments(readFileSync(join(SRC_DIR, 'db.ts'), 'utf8'));
    expect(/SELECT[^`]*\bimportance\b/.test(dbSrc), 'the SQL walker finds a real column').toBe(true);
  });

  // ══ B1 DEFECT-PIN — an anonymous GET writes to the database ══
  it('B1. DEFECT-PIN: an ANONYMOUS GET /sessions/<id> increments accessCount and stamps lastAccessedAt', async () => {
    await seed('/rw');
    const before = await db.getSession('/rw');
    expect(before?.accessCount).toBe(0);

    const r = await call('/sessions/rw', 'GET', { auth: false });
    expect(r.status, 'no credential required for the read path').toBe(200);

    const after = await db.getSession('/rw');
    expect(after?.accessCount, 'the read wrote').toBe(1);
    expect(after?.lastAccessedAt ?? 0).toBeGreaterThan(Date.now() - 5000);
  });

  // ══ B2 DEFECT-PIN — the body is stale by one ══
  it('B2. DEFECT-PIN: GET#1 returns accessCount 0 while the stored row is already 1', async () => {
    await seed('/lag');
    const r = await call('/sessions/lag', 'GET', { auth: false });
    expect(r.json.session.accessCount, 'the body carries the pre-increment row').toBe(0);
    expect((await db.getSession('/lag'))?.accessCount, 'the store already moved on').toBe(1);

    const r2 = await call('/sessions/lag', 'GET', { auth: false });
    expect(r2.json.session.accessCount, 'second read sees the first increment').toBe(1);
    expect((await db.getSession('/lag'))?.accessCount).toBe(2);
  });

  // ══ B3 DEFECT-PIN — one GET = one whole-row INSERT OR REPLACE ══
  it('B3. DEFECT-PIN: each GET rewrites the whole row — `setSession` is called once per GET carrying the full transcript', async () => {
    const BIG = 'T'.repeat(100_000);
    await seed('/big', { transcript: BIG });

    const orig = db.setSession.bind(db);
    let calls = 0;
    let maxPayload = 0;
    (db as any).setSession = async (s: any) => { calls++; maxPayload = Math.max(maxPayload, (s.transcript ?? '').length); return orig(s); };
    try {
      for (let i = 0; i < 5; i++) await call('/sessions/big', 'GET', { auth: false });
    } finally {
      (db as any).setSession = orig;
    }
    expect(calls, 'one write per read').toBe(5);
    expect(maxPayload, 'each write carried the 100 KB payload').toBe(100_000);
    expect((await db.getSession('/big'))?.transcript.length).toBe(100_000);
  });

  // ══ B4 DEFECT-PIN — the read-modify-write loses the write at the store API ══
  it('B4. DEFECT-PIN: updateSession and incrementAccessCount awaited together lose the transcript 50/50', async () => {
    const store = new SessionStore(db);
    let lost = 0;
    const ROUNDS = 50;
    for (let i = 0; i < ROUNDS; i++) {
      await seed('/il', { transcript: 'OLD' });
      await Promise.all([
        store.updateSession('/il', { transcript: 'NEW' }),
        store.incrementAccessCount('/il'),
      ]);
      const row = await db.getSession('/il');
      if (row?.transcript !== 'NEW') lost++;
    }
    expect(lost, 'both read the row, both write the whole row back').toBe(ROUNDS);
  });

  // ══ C1 DEFECT-PIN — the protection is negative for the first nine reads ══
  it('C1. DEFECT-PIN: of two twins the READ one sorts first at k=1..8, and only passes the twin at k>=10', async () => {
    const firstOf = async (k: number): Promise<string> => {
      await db.deleteSession('/tw');
      await db.deleteSession('/rd');
      await seed('/tw');
      await seed('/rd');
      for (let i = 0; i < k; i++) await call('/sessions/rd', 'GET', { auth: false });
      const cand = await db.getEvictionCandidates(3.0, 3.0, 50);
      const ids = cand.sessions.map(s => s.id).filter(id => id === '/rd' || id === '/tw');
      return ids[0] ?? '';
    };

    const early: string[] = [];
    for (const k of [1, 2, 3, 5, 8]) early.push(await firstOf(k));
    expect(early, 'being read makes a session a BETTER eviction candidate').toEqual(
      ['/rd', '/rd', '/rd', '/rd', '/rd'],
    );

    const late: string[] = [];
    for (const k of [10, 12]) late.push(await firstOf(k));
    expect(late, 'only past the crossing does the count protect').toEqual(['/tw', '/tw']);
  });

  // ══ D1 DEFECT-PIN — a client cannot create a flagged session ══
  it('D1. DEFECT-PIN: POST /sessions drops flagged / accessCount / extracted from the body', async () => {
    const r = await call('/sessions', 'POST', {
      body: { id: 'crd', agentId: 'a', framework: 'openclaw', startedAt: Date.now(),
        transcript: '[]', importance: 0.5, flagged: true, extracted: true, accessCount: 7 },
    });
    expect(r.status).toBe(201);
    const row = await db.getSession('crd');
    expect(row?.flagged, 'flagged was dropped').toBe(false);
    expect(row?.extracted, 'extracted was dropped').toBe(false);
    expect(row?.accessCount, 'accessCount was dropped').toBe(0);
    await db.deleteSession('crd');
  });

  // ══ E CONTROL — concurrent GETs do not clobber a PUT over HTTP today ══
  it('E. CONTROL: 8 concurrent GETs do not clobber a PUT over HTTP (Node serialises the synchronous sqlite path)', async () => {
    await seed('/cc', { transcript: 'BASE' });
    let lost = 0;
    const ROUNDS = 20;
    for (let i = 0; i < ROUNDS; i++) {
      await seed('/cc', { transcript: 'BASE' });
      const target = 'V' + i;
      const ops: Promise<any>[] = [
        call('/sessions/cc', 'PUT', { body: { transcript: target } }),
        ...Array.from({ length: 8 }, () => call('/sessions/cc', 'GET', { auth: false })),
      ];
      const res = await Promise.allSettled(ops);
      for (const r of res) if (r.status === 'rejected') lost++;
      if ((await db.getSession('/cc'))?.transcript !== target) lost++;
    }
    expect(lost, 'the unguarded shape does not bite over HTTP today').toBe(0);
    await db.deleteSession('/cc');
  }, 60_000);

  // ══ F CONTROL — the count does increment once per sequential read ══
  it('F. CONTROL: five sequential GETs increment accessCount exactly five times', async () => {
    await seed('/seq');
    for (let i = 0; i < 5; i++) await call('/sessions/seq', 'GET', { auth: false });
    expect((await db.getSession('/seq'))?.accessCount).toBe(5);
    await db.deleteSession('/seq');
  });

  // ══ G CONTROL — the importance floor still gates the candidate list ══
  it('G. CONTROL: the floor still gates (a row at/above the floor is not a candidate; at a higher threshold it is)', async () => {
    await seed('/above', { importance: 8.0 });
    const under = await db.getEvictionCandidates(3.0, 3.0, 50);
    expect(under.sessions.map(s => s.id)).not.toContain('/above');
    const over = await db.getEvictionCandidates(99, 99, 50);
    expect(over.sessions.map(s => s.id)).toContain('/above');
    await db.deleteSession('/above');
  });

  // ══ H CONTROL — writes without a credential are refused ══
  it('H. CONTROL: the write verb that flips the flag needs a credential (401 without one)', async () => {
    await seed('/prot');
    const r = await call('/sessions/prot?action=flag', 'POST', { auth: false, body: { flagged: true } });
    expect(r.status).toBe(401);
    expect((await db.getSession('/prot'))?.flagged).toBe(false);
    await db.deleteSession('/prot');
  });
});
