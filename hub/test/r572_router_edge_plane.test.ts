/**
 * R572 — the ROUTER-EDGE plane: the status vocabulary at the edge of the
 * route table. An unknown path is answered `405 Method not allowed`, and the
 * `Allow` header that 405 is required to carry is absent everywhere.
 *
 * ---------------------------------------------------------------------------
 * THE PLANE, AND WHY IT IS NOT R566 / R549 / R485 / R557
 * ---------------------------------------------------------------------------
 * R566 measured the *fault attribution* of a live write path (400 vs 5xx on
 * /memory). R549 measured the *authorization boundary* (what the word GET
 * buys). R485 measured *dead routing* — one endpoint that is documented and
 * unreachable (and happens to answer 405 for every method). R557 measured the
 * *path-slice offsets* (slice(N) vs prefix length).
 *
 * None of them asked what the router says when it does not know the path at
 * all, or what it says when the method really is wrong. This round measures
 * exactly that edge: the one `else` branch at rest_server.ts:564-566, the 14
 * `sendJsonError(res, 405, ...)` sites it belongs to, and the CORS/preflight
 * headers that sit in front of them.
 *
 * ---------------------------------------------------------------------------
 * WHAT THE FILES SAY (read first; measured second)
 * ---------------------------------------------------------------------------
 *   - rest_server.ts:244-247  `if (path === '/health')` / `else if (path ===
 *     '/ready')` — NO method test at all. Any verb reaches the handler.
 *   - rest_server.ts:564-566  the catch-all: `else { sendJsonError(res, 405,
 *     'Method not allowed'); }`. It answers for paths that match NOTHING.
 *   - rest_server.ts:220  `Access-Control-Allow-Methods: GET, POST, DELETE,
 *     OPTIONS` — the only method advertisement in the file. PUT is a routed
 *     verb (handleSessionRequest, :1239) and is not in this list.
 *   - sendJsonError (:1423) writes `{ 'Content-Type': 'application/json' }`
 *     and nothing else. `Allow` appears 0 times in the file.
 *   - 14 sites call `sendJsonError(res, 405, ...)`; 14 sites call
 *     `sendJsonError(res, 404, ...)`, every one of them for a missing *id*
 *     inside a live route, never for a missing path.
 *
 * ---------------------------------------------------------------------------
 * THE FINDINGS (measured against a REAL RestServer booted from this tree)
 * ---------------------------------------------------------------------------
 *   F1  An unknown path answers 405 `Method not allowed` for GET and for POST.
 *       RFC 9110 §15.5.6: 405 indicates the method is "known by the origin
 *       server but not supported by the target resource" — the target
 *       resource is presumed to exist. A client that typoed the URL is told
 *       to change its verb.
 *   F2  No 405 response carries an `Allow` header. §15.5.6 says the origin
 *       server "MUST generate an Allow header field in a 405 response
 *       containing a list of the target resource's currently supported
 *       methods". Measured on the wire (403/404/405 response headers are the
 *       same three CORS headers + Content-Type) and by census (0 `Allow`
 *       literals in the file).
 *   F3  HEAD is 405 on every GET route (/topics, /memory, /graph/stats,
 *       /sessions) but 200 on /health and /ready. §9.3.2: HEAD is identical
 *       to GET except that the server MUST NOT send content. The two probes
 *       disagree with each other and both disagree with the spec.
 *   F4  The preflight answer advertises `GET, POST, DELETE, OPTIONS` while
 *       PUT is a routed verb: PUT /sessions/:id reaches a handler (400
 *       "Session not found", not 405). A cross-origin browser client is
 *       therefore refused by the browser for a method the server supports.
 *   F5  /health and /ready are method-blind: POST / DELETE / PUT /health and
 *       PATCH /ready all answer 200 with the status body. A "DELETE /health"
 *       is a success.
 *   F6  CENSUS: 14 405 sites, 0 `Allow` headers; the string `Allow` appears 3
 *       times in rest_server.ts and all 3 are CORS header names (lines 219-221).
 *
 * ---------------------------------------------------------------------------
 * CONTROLS
 * ---------------------------------------------------------------------------
 *   C1  A real method mismatch on a real path (POST /topics) is 405 and the
 *       same path is 200 on GET — so the router does distinguish verbs.
 *   C2  404 is reachable and distinct: GET /memory/<absent> is 404
 *       'Key not found' — for a missing id, not for a missing path.
 *   C3  The auth gate precedes routing: an unauthenticated POST to an unknown
 *       path is 401, not 405.
 *
 * ---------------------------------------------------------------------------
 * POLARITY
 * ---------------------------------------------------------------------------
 * Every arm's title carries its role. DEFECT-PIN arms assert the OBSERVED
 * (defective) behaviour, so a repair flips them RED on purpose. CONTROL arms
 * assert a stable fact a repair must NOT flip. Suite polarity is uniform.
 *
 * Zero production change.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { ClawDB } from '../src/db.js';
import { RestServer } from '../src/rest_server.js';
import { WSServer } from '../src/ws_server.js';
import { GraphStore } from '../src/graph/store.js';
import { existsSync, rmSync, mkdirSync, readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..', 'src', 'rest_server.ts');

/** Remove // line comments and /* block comments *\/ so a code census is not
 *  satisfied by a comment that merely names the vocabulary (R569 discipline). */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
}

