/**
 * R566 — the REST FAULT-ATTRIBUTION plane: every failure of the memory write
 * path answers `400`, so the status code names the caller as the cause of a
 * server-side fault — and one of those 400s is returned AFTER the row landed.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS PLANE, AND WHY IT IS NOT R549 / R565 / R482
 * ---------------------------------------------------------------------------
 * R565 owns the WS error frame's *effect* disposition (DidNotHappen / InDoubt /
 * Landed) and queued item 565.17 by name: "本轮只覆盖 WS 错误帧，
 * `rest_server.ts` 错误面完全未测". This round executes that queued item.
 *
 * R549 owns the REST *authorization* boundary (what a method name buys). This
 * round says nothing about who may call.
 *
 * R482 owns the dedup *predicate* vs the *column set* it writes.
 *
 * The axis measured here is a fourth one and is orthogonal to all three:
 * **FAULT ATTRIBUTION** — when a REST call fails, does the status code tell the
 * caller whose fault it was, and does it tell them whether the effect landed?
 * HTTP's status classes already encode the answer (4xx = your request, 5xx =
 * my failure), and the hub discards that distinction on its busiest write path.
 *
 * ---------------------------------------------------------------------------
 * EXTERNAL LEG (measured first, control-first; NOT greenfield)
 * ---------------------------------------------------------------------------
 * Measured 2026-12-14, HN Algolia, `tags=story`, same socket, same tick:
 *   control `agent`                                = 590,444
 *   control `LLM`                                  = 607,655
 *   `agent error REST status code`                 = 2   (1 @1pt 2015, 1 unrelated)
 *   `http status code ambiguous side effect`       = 0
 *   `rest api idempotency key retry semantics`     = 0
 *   `X- conflict header response semantics`        = 0
 * 3/4 TRUE ZERO with both controls live ⇒ the zeros are evidence, not a dead
 * probe. Not reported as greenfield: RFC 9110 §15 defines the whole 4xx/5xx
 * split, `Retry-After` is RFC 9110 §10.2.3, and the idempotency-key header is
 * an IETF draft with production deployments. This is a MIGRATION gap
 * (R449-5 / R454-4 / R475-3 discipline): the mechanism predates the agent
 * literature by decades and the hub simply did not adopt it.
 *
 * ---------------------------------------------------------------------------
 * WHAT THE FILES SAY (established from the files, then measured)
 * ---------------------------------------------------------------------------
 *   - `handleMemoryWrite` (rest_server.ts:716) wraps BOTH `JSON.parse(body)`
 *     and `await this.memory.write(...)` in ONE `try`, and its single catch
 *     answers `RestServer.sendJsonError(res, 400, errorMessage(e))`. A parse
 *     error (the caller's fault) and a storage error (the hub's fault) leave
 *     the same status and the same body shape.
 *   - `MemoryPool.write` (memory.ts:130) performs the durable write at
 *     `db.setMemory` (line 139) and THEN runs the graph mirror at
 *     `graphStore.syncMemoryNode` (line 148) — outside any try. A throw from
 *     the mirror propagates out of `write()` after the row is committed.
 *   - `retryAfter` appears in `ws_server.ts` (227, 600, 641-642) and in
 *     `rest_server.ts` **zero** times. No REST response can carry `Retry-After`.
 *   - `sendJsonError` (rest_server.ts:1423) writes `{error: msg}` — no code, no
 *     disposition, no correlation id.
 *
 * ---------------------------------------------------------------------------
 * THE FINDINGS (each measured against a REAL RestServer booted from this tree)
 * ---------------------------------------------------------------------------
 *   F1  The entire memory-write failure surface is ONE status: 400. A durable
 *       storage fault is reported to the client as a bad request.
 *   F2  A 400 that is FALSE ABOUT THE EFFECT: when the graph mirror throws, the
 *       durable row is already committed and readable via GET — and the POST
 *       still answers 400. A client that follows HTTP semantics (4xx ⇒ fix
 *       request, do not retry) is right by the spec and wrong about the world:
 *       the effect landed and its retry would duplicate.
 *   F3  The body echoes the raw internal error text (`errorMessage(e)`) — the
 *       only diagnostic a caller gets, and it is the hub's internals verbatim.
 *   F4  The status vocabulary of the write path admits no retryable class at
 *       all: measured over six real requests, the set of statuses a *server*
 *       fault can produce is {400}. `Retry-After` is structurally unreachable.
 *
 * ---------------------------------------------------------------------------
 * POLARITY / ARM ROLES
 * ---------------------------------------------------------------------------
 * This suite pins the OBSERVED (defective) behaviour, so a repair flips it RED.
 * Suite-level polarity is uniform (R512-14 / R461 arm G): one suite, one
 * polarity. Every arm title carries its role:
 *
 *   DEFECT-PIN     a repair SHOULD flip it RED
 *   CONTROL        a repair MUST NOT flip it (stable fact about the surface)
 *   DISCRIMINATOR  stays green under a partial repair, flips only on the real one
 *
 * ---------------------------------------------------------------------------
 * R74 SELECTION
 * ---------------------------------------------------------------------------
 * R565.17 is an explicitly queued, explicitly unmeasured subject from the
 * previous round — so this is a *completion*, not a new in-cluster plane. The
 * external leg above is run first anyway, and the subject (REST) is a different
 * file and a different axis from R565's (WS / effect disposition), which keeps
 * the orthogonality honest without pretending REST is virgin territory.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { ClawDB } from '../src/db.js';
import { RestServer } from '../src/rest_server.js';
import { WSServer } from '../src/ws_server.js';
import { GraphStore } from '../src/graph/store.js';
import { existsSync, rmSync, mkdirSync } from 'fs';

const TOKEN = 'r566-test-token';
const DATA_DIR = '/tmp/woclaw-r566-' + Date.now();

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

/** One real round-trip. No mocks: every arm below talks HTTP to a live socket. */
async function call(
  path: string,
  init: { method?: string; body?: string; auth?: boolean } = {},
): Promise<Resp> {
  const headers: Record<string, string> = {};
  if (init.auth !== false) headers.authorization = `Bearer ${TOKEN}`;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body !== undefined ? { body: init.body } : {}),
  });
  const body = await res.text();
  const h: Record<string, string> = {};
  res.headers.forEach((v, k) => { h[k.toLowerCase()] = v; });
  let json: any = undefined;
  try { json = JSON.parse(body); } catch { /* non-JSON body is itself a datum */ }
  return { status: res.status, body, json, headers: h };
}

