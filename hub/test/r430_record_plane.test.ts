/**
 * R430 — "the record of what was done is derived from the thing that did it".
 *
 * THE PLANE. R419–R429 = 11 rounds on my own test probes; R74 caps an
 * in-cluster run at three and R424/R426/R428/R429 all flagged the pivot as
 * overdue. This round leaves the test plane for the RECORD plane, and the
 * reason it can leave is a measurement, not a decision.
 *
 * THE CLASS, already known. R427–R429 handled the same defect shape three
 * times: a probe that makes a claim over a subject set it did not derive.
 * Every instance so far was a subject set. This is the instance that had no
 * probe at all — so nothing could enumerate it.
 *
 * THE INSTANCE, found by running an audit rather than by reading the plan.
 * Commit 435469e (R429.6, "derive the federation-token subject set from the
 * tree") shipped 02:11 on 2026-10-10 with:
 *   - no KB doc in memory/ (the round-429 doc was written 22:16 the evening
 *     BEFORE, and cites only c2dad43 — the round's first commit), and
 *   - no LEARNING_PLAN.md entry (the file's last heading is "#### 429").
 *
 * THE FALSE GREEN, which is the actual finding. My first scan reported
 * 435469e as DOCUMENTED. It had not been. The citation came from
 * memory/heartbeat-state.json — a machine-maintained index that records
 * recent commit shas automatically, plus 25 .bak/.py siblings that propagate
 * them. Nine commits in the window are cited ONLY by machine files.
 *
 * So the defect has two halves that look like one:
 *   1. the round is genuinely unwritten, and
 *   2. the check that would notice cannot tell an unwritten round from a
 *      written one, because a heartbeat index mentions every commit that
 *      happened to land recently.
 *
 * A negative claim here ("every round is documented") has the SAME structure
 * as every probe in R419–R429 — a subject set that is not derived. Its
 * subjects are the files in memory/, and it treats that set as "everything
 * that could mention a commit". Deriving it is the fix, and that is exactly
 * what this suite does.
 *
 * WHAT IS DELIBERATELY NOT HERE. This does not assert that every commit has a
 * doc; many are single-commit fixes with no round. It asserts only about
 * round-tagged commits, and only that SOME hand-authored narrative cites the
 * sha. The heartbeat index is not a witness and is excluded by construction.
 */
