/**
 * R570 — the EVICTION-DIRECTION plane: the age term is subtracted backwards,
 * so the forgetting job deletes the NEWEST items first.
 *
 * ---------------------------------------------------------------------------
 * THE PLANE, AND WHY IT IS NOT R456 / R463 / R464 / R481 / R517 / R520
 * ---------------------------------------------------------------------------
 * R456 measured the MEMORY half's reachability (no writer for the floor).
 * R463 measured the SESSION half (feedback is written and never joined).
 * R464 measured what a `null` importance does (it becomes the most evictable
 * value). R481 measured the extraction scan's page cap. R517 measured whether
 * the query's reported score agrees with its own filter; R520 measured which
 * dialect binds `HAVING importance` to the alias.
 *
 * None of them asked what the ORDER BY's *sign* means. R517 went as far as
 * NORMALISING the ORDER BY away before comparing the two backends
 * (`r517_eviction_filter_consistency.test.ts`: `.replace(/ORDER BY[\s\S]*?(?=
 * LIMIT)/, 'ORDER BY <recency> ')`) — so the one term that decides WHICH row
 * leaves the store first is the one term no suite reads.
 *
 * THE QUERY (db.ts:955 sqlite memory, :961 sqlite sessions, :1580 / :1586
 * mysql — the same expression in all four):
 *
 *   ORDER BY  (importance * 0.5)
 *           + ((1.0 - MIN((COALESCE(last_accessed_at, ended_at, created_at) - ?), ?) / ?) * 0.3)
 *           + (LOG10(COALESCE(access_count, 0) + 1) / 2.0 * 0.2)  ASC
 *
 * with the bound parameter being `now` (ms) and `RECENCY_WINDOW` = 90 days.
 *
 * ---------------------------------------------------------------------------
 * THE FINDING (measured against a REAL ClawDB + REAL ForgettingScheduler)
 * ---------------------------------------------------------------------------
 * `COALESCE(...) - now` is NEGATIVE for every row that exists in the past
 * (a row 10 days old reads -864e6). `MIN(negative, 90d)` therefore returns the
 * negative number — the window never clamps anything — and
 * `1.0 - (negative / window)` becomes `1.0 + age/window`, i.e. the term GROWS
 * with age, without any upper bound.
 *
 * The sort is ASCENDING and the smallest score is evicted first, so:
 *
 *   F1  at equal importance and equal access, the NEWER session sorts first
 *       and is evicted first.
 *   F2  the order is exactly monotone INCREASING with age: 0, 30, 60, 89,
 *       120 days come back in that order.
 *   F3  the 90-day clamp is INERT — two sessions both older than the window
 *       (100d vs 400d) do NOT tie; the older one is still the "better"
 *       candidate (term 1+400/90 ≈ 5.44 vs 1+100/90 ≈ 2.11).
 *   F4  the consequence, end to end: a 60-session backlog aged 0..59 days with
 *       maxEvictionsPerRun=50 loses the 50 NEWEST sessions and keeps the 10
 *       OLDEST — the forgetting job is a LIFO buffer.
 *   F5  the MEMORY branch carries the same sign (measured through
 *       memory_feedback, which is the only lever that reaches its floor).
 *   F6  both SQL backends compute `(value - ?)`: 4 ORDER BY sites, 0 of them
 *       written `(? - value)`.
 *
 * CONTROLS (a repair must NOT flip these):
 *   G  importance still ranks ascending — the lower score leaves first.
 *   H  access_count still ranks ascending — the never-read row leaves first.
 *   I  the floor still gates: a session at/above the floor is not a candidate
 *      (and the same row IS returned at a higher threshold — non-vacuity).
 *
 * WHAT THE DOCS SAY
 *   CHANGELOG.md:112  "按 importance×0.5 + 时间衰减×0.3 + 访问频率×0.2 淘汰"
 *   docs/ROADMAP.md:319  "按 eviction_score（重要性×0.5 + 时间衰减×0.3 +
 *                        访问频率×0.2）升序淘汰"
 *   hub/src/scheduler.ts:7  "Weekly eviction: permanently remove lowest-ranked
 *                            memories/sessions"
 * A "time decay" term whose contribution INCREASES with age is the opposite
 * of the word. The intended shape is `1.0 - MIN(now - value, window)/window`
 * (recent = 1.0, stale = 0.0); the code has the two operands swapped.
 *
 * NOTE (measured, not judged): the inversion does NOT override importance —
 * a 0.1-importance session still sorts ahead of a 2.9 one (0.35 vs 2.9667)
 * because importance's 0.5 weight dominates the recency term inside the
 * window. The defect is a within-band reversal, and it is decisive whenever
 * the band's candidate count exceeds maxEvictionsPerRun.
 *
 * Zero production change. Roles are explicit: DEFECT-PIN (a repair flips it
 * RED) · CONTROL (a repair must not) · CENSUS.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClawDB } from '../src/db.js';
import { SessionStore } from '../src/session_store.js';
import { ForgettingScheduler } from '../src/scheduler.js';
import type { DBSession } from '../src/types.js';

const DAY = 24 * 60 * 60 * 1000;
const FLOOR = 3.0;

function mkSession(id: string, ageDays: number, importance: number, accessCount = 0): DBSession {
  const now = Date.now();
  const t = now - ageDays * DAY;
  return {
    id, agentId: 'agent-r570', framework: 'openclaw',
    startedAt: t, endedAt: t, transcript: '[]',
    importance, accessCount, lastAccessedAt: t,
    tags: [], extracted: false, flagged: false, createdAt: t,
  };
}

describe('R570 — the eviction-direction plane', () => {
  let dir: string;
  let db: ClawDB;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'r570-'));
    db = new ClawDB({ dataDir: dir });
    await new Promise(r => setTimeout(r, 60));
  });

  afterEach(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function order(limit = 50): Promise<string[]> {
    const cand = await db.getEvictionCandidates(FLOOR, FLOOR, limit);
    return cand.sessions.map(s => s.id);
  }

  // ══ F1 — the headline ═══════════════════════════════════════════════════
  it('F1. DEFECT-PIN: at equal importance and equal access, the NEWER session sorts first (is evicted first)', async () => {
    await db.setSession(mkSession('s-new', 0, 1.0));
    await db.setSession(mkSession('s-old', 60, 1.0));

    const ids = await order();
    expect(ids).toContain('s-new');
    expect(ids).toContain('s-old');
    // ascending score, smallest evicted first ⇒ the 0-day-old row is the victim
    expect(ids.indexOf('s-new')).toBeLessThan(ids.indexOf('s-old'));
  });

  // ══ F2 — the order is monotone in age ═══════════════════════════════════
  it('F2. DEFECT-PIN: the eviction order is exactly monotone INCREASING with age', async () => {
    const ages = [0, 30, 60, 89, 120];
    for (const a of ages) await db.setSession(mkSession(`age-${a}`, a, 1.0));

    const ids = await order();
    expect(ids).toEqual(ages.map(a => `age-${a}`));
  });

  // ══ F3 — the window clamp is inert ══════════════════════════════════════
  it('F3. DEFECT-PIN: past the 90-day window the term is not clamped (100d vs 400d do not tie)', async () => {
    // Insert the OLDER one first, so a live clamp (both terms = 0.0 → tie →
    // rowid order) would return ['old-400', 'old-100'] and fail this arm.
    await db.setSession(mkSession('old-400', 400, 1.0));
    await db.setSession(mkSession('old-100', 100, 1.0));

    const ids = await order();
    expect(ids).toEqual(['old-100', 'old-400']);
  });

  // ══ F4 — the consequence, end to end ════════════════════════════════════
  it('F4. DEFECT-PIN: a 60-row backlog of 50 keeps the 10 OLDEST and deletes the 50 NEWEST', async () => {
    for (let age = 0; age < 60; age++) await db.setSession(mkSession(`b-${age}`, age, 1.0));

    const sched = new ForgettingScheduler(db, new SessionStore(db), null);
    const result = await sched.triggerEviction();
    expect(result.sessions).toBe(50);

    const survivors: number[] = [];
    for (let age = 0; age < 60; age++) {
      if (await db.getSession(`b-${age}`)) survivors.push(age);
    }
    expect(survivors).toEqual([50, 51, 52, 53, 54, 55, 56, 57, 58, 59]);
  });

  // ══ F5 — the memory branch carries the same sign ════════════════════════
  it('F5. DEFECT-PIN: the MEMORY branch ranks a fresher memory as the better candidate too', async () => {
    const W = 100 * 24 * 60 * 60 * 1000; // 100 days: older than the 90-day window
    await db.setMemory('mem-fresh', 'v', 'a');
    await db.setMemory('mem-old', 'v', 'a');
    await db.setMemory('mem-worst', 'v', 'a');
    await db.addMemoryFeedback('mem-fresh', 'a', -5, 'x');
    await db.addMemoryFeedback('mem-old', 'a', -5, 'x');
    await db.addMemoryFeedback('mem-worst', 'a', -5, 'x');

    // age them by writing updated_at directly (setMemory always stamps now)
    const sqlite = (db as unknown as { storage: { db: { prepare: (sql: string) => { run: (...a: unknown[]) => unknown } } } }).storage.db;
    sqlite.prepare('UPDATE memory SET updated_at = ? WHERE key = ?').run(Date.now() - W, 'mem-old');
    sqlite.prepare('UPDATE memory SET updated_at = ? WHERE key = ?').run(Date.now() - 4 * W, 'mem-worst');

    const cand = await db.getEvictionCandidates(FLOOR, FLOOR, 50);
    const keys = cand.memories.map(m => m.key);
    expect(keys).toContain('mem-fresh');
    expect(keys).toContain('mem-old');
    expect(keys).toContain('mem-worst');
    expect(keys.indexOf('mem-fresh')).toBeLessThan(keys.indexOf('mem-old'));
    expect(keys.indexOf('mem-old')).toBeLessThan(keys.indexOf('mem-worst'));
  });

  // ══ F6 — the census: both backends, all four ORDER BY sites ═════════════
  it('F6. CENSUS (DEFECT-PIN): all four ORDER BY sites subtract now FROM the timestamp', async () => {
    const src = readFileSync(new URL('../src/db.ts', import.meta.url), 'utf8');
    const lines = src.split('\n');

    const orderLines = lines.filter(l => /ORDER BY \(importance \* 0\.5\)/.test(l));
    // 2 per backend (memory branch + session branch) × sqlite + mysql
    expect(orderLines.length, 'the walker must see every eviction ORDER BY').toBe(4);

    for (const line of orderLines) {
      // (a) the recency term subtracts FROM the stored timestamp — this is the sign
      expect(line).toMatch(/COALESCE\([^)]*\)\s*-\s*\?/);
      // (b) and no site is written the other way round
      expect(line).not.toMatch(/\?\s*-\s*COALESCE/);
    }

    // negative control for the walker: ORDER BY lines exist in the file and
    // the pattern can see a line that is NOT one of the eviction sites
    expect(lines.filter(l => /ORDER BY/.test(l)).length).toBeGreaterThan(orderLines.length);
  });

  // ══ G — CONTROL: importance direction is right ══════════════════════════
  it('G. CONTROL: at equal age, the LOWER importance sorts first', async () => {
    await db.setSession(mkSession('imp-low', 10, 1.0));
    await db.setSession(mkSession('imp-high', 10, 2.5));
    const ids = await order();
    expect(ids.indexOf('imp-low')).toBeLessThan(ids.indexOf('imp-high'));
  });

  // ══ H — CONTROL: access direction is right ══════════════════════════════
  it('H. CONTROL: at equal age and importance, the never-accessed session sorts first', async () => {
    await db.setSession(mkSession('acc-0', 10, 1.0, 0));
    await db.setSession(mkSession('acc-10', 10, 1.0, 10));
    const ids = await order();
    expect(ids.indexOf('acc-0')).toBeLessThan(ids.indexOf('acc-10'));
  });

  // ══ I — CONTROL: the floor still gates ══════════════════════════════════
  it('I. CONTROL: the floor still gates (at/above floor not a candidate; at a higher threshold it is)', async () => {
    await db.setSession(mkSession('at-floor', 10, FLOOR));
    await db.setSession(mkSession('above', 10, 8.0));

    const under = await db.getEvictionCandidates(FLOOR, FLOOR, 50);
    expect(under.sessions.map(s => s.id)).toEqual([]);

    // non-vacuity: the same rows ARE returned when the threshold admits them
    const over = await db.getEvictionCandidates(99, 99, 50);
    expect(over.sessions.map(s => s.id).sort()).toEqual(['above', 'at-floor']);
  });
});