/**
 * Replace one method on a LIVE collaborator for the duration of `run`.
 * R456-1 double guard: the replacement must be installed (identity check
 * before) and must be restored (identity check after) — a silent no-op
 * injection is what makes a mutation matrix lie.
 *
 * R566-1: the stub's ARITY must match the original's. `syncMemoryNode` is a
 * SYNCHRONOUS method called from an async function (`MemoryPool.write`) with
 * no `await` in front of it. An `async` stub there returns a REJECTED PROMISE
 * that nobody awaits: the write completes, the response is 200, and the
 * rejection floats off as an unhandled error. The first version of this helper
 * did exactly that and the fault silently never reached the request. A probe
 * that cannot fail for the reason it was written is a probe with no subject.
 */
async function withFault<T>(
  target: any,
  method: string,
  run: () => Promise<T>,
): Promise<T> {
  const orig = target[method];
  expect(typeof orig).toBe('function');
  const isAsync = orig.constructor?.name === 'AsyncFunction';
  let calls = 0;
  target[method] = isAsync
    ? async (..._a: unknown[]) => {
        calls++;
        throw new Error(`r566 injected ${method} failure`);
      }
    : (..._a: unknown[]) => {
        calls++;
        throw new Error(`r566 injected ${method} failure`);
      };
  expect(target[method]).not.toBe(orig);   // installed, not a silent no-op
  expect(target[method].constructor.name).toBe(orig.constructor.name);
  try {
    return await run();
  } finally {
    target[method] = orig;
    expect(target[method]).toBe(orig);     // restored, not left mutated
    expect(calls).toBeGreaterThan(0);      // the fault was actually reached
  }
}