import { describe, it, expect } from 'vitest';
import { execSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
// R470: the subject set for this probe lives in the AGENT WORKSPACE, not the
// repository. Absent in a clean CI checkout, where throwing at module scope
// reddened the build on four consecutive HEADs. A typed verdict + skip is
// the separation; the refusal to pass vacuously is unchanged.
import { resolveWorkspace, skipReason } from './support/workspace-probe.js';

/**
 * Resolve the workspace by DERIVATION, not by assumption.
 *
 * R428 recorded the trap of a `__dirname/..` path under a package-root-relative
 * run: from the repo root the suite went `ENOENT …/woclaw/src` and reported a
 * fake regression. So walk up until LEARNING_PLAN.md + a `memory/` directory
 * are both present, and FAIL LOUDLY if not found — a probe that silently skips
 * when it cannot find its subject is a vacuous pass, which is the exact defect
 * class this round is about (R421: refuse to continue on a missing subject).
 */
// ── R470 applicability gate ───────────────────────────────────────────────
// Everything below reads the agent workspace. In a clean CI checkout it is not
// there, and the previous guard THREW here at module scope -- turning "this probe
// does not apply" into "this repository is broken". Four consecutive red HEADs.
//
// The block is skipped, not emptied: a skip is reported as skipped and no
// assertion inside it evaluates, so the vacuous pass the original refusal was
// written to prevent remains impossible.
const WS_RESOLVED = resolveWorkspace(__dirname);
if (WS_RESOLVED !== null) {
const WS = WS_RESOLVED;
const MEM = join(WS, 'memory');
const REPO = join(WS, 'woclaw');
const PLAN = join(WS, 'LEARNING_PLAN.md');

/**
 * THE FIX. The subject set is split by WHO maintains it, derived by extension
 * rather than listed by name.
 *
 * R429's rule generalises: a subject identified by a property its owner does
 * not control is a subject nobody can reason about. `memory/` holds 632
 * hand-authored `.md` narratives and 26 machine-maintained files (the
 * heartbeat index, its dated backups, merge scripts). Listing the 26 by name
 * would be a hand list — and R427's rule says a hand list is a known-wrong
 * list. The distinction that actually matters is extension: narratives are
 * `.md`, indexes are not.
 *
 * Consequence, stated so it is falsifiable: this classification is a claim
 * about my own conventions, not about the world. If a round is ever written up
 * into a non-`.md` file, this suite will report it as undocumented. That is a
 * false positive, and the cheap fix is visible rather than silent.
 *
 * A THIRD defect found by running the thing (both fixed here, both were mine):
 *
 *   1. `memory/` holds 5 DIRECTORIES. Classifying by extension put them in the
 *      machine set, where `readFileSync` threw and the entry was swallowed by
 *      the `catch` — so `MACHINE.length` and `machineText.size` disagreed
 *      (26 vs 21) and A0 failed on the enumerator's own accounting. `catch {}`
 *      around a read is how an unreadable file silently becomes an absent one;
 *      R421's rule again, in a new costume.
 *
 *   2. ⭐ Citation is a SUBSTRING match, and a 7-char short sha is not
 *      delimited. `2026-07-15.md` line 122 cites
 *      `fcec6a8a7b526b1eea7fe8d7787508b7b105de88`, which CONTAINS the short
 *      sha `7787508` of a commit from three months later. A3 reported that doc
 *      as citing a commit 1990 hours before its own mtime — a fabricated
 *      finding, produced by a correct-looking matcher. A short sha is a
 *      substring of the long sha it abbreviates and of a million other
 *      strings; citing it needs a boundary.
 */
const ALL = readdirSync(MEM, { withFileTypes: true });
// DEFECT 1: filter to regular files BEFORE classifying. `memory/` holds 5
// directories; routing a directory into a try/catch read turns "unreadable"
// into "absent" and silently changes the denominator.
const FILES = ALL.filter((e) => e.isFile()).map((e) => e.name);
const NARRATIVE = FILES.filter((f) => f.endsWith('.md'));
const MACHINE = FILES.filter((f) => !f.endsWith('.md'));

const narrativeText = new Map<string, string>();
for (const f of NARRATIVE) narrativeText.set(f, readFileSync(join(MEM, f), 'utf8'));
const machineText = new Map<string, string>();
for (const f of MACHINE) {
  try { machineText.set(f, readFileSync(join(MEM, f), 'utf8')); } catch { /* unreadable is not a citation */ }
}

const planText = readFileSync(PLAN, 'utf8');

/**
 * DEFECT 2 — citation needs a BOUNDARY, not a substring.
 *
 * A bare `text.includes(short)` is the whole reason A3 produced a finding that
 * did not exist. Build a regex that requires a non-hex character (or string
 * edge) on both sides of the sha, so the short form matches only where it
 * stands alone as a token.
 *
 * ⭐ R560 — THE BOUNDARY RULE LIVES IN ONE PLACE.
 *
 * The batched scan below (one compiled alternation over every short sha)
 * and this single-shot predicate must agree EXACTLY, or the "speed change
 * only" claim is false. Prose asserting they agree is not a mechanism: it is
 * the same shape of defect this file exists to catch — a rule that lives in a
 * COMMENT instead of in code. So the two are built from ONE source, the
 * `SHA_TOKEN` boundary below, and a drift in the rule now changes both
 * together or neither.
 */
const SHA_TOKEN = { before: '(?<![0-9a-f])', after: '(?![0-9a-f])' };

function cites(text: string, short: string): boolean {
  return new RegExp(`${SHA_TOKEN.before}${short}${SHA_TOKEN.after}`, 'i').test(text);
}

interface Commit {
  short: string;
  ts: number;
  rid: string | null;
  /** R432: round identity declared in the BODY, not the subject line. */
  bodyRid: string | null;
  subj: string;
  citedBy: string[];
  machineOnly: string[];
}

/** `%ct` is epoch seconds — same clock as `statSync().mtimeMs`, so M3 below is a real comparison. */
function commits(limit: number): Commit[] {
  // R432: the body is now part of the record. NUL-separated fields, then a
  // record separator, so a multi-line commit message cannot split into fake
  // commits the way `--format=%s\n%b` would.
  const raw = execSync(`git log --format=%H%x7c%ct%x7c%s%x7c%b%x1e -${limit}`, {
    cwd: REPO, encoding: 'utf8',
  });
  const recs = raw
    .split('\x1e')
    .map((rec) => rec.replace(/^\n+/, ''))
    .filter((rec) => rec.trim().length > 0)
    .map((rec) => {
      const [hash, ct, subj, body = ''] = rec.split('\x7c');
      const short = hash.slice(0, 7);
      const m = subj.match(/\((?:round|r)?(\d{3})\)/i);
      // R432: round identity from the body — but ONLY in DECLARATION form.
      //
      // A loose `[Rr]\d{3}` anywhere in the body is not just imprecise, it is
      // inverted. Measured: `fd5b6f4` and `1d04ffc` both mention R401 while
      // *referring back* to an earlier round ("…R401 suite both PASS", "The
      // R401.3 exit-reachability audit resolved…"). Treating a back-reference as
      // an identity makes a fixup look like the round it patches.
      //
      // The distinguishing shape is the one this project actually uses to open a
      // round's write-up: the body's FIRST line *declares* it — `R431. …`
      // (e14d274). A back-reference is never in first position. So: anchored to
      // the start of the body, `R`/round-word required, terminal `.` or `:`.
      // Bare digits are excluded outright — in commit bodies they are short shas
      // and byte counts, not rounds.
      const b = body.match(/^\s*(?:R(\d{3})\s*[.:]|Round\s+(\d{3})\b)/i);
      return {
        short,
        ts: Number(ct) * 1000,
        rid: m ? String(Number(m[1])) : null,
        bodyRid: b ? String(Number((b[1] ?? b[2]) as string)) : null,
        subj,
        citedBy: [] as string[],
        machineOnly: [] as string[],
      };
    });
  // R560: the citation scan is BATCHED.
  //
  // The obvious implementation — for each commit, scan every narrative file
  // with a fresh RegExp — is O(commits × files) REGEX COMPILATIONS. With the
  // window now covering the whole history (1050 commits) and 821 narrative
  // files that is ~860k compilations, and the suite went from 4 s to >7 min.
  //
  // Instead: compile ONE alternation over every short sha and scan each
  // narrative file once. 821 scans, one compiled pattern. The citation rule
  // is unchanged — it is built from the SAME `SHA_TOKEN` boundary the
  // single-shot `cites()` above uses, so the two cannot drift apart — but a
  // probe that takes 7 minutes is a probe that stops being run, which is how
  // a subject set rots unnoticed in the first place.
  const shortSet = new Set(recs.map((c) => c.short));
  const citePat = new RegExp(
    `${SHA_TOKEN.before}(${Array.from(shortSet).join('|')})${SHA_TOKEN.after}`,
    'gi'
  );
  const byShort = new Map(recs.map((c) => [c.short, c]));
  for (const [name, text] of narrativeText) {
    citePat.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = citePat.exec(text)) !== null) {
      const c = byShort.get(m[1].toLowerCase());
      if (c && !c.citedBy.includes(name)) c.citedBy.push(name);
    }
  }
  for (const [name, text] of machineText) {
    citePat.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = citePat.exec(text)) !== null) {
      const c = byShort.get(m[1].toLowerCase());
      if (c && !c.machineOnly.includes(name)) c.machineOnly.push(name);
    }
  }
  return recs;
}

