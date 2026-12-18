#!/usr/bin/env python3
"""R570 mutation matrix — control first, byte-level snapshot/restore (R475-2).

Rules encoded here (each earned by a prior round):
  R456-1  assert the needle WAS present and the file DID change.
  R469-3  the needle must be UNIQUE in the file.
  R475-2  restore from a BYTE SNAPSHOT of ONLY the files this driver owns,
          never `git checkout`.
  R482-10 parse the `Tests  N passed` summary line and assert N == a known
          constant (a compile failure prints `Tests  no tests`).
  R566-5  call the resolved runner binary, not `npx`; classify a timeout as
          HARNESS, never as a survivor.
  R517-4  a repair MUST NOT change the `?` count — a binding error is a HARNESS
          crash, not a kill.
"""
import subprocess, sys, pathlib, hashlib, re

HUB = pathlib.Path(__file__).resolve().parent.parent
TEST = "test/r570_eviction_direction_plane.test.ts"
OWNED = ["src/db.ts"]
EXPECTED_TESTS = 9

MEM_SQLITE = "((1.0 - MIN((COALESCE(m.last_accessed_at, m.updated_at) - ?), ?) / ?) * 0.3)"
SES_SQLITE = "((1.0 - MIN((COALESCE(last_accessed_at, ended_at, created_at) - ?), ?) / ?) * 0.3)"


def md5(p):
    return hashlib.md5(p.read_bytes()).hexdigest()

snapshot = {f: (HUB / f).read_bytes() for f in OWNED}
baseline = {f: md5(HUB / f) for f in OWNED}
print("baseline:", baseline)

def restore():
    for f, b in snapshot.items():
        (HUB / f).write_bytes(b)
    for f in OWNED:
        assert md5(HUB / f) == baseline[f], f"RESTORE CHANGED {f}"

def run_suite():
    try:
        p = subprocess.run(
            ["./node_modules/.bin/vitest", "run", TEST, "--reporter=basic", "--no-file-parallelism"],
            cwd=str(HUB), capture_output=True, text=True, timeout=420)
        out = p.stdout + p.stderr
    except subprocess.TimeoutExpired:
        return ("HARNESS", 0, 0, []), "suite timed out at 420s"
    m = re.search(r"Tests\s+(?:(?:\d+) failed \| )?(\d+) passed", out)
    if not m:
        return ("NO-SUMMARY", 0, 0, []), out[-3000:]
    fm = re.search(r"Tests\s+(\d+) failed", out)
    failed = int(fm.group(1)) if fm else 0
    passed = int(m.group(1))
    arms = sorted(set(re.findall(r"FAIL\s+test/r570_eviction_direction_plane\.test\.ts > .*? > ([A-Z][0-9]?)[.]", out)))
    if failed and not arms:
        return ("NO-ARMS", passed, failed, []), out[-3000:]
    if failed and re.search(r"(SqliteError|ReferenceError|TypeError|Incorrect number of bindings)", out):
        return ("HARNESS", passed, failed, arms), out[-3000:]
    return (("RED" if failed else "GREEN"), passed, failed, arms), out

def inject(path, old, new, label):
    p = HUB / path
    txt = p.read_text()
    n = txt.count(old)
    assert n == 1, f"{label}: needle count={n} in {path} (R469-3 wants exactly 1)\n---\n{old[:200]}"
    before = txt
    p.write_text(txt.replace(old, new))
    after = p.read_text()
    assert after != before, f"{label}: R456-1 the file did not change"
    assert md5(p) != baseline[path], f"{label}: R456-1 md5 unchanged"

# ── control first ─────────────────────────────────────────────────────────
restore()
if not [a for a in sys.argv[1:] if a.startswith("M")]:
    verdict, out = run_suite()
    print(f"\nCONTROL (no mutation): {verdict[0]} passed={verdict[1]} failed={verdict[2]} arms={verdict[3]}")
    if verdict[0] != "GREEN" or verdict[1] != EXPECTED_TESTS:
        print(out[-3000:])
        sys.exit("control is not green at the expected count — matrix aborted")