const TOKEN = 'r572-router-edge-token';
const DATA_DIR = '/tmp/woclaw-r572-' + Date.now();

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

interface Resp { status: number; body: string; json: any; headers: Record<string, string> }

async function call(
  path: string,
  method = 'GET',
  opts: { auth?: boolean; body?: string; headers?: Record<string, string> } = {},
): Promise<Resp> {
  const headers: Record<string, string> = { ...(opts.headers || {}) };
  if (opts.auth !== false) headers.authorization = `Bearer ${TOKEN}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers,
    ...(opts.body !== undefined ? { body: opts.body } : {}),
  });
  const body = await res.text();
  const h: Record<string, string> = {};
  res.headers.forEach((v, k) => { h[k.toLowerCase()] = v; });
  let json: any = undefined;
  try { json = JSON.parse(body); } catch { /* non-JSON body is itself a datum */ }
  return { status: res.status, body, json, headers: h };
}

beforeAll(async () => {
  if (existsSync(DATA_DIR)) rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
  db = new ClawDB(CFG);
  ws = new WSServer(CFG, db);
  graph = new GraphStore();
  ws.getMemoryPool().graphStore = graph;   // same wiring as index.ts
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

describe('R572 — the router-edge plane: 405 for a path that does not exist, and the Allow header that never arrives', () => {

  // ══ C1 CONTROL — the router does distinguish verbs on a path it knows ══
  it('C1. CONTROL: a real method mismatch on a real path is 405, and the same path answers 200 on GET', async () => {
    const get = await call('/topics', 'GET');
    expect(get.status).toBe(200);
    const post = await call('/topics', 'POST', { body: '{}' });
    expect(post.status).toBe(405);
    expect(post.json.error).toBe('Method not allowed');
  });

  // ══ F1 DEFECT-PIN — an unknown PATH is answered 405 ═════════════════════
  it('F1a. DEFECT-PIN: GET on a path that matches no route answers 405 "Method not allowed"', async () => {
    for (const p of ['/no-such-route', '/v2/topics', '/healthz']) {
      const r = await call(p, 'GET');
      expect(r.status).toBe(405);
      expect(r.json.error).toBe('Method not allowed');
    }
  });

  it('F1b. DEFECT-PIN: POST on a path that matches no route answers 405 too (same as a wrong verb)', async () => {
    const r = await call('/no-such-route', 'POST', { body: '{}' });
    expect(r.status).toBe(405);
    expect(r.json.error).toBe('Method not allowed');

    // and it is the SAME body/status pair a real wrong-verb call produces
    const wrongVerb = await call('/topics', 'POST', { body: '{}' });
    expect(r.status).toBe(wrongVerb.status);
    expect(r.body).toBe(wrongVerb.body);
  });

  // ══ F2 DEFECT-PIN — the 405 carries no Allow header ═════════════════════
  it('F2a. DEFECT-PIN: a 405 response carries no Allow header (RFC 9110 §15.5.6 requires one)', async () => {
    const r = await call('/topics', 'POST', { body: '{}' });
    expect(r.status).toBe(405);
    expect(r.headers['allow']).toBeUndefined();
  });

  it('F2b. CENSUS (DEFECT-PIN): every `Allow` token in rest_server.ts is a CORS header name — no 405 carries an Allow header', () => {
    const src = stripComments(readFileSync(SRC, 'utf8'));
    // `Allow` appears only as the CORS header names (Access-Control-Allow-*).
    // Comments are stripped first, so a comment that MENTIONS an Allow header
    // is a no-op for this instrument (R569's census discipline).
    const allowTokens = (src.match(/\bAllow\b/g) || []).length;
    const corsTokens = (src.match(/Access-Control-Allow-/g) || []).length;
    expect(corsTokens).toBeGreaterThan(0);
    expect(allowTokens).toBe(corsTokens);
    expect(/\bsetHeader\(\s*['"]allow['"]/i.test(src)).toBe(false);
  });

  // ══ F3 DEFECT-PIN — HEAD: 405 on GET routes, 200 on /health ═════════════
  it('F3a. DEFECT-PIN: HEAD on a GET route answers 405 (HEAD is supposed to be GET without the body)', async () => {
    for (const p of ['/topics', '/memory', '/graph/stats', '/sessions']) {
      const r = await call(p, 'HEAD');
      expect(r.status).toBe(405);
    }
  });

  it('F3b. DEFECT-PIN: the two probes disagree — HEAD /health is 200 while HEAD /topics is 405', async () => {
    const health = await call('/health', 'HEAD');
    expect(health.status).toBe(200);
    const topics = await call('/topics', 'HEAD');
    expect(topics.status).toBe(405);
  });

  // ══ F4 DEFECT-PIN — preflight advertises no PUT although PUT is routed ══
  it('F4. DEFECT-PIN: the CORS preflight advertises GET, POST, DELETE, OPTIONS and omits PUT, which is a routed verb', async () => {
    // (a) the header the browser reads
    const pre = await call('/sessions/whatever', 'OPTIONS', {
      auth: false,
      headers: { Origin: 'http://x.test', 'Access-Control-Request-Method': 'PUT' },
    });
    expect(pre.status).toBe(200);
    const acam = pre.headers['access-control-allow-methods'] ?? '';
    expect(acam).toBe('GET, POST, DELETE, OPTIONS');
    expect(acam).not.toMatch(/\bPUT\b/);

    // (b) PUT really is routed: it reaches handleSessionUpdate, it is NOT a 405
    const put = await call('/sessions/r572-absent', 'PUT', { body: JSON.stringify({ importance: 8 }) });
    expect(put.status).not.toBe(405);
    expect(put.status).toBeLessThan(500);
  });

  // ══ F5 DEFECT-PIN — /health and /ready are method-blind ═════════════════
  it('F5a. DEFECT-PIN: POST / DELETE / PUT on /health answer 200, not 405', async () => {
    for (const m of ['POST', 'DELETE', 'PUT']) {
      const r = await call('/health', m, { body: m === 'DELETE' ? undefined : '{}' });
      expect(r.status).toBe(200);
      expect(r.json.status).toBe('ok');
    }
  });

  it('F5b. DEFECT-PIN: PATCH /ready answers 200 too', async () => {
    const r = await call('/ready', 'PATCH', { body: '{}' });
    expect(r.status).toBe(200);
    expect(r.json.status).toBe('ready');
  });

  // ══ F6 CENSUS — the catch-all is the only path-level answer, and it is 405 ══
  it('F6. CENSUS (DEFECT-PIN): every 404 site is an id lookup; no site answers 404 for an unknown path', () => {
    const src = readFileSync(SRC, 'utf8');
    const sites404 = src.split('\n').filter(l => l.includes('sendJsonError(res, 404,'));
    expect(sites404.length).toBeGreaterThanOrEqual(14);
    for (const line of sites404) {
      expect(line).toMatch(/not found|No path found|errorMessage\(e\)/i);
    }
    // the only path-level fallback is the 405 pair
    expect(src).toMatch(/path === '\/sessions' \|\| path\.startsWith\('\/sessions\/'\)\) \{\s*\n\s*this\.handleSessionRequest[^\n]*\n\s*\} else \{\s*\n\s*RestServer\.sendJsonError\(res, 405, 'Method not allowed'\);/);
  });

  // ══ C2 CONTROL — 404 exists, for a missing id ═══════════════════════════
  it('C2. CONTROL: 404 is reachable for a missing id inside a live route', async () => {
    const r = await call('/memory/r572:absent');
    expect(r.status).toBe(404);
    expect(r.json.error).toBe('Key not found');
  });

  // ══ C3 CONTROL — auth precedes routing ══════════════════════════════════
  it('C3. CONTROL: an unauthenticated POST to an unknown path is 401, not 405', async () => {
    const r = await call('/no-such-route', 'POST', { auth: false, body: '{}' });
    expect(r.status).toBe(401);
  });
});