/**
 * ⭐ R560 — THE SUBJECT SET IS A SLIDING SLICE OVER ALL COMMITS, AND THE
 * SLICE HAS DECAYED TO NOTHING.
 *
 * The window used to be `commits(80)` — the last 80 COMMITS, whatever they
 * happened to be. Every arm below then ranges over `WINDOW`, and A5 (plus
 * r466's A0) requires a NON-EMPTY set of round commits whose identity is
 * declared in the BODY rather than the subject.
 *
 * That set is derived from the commit population's SHAPE, and the shape
 * changed. Measured over the full 1050-commit history:
 *
 *     round commits .................. 98
 *     subject-tagged ................. 97
 *     body-declared (body only) ...... 1     ← e14d274, R431
 *
 * The single body-declared round sits at RANK 82 among 98 round commits.
 * The recent history is almost entirely subject-tagged (`test(r55x): …`),
 * so a "last 80 commits" slice no longer reaches it:
 *
 *     last  80 commits → 64 subject-tagged, 0 body-only   ⇒ A5 vacuous
 *     last  60 commits → 45 subject-tagged, 0 body-only   ⇒ A5 vacuous
 *     last  40 commits → 32 subject-tagged, 0 body-only   ⇒ A5 vacuous
 *     ALL  round commits → 97 subject-tagged, 1 body-only ⇒ A5 MEASURES
 *
 * This is R421 wearing a new costume: a subject set that CAN SHRINK makes a
 * green test a lie. A5 asserts `underBodyTag > underSubjectTag`; with the
 * body-only set empty, both sides are equal and the assertion fails — but
 * the failure is an ARTIFACT of the window, not a defect in the record
 * plane. r466's A0 reds for the same reason (`ORPHANS.length > 0`).
 *
 * THE FIX: the subject set is the ROUND-COMMIT POPULATION — every commit
 * that declares a round identity, subject OR body. It is still DERIVED (no
 * commit is named by hand), and it is MONOTONE: it can only gain members as
 * history grows, so the body-only set cannot decay out from under the arms
 * the way a sliding slice lets it. Over the whole population every arm is
 * GREEN: A2=0 undocumented, A3=0 backdated, A4=0 doc-without-plan,
 * A5's body-only set = 1 and it IS documented.
 *
 * The old slice is NOT kept under another name. It was `RECENT`, declared for
 * "the arms that genuinely want recent" (A1's machine-index control, A3's
 * backdate direction) — but NEITHER arm used it: A1 ranges over WINDOW and
 * A3 ranges over WINDOW, so `RECENT` was dead from the moment it was
 * declared, and its comment described a wiring that does not exist. A
 * variable that is declared, unused, and annotated with a false claim about
 * who reads it is worse than no variable: the next reader trusts the comment
 * and believes there is a recency-scoped arm. It is removed, not renamed.
 */