else:
    print(f"\n(full-run CONTROL already recorded: GREEN passed={EXPECTED_TESTS})")

MUTANTS = []
def M(label, path, old, new, note=""):
    MUTANTS.append(dict(label=label, path=path, old=old, new=new, note=note))

# M1 PARTIAL REPAIR (memory branch only): the session branch stays inverted.
M("M1 partial-repair: flip the recency subtraction in the SQLITE memory branch only",
  "src/db.ts", MEM_SQLITE,
  "((1.0 - MIN((? - COALESCE(m.last_accessed_at, m.updated_at)), ?) / ?) * 0.3)")

# M2 PARTIAL REPAIR (session branch only): the memory branch stays inverted.
M("M2 partial-repair: flip the recency subtraction in the SQLITE session branch only",
  "src/db.ts", SES_SQLITE,
  "((1.0 - MIN((? - COALESCE(last_accessed_at, ended_at, created_at)), ?) / ?) * 0.3)")

# M3 WRONG REPAIR: reverse the sort direction instead of the term. The age
# direction becomes "right" while the importance and access directions invert.
M("M3 wrong-repair: reverse the sort direction (ASC -> DESC) on the session branch",
  "src/db.ts",
  "ORDER BY (importance * 0.5) + " + SES_SQLITE + " + (LOG10(access_count + 1) / 2.0 * 0.2) ASC",
  "ORDER BY (importance * 0.5) + " + SES_SQLITE + " + (LOG10(access_count + 1) / 2.0 * 0.2) DESC")

# M4 negative control: an inert comment that names the vocabulary.
M("M4 neg-control: an inert comment naming the recency direction",
  "src/db.ts",
  "    const RECENCY_WINDOW = 90 * 24 * 60 * 60 * 1000;\n    const memories = this.db.prepare(`",
  "    // recency: newer rows should decay, never be preferred\n    const RECENCY_WINDOW = 90 * 24 * 60 * 60 * 1000;\n    const memories = this.db.prepare(`")

# M5 negative control: an algebraically identical rewrite of the same arithmetic
# (extra grouping only — same 3 placeholders, same values, same signal).
M("M5 neg-control: an algebraically identical rewrite (extra parens)",
  "src/db.ts", MEM_SQLITE,
  "(((1.0) - (MIN((COALESCE(m.last_accessed_at, m.updated_at) - ?), ?)) / (?)) * 0.3)")

results = []
for mut in MUTANTS:
    if sys.argv[1:] and not any(a == mut["label"].split(" ")[0] for a in sys.argv[1:] if a.startswith("M")):
        continue
    restore()
    print(f"\n=== {mut['label']}")
    inject(mut["path"], mut["old"], mut["new"], mut["label"])
    verdict, out = run_suite()
    results.append((mut["label"].split(" ")[0], verdict, mut["path"]))
    print(f"  {verdict[0]} passed={verdict[1]} failed={verdict[2]} arms={verdict[3]}")
    if verdict[0] in ("HARNESS", "NO-SUMMARY", "NO-ARMS"):
        print(out[-1200:])
    restore()

print("\n===== SUMMARY =====")
killed = sum(1 for _, v, _ in results if v[0] == "RED")
surv = sum(1 for _, v, _ in results if v[0] == "GREEN")
harness = sum(1 for _, v, _ in results if v[0] not in ("RED", "GREEN"))
for label, v, path in results:
    print(f"{label:4} {v[0]:8} passed={v[1]} failed={v[2]} arms={v[3]}  [{path}]")
print(f"KILLED={killed} SURVIVED={surv} HARNESS={harness}")
print("VERDICT", "PASS" if harness == 0 and killed >= 2 and surv >= 2 else "CHECK")