beforeAll(async () => {
  if (existsSync(DATA_DIR)) rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
  db = new ClawDB(CFG);
  ws = new WSServer(CFG, db);
  graph = new GraphStore();
  ws.getMemoryPool().graphStore = graph;   // same wiring as index.ts:62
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

describe('R566: the REST fault-attribution plane — one status for the caller\'s fault and the hub\'s, and one 400 that is false about the effect', () => {

  // ══ 0. CONTROL — the surface is alive and DOES distinguish the easy cases ══
  it('0. CONTROL: a healthy write is 200 + durable, a missing key is 404, and an unauthenticated POST is 401', async () => {
    // If this arm ever fails, every arm below is measuring a broken socket
    // rather than a status-code policy (R475-1: a control that can go red is
    // worth more than a suite that cannot).
    const ok = await call('/memory', {
      method: 'POST',
      body: JSON.stringify({ key: 'r566:ctl', value: 'CTL_VALUE', tags: ['r566'] }),
    });
    expect(ok.status).toBe(200);

    const back = await call('/memory/r566:ctl');
    expect(back.status).toBe(200);
    expect(back.json.value).toBe('CTL_VALUE');

    const missing = await call('/memory/r566:absent');
    expect(missing.status).toBe(404);      // 404 is reachable and distinct

    const noAuth = await call('/memory', {
      method: 'POST', auth: false,
      body: JSON.stringify({ key: 'r566:noauth', value: 'x' }),
    });
    expect(noAuth.status).toBe(401);       // 401 is reachable and distinct
  });

  // ══ 1. DEFECT-PIN — a storage fault is reported as the caller's fault ═════
  it('1. DEFECT-PIN: a DURABLE STORAGE failure answers 400 (Bad Request), not 5xx', async () => {
    // `db.setMemory` is where the row is committed. Its failure is a server-
    // side fault by any reading: the request was well-formed and the client
    // has nothing to fix. Measured, not argued.
    const before = await call('/memory/r566:db-fault');
    expect(before.status).toBe(404);       // nothing there yet

    const resp = await withFault(db, 'setMemory', async () =>
      call('/memory', {
        method: 'POST',
        body: JSON.stringify({ key: 'r566:db-fault', value: 'DB_FAULT_VALUE' }),
      }),
    );

    // THE PIN: 400. The caller is told THEIR request was bad.
    expect(resp.status).toBe(400);
    expect(resp.status).toBeLessThan(500); // and specifically not a server class
  });

  // ══ 2. DEFECT-PIN — one status, two opposite fault domains ════════════════
  it('2. DEFECT-PIN: a malformed body and a storage fault are the SAME status and the SAME body shape', async () => {
    // The caller-fault case: unambiguously the caller's problem, unambiguously
    // non-retryable.
    const malformed = await call('/memory', { method: 'POST', body: '{not json' });
    expect(malformed.status).toBe(400);

    // The hub-fault case, same status and same shape.
    const faulty = await withFault(db, 'setMemory', async () =>
      call('/memory', { method: 'POST', body: JSON.stringify({ key: 'r566:shape', value: 'v' }) }),
    );

    expect(faulty.status).toBe(malformed.status);
    expect(Object.keys(faulty.json).sort()).toEqual(Object.keys(malformed.json).sort());
    // The only machine-readable field on either is the same key: `error`.
    expect(Object.keys(faulty.json)).toEqual(['error']);

    // So neither field can carry a fault attribution, a remedy or a disposition.
    expect(faulty.json.code).toBeUndefined();
    expect(faulty.json.disposition).toBeUndefined();
    expect(faulty.json.retryable).toBeUndefined();
  });

  // ══ 3. HEADLINE — a 400 returned AFTER the effect landed ═════════════════
  it('3. DEFECT-PIN (headline): the graph-mirror fault answers 400 while the row IS durable and readable', async () => {
    // `MemoryPool.write` commits at db.setMemory (memory.ts:139) and THEN runs
    // graphStore.syncMemoryNode (memory.ts:148) outside any try. A throw from
    // the mirror leaves `write()` rejecting with the row already committed.
    const key = 'r566:landed-400';

    const resp = await withFault(graph, 'syncMemoryNode', async () =>
      call('/memory', {
        method: 'POST',
        body: JSON.stringify({ key, value: 'LANDED_400_VALUE', tags: ['r566'] }),
      }),
    );

    // 4xx. Every HTTP client, every retry library and every operator runbook
    // reads this as "my request was wrong; retrying it unchanged is pointless".
    expect(resp.status).toBe(400);

    // ...and the effect is LANDED: the durable row exists and reads back.
    // 4xx is false about the effect. This is R565's `Landed` disposition with
    // no field anywhere able to say so.
    const readBack = await call(`/memory/${key}`);
    expect(readBack.status).toBe(200);
    expect(readBack.json.value).toBe('LANDED_400_VALUE');

    // And the row survived the barrier `handleMemoryWrite` reached before the
    // throw — the value a client would produce again by retrying.
    const row = await db.getMemory(key);
    expect(row).toBeDefined();
    expect(row!.value).toBe('LANDED_400_VALUE');
  });

  // ══ 4. DISCRIMINATOR — a retry produces the duplicate the 400 implied was impossible ══
  it('4. DISCRIMINATOR: retrying the 400 writes a SECOND version — the client is punished for obeying HTTP', async () => {
    // A client that obeys RFC 9110 would not retry a 400. A client that
    // ignores the status and retries "just in case" gets a duplicate. Neither
    // reading is wrong, and the hub cannot tell which client it has — which is
    // exactly why the status must not be a lie.
    const key = 'r566:retry-dup';
    await withFault(graph, 'syncMemoryNode', async () =>
      call('/memory', { method: 'POST', body: JSON.stringify({ key, value: 'RETRY_VALUE' }) }),
    );

    const versionsBefore = await call(`/memory/${key}/versions`);
    expect(versionsBefore.status).toBe(200);

    // Same request, no fault this time (the mirror is restored).
    const retry = await call('/memory', { method: 'POST', body: JSON.stringify({ key, value: 'RETRY_VALUE' }) });
    expect(retry.status).toBe(200);
    // The hub itself calls this a duplicate — its OWN signal that the first
    // attempt had already landed. The 400 said otherwise.
    expect(retry.json.duplicate).toBe(true);

    const versionsAfter = await call(`/memory/${key}/versions`);
    const nBefore = versionsBefore.json.versions?.length ?? versionsBefore.json.count ?? 0;
    const nAfter = versionsAfter.json.versions?.length ?? versionsAfter.json.count ?? 0;
    // An extra archived version exists that the 400 told the client could not.
    expect(nAfter).toBeGreaterThan(nBefore);
  });

  // ══ 5. DEFECT-PIN — the body is the hub's internals, verbatim ════════════
  it('5. DEFECT-PIN: the error body echoes the raw internal exception text', async () => {
    const resp = await withFault(db, 'setMemory', async () =>
      call('/memory', { method: 'POST', body: JSON.stringify({ key: 'r566:leak', value: 'v' }) }),
    );
    expect(resp.status).toBe(400);
    // The one diagnostic a REST caller gets is an untyped internal string.
    expect(resp.body).toContain('r566 injected setMemory failure');
    expect(resp.json.error).toContain('r566 injected setMemory failure');
  });

  // ══ 6. DERIVED CENSUS — what status can a SERVER fault produce at all? ════
  it('6. DEFECT-PIN (census): across the write surface a server fault can only ever produce 400', async () => {
    // Not a hand-written list: each row is a REAL request against the live
    // server, and the assertion is over the OBSERVED status set.
    const observed: Array<{ why: string; fault: 'none' | 'client' | 'server'; status: number }> = [];

    // no fault
    observed.push({ why: 'healthy POST', fault: 'none',
      status: (await call('/memory', { method: 'POST', body: JSON.stringify({ key: 'r566:census-ok', value: 'a' }) })).status });
    observed.push({ why: 'healthy GET', fault: 'none', status: (await call('/memory/r566:census-ok')).status });

    // caller fault
    observed.push({ why: 'malformed JSON', fault: 'client',
      status: (await call('/memory', { method: 'POST', body: '{{{' })).status });
    observed.push({ why: 'missing key field', fault: 'client',
      status: (await call('/memory', { method: 'POST', body: JSON.stringify({ value: 'v' }) })).status });

    // server fault — the two collaborators on the write path
    observed.push({ why: 'db.setMemory throws', fault: 'server',
      status: (await withFault(db, 'setMemory', async () =>
        call('/memory', { method: 'POST', body: JSON.stringify({ key: 'r566:census-db', value: 'v' }) }))).status });
    observed.push({ why: 'graph mirror throws', fault: 'server',
      status: (await withFault(graph, 'syncMemoryNode', async () =>
        call('/memory', { method: 'POST', body: JSON.stringify({ key: 'r566:census-graph', value: 'v' }) }))).status });

    const serverFaultStatuses = [...new Set(observed.filter(o => o.fault === 'server').map(o => o.status))];

    // THE PIN: exactly one status, and it is in the caller-fault class.
    expect(serverFaultStatuses).toEqual([400]);

    // The two fault domains are therefore indistinguishable from the status
    // alone — the property R565 measured on the WS frame, now on REST.
    const clientStatuses = [...new Set(observed.filter(o => o.fault === 'client').map(o => o.status))];
    expect(serverFaultStatuses).toEqual(clientStatuses);
  });

  // ══ 7. DEFECT-PIN — no remedy header is structurally reachable ═══════════
  it('7. DEFECT-PIN: no REST response can carry Retry-After — the remedy vocabulary is empty', async () => {
    // Headers on both the healthy and the failing path.
    const healthy = await call('/memory', { method: 'POST', body: JSON.stringify({ key: 'r566:hdr', value: 'v' }) });
    const failing = await withFault(db, 'setMemory', async () =>
      call('/memory', { method: 'POST', body: JSON.stringify({ key: 'r566:hdr2', value: 'v' }) }),
    );

    expect(healthy.headers['retry-after']).toBeUndefined();
    expect(failing.headers['retry-after']).toBeUndefined();

    // The only remedy-shaped header the surface owns is the dedup signal, and
    // it names an outcome, not a next action.
    const dedup = await call('/memory', { method: 'POST', body: JSON.stringify({ key: 'r566:hdr', value: 'v' }) });
    expect(dedup.status).toBe(200);
    expect(dedup.headers['x-woclaw-duplicate']).toBe('true');
    expect(dedup.headers['retry-after']).toBeUndefined();
  });

  // ══ 8. NEGATIVE CONTROL — with the mirror healthy, the same POST is a clean 200 ══
  it('8. NEGATIVE CONTROL: without the injected fault the same request is 200 and archives nothing extra', async () => {
    // Arm 3's 400 and arm 4's duplicate must be caused by the fault, not by
    // the harness (R475-1). If this arm failed, arms 3/4 would be measuring
    // the probe itself.
    const key = 'r566:negctl';
    const resp = await call('/memory', { method: 'POST', body: JSON.stringify({ key, value: 'NEG_VALUE' }) });
    expect(resp.status).toBe(200);
    expect(resp.json.duplicate).toBe(false);
    expect(resp.json.value).toBe('NEG_VALUE');

    const back = await call(`/memory/${key}`);
    expect(back.status).toBe(200);
    expect(back.json.value).toBe('NEG_VALUE');

    // And the graph mirror really did run, so arm 3 injected into a real
    // collaborator on this path rather than into a bystander.
    const nodes = await call('/graph/nodes?type=memory');
    expect(nodes.status).toBe(200);
    expect(JSON.stringify(nodes.json)).toContain(key);
  });
});