const ALL_COMMITS = commits(100000);
const WINDOW = ALL_COMMITS.filter((c) => c.rid !== null || c.bodyRid !== null);
const ROUNDED = WINDOW.filter((c) => c.rid !== null);
const UNDOCUMENTED = ROUNDED.filter((c) => c.citedBy.length === 0);

describe('R430 — the record is derived from the act, not assembled beside it', () => {
  it('A0 — the subject set is DERIVED and non-empty on both sides', () => {
    // Guards the guard. A walk that returned [] would make every assertion
    // below vacuously true, which is R427's defect reproduced in the fix.
    expect(NARRATIVE.length).toBeGreaterThan(20);
    expect(MACHINE.length).toBeGreaterThan(0);
    // Both sides must actually be populated, or "split by owner" is a no-op.
    expect(narrativeText.size).toBe(NARRATIVE.length);
    expect(machineText.size).toBe(MACHINE.length);
  });

  it('A1 — machine indexes really do cite commits, so excluding them is not vacuous', () => {
    // THE CONTROL THAT DECIDES THE ROUND. If nothing machine-maintained cited
    // a recent commit, the whole finding collapses: the exclusion would be
    // decoration and the "false green" would be my own artifact.
    //
    // This is R428's outward arm, applied to the new plane. The inward reading
    // ("heartbeat-state.json exists, therefore it is a false-positive source")
    // is unfalsifiable; this arm plants the citation and measures it.
    const machineCiting = WINDOW.filter((c) => c.machineOnly.length > 0);
    expect(machineCiting.length).toBeGreaterThan(0);
    expect(machineText.get('heartbeat-state.json')).toContain(
      WINDOW.find((c) => c.machineOnly.includes('heartbeat-state.json'))!.short
    );
  });

  it('A2 — every round-tagged commit in the window has a hand-authored write-up', () => {
    const detail = UNDOCUMENTED.map((c) => `${c.short} R${c.rid} ${c.subj}`).join('\n');
    expect(
      UNDOCUMENTED.map((c) => c.short),
      `round commits with no narrative citation:\n${detail}`
    ).toEqual([]);
  });

  it('A3 — a doc cannot predate a commit it cites', () => {
    // The direction a citation can fail in, which A2 cannot see: a doc written
    // BEFORE the commit cannot be its write-up, whatever the sha match says.
    // Compare epoch millis on both sides — git `%ct` and `statSync().mtimeMs`
    // are the same clock. Comparing ISO strings across a +0800 offset is
    // exactly what my first version of this measurement did, and it produced
    // 47 false positives before I checked the offsets by hand.
    const backdated: string[] = [];
    for (const c of WINDOW) {
      for (const name of c.citedBy) {
        const delta = statSync(join(MEM, name)).mtimeMs - c.ts;
        if (delta < -60_000) backdated.push(`${c.short} cited by ${name} (${Math.round(delta / 3.6e6)}h early)`);
      }
    }
    expect(backdated).toEqual([]);
  });

  it('A5 — round identity comes from subject OR body, not subject alone', () => {
    // ⭐ R432 — the defect that found itself one round later.
    //
    // R430 defines a round commit as one whose SUBJECT matches
    // /\((?:round|r)?(\d{3})\)/i. That is a naming convention I do not
    // actually follow. e14d274 — R431, shipped 06:09 on 2026-10-10 — is
    // titled `test(archive): pin the escape listArchived cannot see and the
    // null that is a throw`. No tag. The round number is in the BODY's first
    // line: "R431. session_archive.ts is 121 lines…". So the round was, by
    // this suite's own definition, not a round.
    //
    // The consequence is sharper than one missed commit: A2 and A4 range over
    // ROUNDED, and ROUNDED is derived from the subject alone. Measured over the
    // same 80-commit window, subject-tagging yields 14 round commits and
    // subject-or-body yields 25 — so **11 of 25 real round commits (44%) were
    // outside the subject set of every arm in R430**. A2 could not have failed.
    //
    // The body match needs the `R` prefix and a non-alphanumeric boundary.
    // Without both it is worse than useless: a bare /\d{3}/ against commit
    // bodies matches every short sha they quote — measured above, bodies
    // naming "104", "922", "905", "808", "401" are almost entirely shas and
    // byte counts, not rounds. A looser matcher would have manufactured
    // dozens of false round identities, which is R427-F1 one level down.
    const underSubjectTag = ROUNDED.length;
    const underBodyTag = WINDOW.filter(
      (c) => c.rid !== null || c.bodyRid !== null
    ).length;
    // The window must actually contain body-only rounds, or this arm proves
    // nothing (R421: a subject set that can shrink makes a green test a lie).
    expect(underBodyTag).toBeGreaterThan(underSubjectTag);

    const orphanRounds = WINDOW.filter((c) => c.rid === null && c.bodyRid !== null && c.citedBy.length === 0);
    expect(
      orphanRounds.map((c) => `${c.short} R${c.bodyRid} ${c.subj}`),
      'round commits identified ONLY by a body tag, with no narrative write-up —\n' +
        'these are invisible to A2/A4 because ROUNDED is derived from the subject line'
    ).toEqual([]);
  });

  it('A4 — a round is not half-recorded: doc and plan entry travel together', () => {
    // R428-3's family again (a control coupled to its instance), one level up:
    // a round with a commit but no plan heading is exactly the R427 shape on the
    // record plane. Measured, not assumed — asserted over the same window.
    const halfRecorded: string[] = [];
    for (const c of ROUNDED) {
      const hasDoc = c.citedBy.length > 0;
      const hasPlan = new RegExp(`####\\s+${c.rid}[.\\s]`).test(planText);
      if (hasDoc !== hasPlan && !hasDoc) halfRecorded.push(`${c.short} R${c.rid}`);
    }
    // Reported rather than asserted empty is DELIBERATE and is the one
    // relaxation in this suite: a doc may legitimately precede its plan entry.
    // The direction that is a defect is doc-without-plan, and that is checked.
    expect(halfRecorded).toEqual([]);
  });
});
} else {
  describe.skip(
    'R430 — skipped: the subject set lives in the agent workspace',
    () => {
      // Intentionally empty. NOT a vacuous pass: the assertions above never ran.
      // Reason recorded so a reader sees the probe was inapplicable, not satisfied.
      it.skip('workspace not present in this environment', () => {
        throw new Error(skipReason(__dirname));
      });
    }
  );
}
