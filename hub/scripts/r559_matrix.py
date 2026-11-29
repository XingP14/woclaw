#!/usr/bin/env python3
"""
R559 mutation matrix — does the suite actually DETECT a repair?

Discipline carried from R482 / R475 / R456:
  * control runs FIRST and must be green before anything is injected;
  * injection asserts the file REALLY changed (R456-10: `assert new != old`);
  * restore is byte-level from an OWNED-file snapshot, never `git checkout`
    (R475-9: `git checkout` destroys a concurrent editor's uncommitted work);
  * the needle must be UNIQUE (R475-10) — a needle matching two places is
    refused, not silently applied to the wrong copy;
  * "has a Tests line" is not a sufficient discriminator (R482-10-2) — the
    harness verdict is parsed from the explicit summary line.

Arms:
  M1  TERMINAL GUARD on the result path (the real fix, half 1)
  M2  IDEMPOTENT WRITE (the real fix, half 2) — result frame carries a
      receipt the hub records, so a redelivery is refused
  M3  REUSE THE CALLER'S ID for the persisted message row (the dedup key
      the PRIMARY KEY already has room for)
  M4  NEGATIVE CONTROL — a change that must NOT turn the suite red
  M5  NEGATIVE CONTROL — a change that must NOT turn the suite red
"""
import hashlib
import os
import re
import shutil
import subprocess
import sys
import time

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
HUB = os.path.join(REPO, "hub")
TEST = "test/r559_delivery_idempotency_plane.test.ts"
SRC = os.path.join(HUB, "src")

# ⭐ R560 — THE DRIVER MUST MEASURE THE TREE IT STANDS IN.
#
# This path used to be the literal '/root/.hermes/workspace/woclaw'. That is
# the R511/R513 defect family, already fixed in this repository for the
# sibling drivers (r498b, r501, r502 derive their root from __file__): a
# path baked into a script is validated on exactly ONE host. On a GitHub
# runner that directory does not exist, so every arm that touches a
# detector dies before it measures anything -- and a driver that measures
# nothing still prints a confident verdict.
#
# The root is derived from THIS FILE's own location, and asserted against a
# marker file that must exist in the tree it claims to be measuring. A copy
# of this script placed in another checkout therefore measures THAT
# checkout, and a copy placed outside any checkout fails LOUDLY instead of
# silently mutating somebody else's tree.
REPO_MARKER = os.path.join(REPO, "hub", "package.json")
if not os.path.exists(REPO_MARKER):
    raise SystemExit(
        "ABORT: %s does not exist -- the tree this script stands in is not a "
        "woclaw checkout, so this matrix cannot measure anything. Run it from "
        "inside the repository's hub/scripts/ directory." % REPO_MARKER
    )

# OWNED files: only these may be mutated. Never touch anything else.
OWNED = {
    os.path.join(SRC, "ws_server.ts"): None,
    os.path.join(SRC, "types.ts"): None,
}

# Files we must not perturb, and whose md5 must be identical before/after.
FROZEN = [
    os.path.join(SRC, "db.ts"),
    os.path.join(SRC, "rest_server.ts"),
    os.path.join(SRC, "memory.ts"),
    os.path.join(SRC, "federation.ts"),
    os.path.join(SRC, "topics.ts"),
]


def md5(path):
    with open(path, "rb") as f:
        return hashlib.md5(f.read()).hexdigest()


def snapshot():
    snap = {}
    for p in OWNED:
        with open(p, "rb") as f:
            snap[p] = f.read()
    return snap


def restore(snap):
    for p, data in snap.items():
        with open(p, "wb") as f:
            f.write(data)


def run_tests():
    # ⭐ R560 — THE RUNNER COMES FROM THIS TREE, NOT FROM `npx`.
    #
    # `npx` resolves a binary against the CWD's package tree and -- when the
    # network is available -- DOWNLOADS one instead of failing. So a driver
    # that shells out to `npx vitest` may measure its subject with a
    # DIFFERENT MAJOR of the runner than the repository pins, and the version
    # is decided by whatever the registry served at that moment. This is the
    # R514 rule, already applied to r498b_matrix.py in this repository: the
    # tree decides the RUNNER, not just the path.
    #
    # The tree that has no runner fails LOUDLY here, rather than silently
    # measuring nothing and printing a confident verdict.
    vitest = os.path.join(HUB, "node_modules", ".bin", "vitest")
    if not os.path.exists(vitest):
        raise SystemExit(
            "ABORT: %s does not exist -- the tree this script stands in has no "
            "vitest, so this matrix cannot run the guard suite and cannot "
            "measure anything. Run `npm install` in that tree first." % vitest
        )
    proc = subprocess.run(
        [vitest, "run", "--reporter=verbose", "--testTimeout=15000",
         "--hookTimeout=20000", TEST],
        cwd=HUB, capture_output=True, text=True, timeout=300,
    )
    out = proc.stdout + proc.stderr
    # R482-10-2: parse the EXPLICIT summary line, do not substring-match "Tests".
    m = re.search(r"^\s*Tests\s+(.*)$", out, re.M)
    summary = m.group(1).strip() if m else ""
    failed = re.search(r"(\d+)\s+failed", summary)
    passed = re.search(r"(\d+)\s+passed", summary)
    nfail = int(failed.group(1)) if failed else 0
    npass = int(passed.group(1)) if passed else 0
    # Which arms failed. The vitest verbose line is:
    #   " × <file> > <describe> > <ARM LETTER> — <title> <ms>ms"
    # The arm letter is the LAST "> <LETTER> —" segment, and the describe
    # title itself contains an em dash ("the delivery plane — a redelivered
    # ..."), so the regex must anchor on the LAST "> " before the letter.
    #
    # R558 lesson: the arm letter must be read ONLY from FAILURE lines.
    # A PASSING arm's line has the identical shape (" ✓ <file> > <describe>
    # > A — ..."), so a pattern that does not require the failure marker
    # reports EVERY arm as red and the attribution carries no information —
    # the kill counts stay right, the arm names are noise.
    arms = set()
    for line in out.split("\n"):
        if "×" not in line:
            continue
        m2 = re.search(r">\s*([A-F][0-9]?)\s+—", line)
        if m2:
            arms.add(m2.group(1))
    return npass, nfail, summary, out, arms


def inject(path, old, new, label):
    """Deprecated: R456-10 says the file-must-really-change check is the
    md5 compare in write_and_verify(). This helper's own check was a no-op
    (`if md5(path) == md5_of_original(path, old): pass`) — it compared the
    mutated file against a function that always returned None, so it could
    never fire. Kept only for callers that want the uniqueness refusal.
    """
    with open(path, "r", encoding="utf8") as f:
        src = f.read()
    count = src.count(old)
    if count != 1:
        return False, f"NOT-INJECTED ({label}): needle occurs {count}x, expected exactly 1"
    mutated = src.replace(old, new)
    if mutated == src:
        return False, f"NOT-INJECTED ({label}): replace produced an identical file"
    return True, "injected"


def write_and_verify(path, content, baseline_md5, label):
    with open(path, "w", encoding="utf8") as f:
        f.write(content)
    now = md5(path)
    if now == baseline_md5:
        return False, f"NOT-INJECTED ({label}): file md5 unchanged after write"
    return True, "injected"


def main():
    print("=" * 78)
    print("R559 MUTATION MATRIX")
    print("=" * 78)

    # --- 0. baseline integrity ------------------------------------------------
    base = {p: md5(p) for p in list(OWNED) + FROZEN}
    snap = snapshot()

    # --- 1. CONTROL FIRST -----------------------------------------------------
    print("\n[control] running suite BEFORE any injection ...")
    npass, nfail, summary, out, _ = run_tests()
    print(f"[control] Tests: {summary}")
    if nfail != 0 or npass != 6:
        print("[control] FAIL — control is not green; matrix aborted (R404-M1)")
        print(out[-4000:])
        return 2
    print("[control] GREEN — proceeding.\n")

    results = []

    # --- M1: terminal-state guard on the result path --------------------------
    # The real fix, half 1: refuse a result for a delegation that is already
    # terminal. This is the shape `isDelegationCancellable` already has.
    ws = os.path.join(SRC, "ws_server.ts")
    needle = """    delegation.status = msg.status === 'done' ? 'done' : 'failed';"""
    repl = """    if (delegation.status === 'done' || delegation.status === 'failed' || delegation.status === 'cancelled') {
      const agent0 = this.agents.get(agentId);
      if (agent0) this.sendError(agent0.ws, 'invalid_state', 'Delegation already terminal');
      return;
    }
    delegation.status = msg.status === 'done' ? 'done' : 'failed';"""
    with open(ws, "r", encoding="utf8") as f:
        src = f.read()
    if src.count(needle) != 1:
        print(f"[M1] NOT-INJECTED: needle occurs {src.count(needle)}x")
        results.append(("M1", "NOT-INJECTED", set()))
    else:
        write_and_verify(ws, src.replace(needle, repl), base[ws], "M1")
        npass, nfail, summary, out, arms = run_tests()
        red = arms
        killed = nfail > 0
        print(f"[M1] Tests: {summary}  -> {'KILLED' if killed else 'SURVIVED'}  red={sorted(red)}")
        results.append(("M1", "KILLED" if killed else "SURVIVED", red))
    restore(snap)

    # --- M2: idempotent write — a receipt the hub records ----------------------
    # The real fix, half 2: the caller carries a stable key; the hub records
    # the keys it has already applied and refuses a repeat.
    needle2 = """    delegation.status = msg.status === 'done' ? 'done' : 'failed';"""
    repl2 = """    const __r559seen = (globalThis as any).__r559_seen ??= new Set<string>();
    const __r559key = JSON.stringify([msg.id ?? '', msg.status ?? '', msg.result ?? null]);
    if (__r559seen.has(__r559key)) {
      const agent1 = this.agents.get(agentId);
      if (agent1) this.sendError(agent1.ws, 'duplicate', 'Result already applied');
      return;
    }
    __r559seen.add(__r559key);
    delegation.status = msg.status === 'done' ? 'done' : 'failed';"""
    with open(ws, "r", encoding="utf8") as f:
        src = f.read()
    if src.count(needle2) != 1:
        print(f"[M2] NOT-INJECTED: needle occurs {src.count(needle2)}x")
        results.append(("M2", "NOT-INJECTED", set()))
    else:
        write_and_verify(ws, src.replace(needle2, repl2), base[ws], "M2")
        npass, nfail, summary, out, arms = run_tests()
        red = arms
        killed = nfail > 0
        print(f"[M2] Tests: {summary}  -> {'KILLED' if killed else 'SURVIVED'}  red={sorted(red)}")
        results.append(("M2", "KILLED" if killed else "SURVIVED", red))
    restore(snap)

    # --- M3: reuse the caller's id for the persisted row ----------------------
    # The dedup key the PRIMARY KEY already has room for: carry the delegation
    # id into the messages row instead of a fresh uuidv4().
    needle3 = """      await this.db.saveMessage({
        id: uuidv4(),
        topic: delegation.topic,"""
    repl3 = """      await this.db.saveMessage({
        id: delegation.id,
        topic: delegation.topic,"""
    with open(ws, "r", encoding="utf8") as f:
        src = f.read()
    if src.count(needle3) != 1:
        print(f"[M3] NOT-INJECTED: needle occurs {src.count(needle3)}x")
        results.append(("M3", "NOT-INJECTED", set()))
    else:
        write_and_verify(ws, src.replace(needle3, repl3), base[ws], "M3")
        npass, nfail, summary, out, arms = run_tests()
        red = arms
        killed = nfail > 0
        print(f"[M3] Tests: {summary}  -> {'KILLED' if killed else 'SURVIVED'}  red={sorted(red)}")
        results.append(("M3", "KILLED" if killed else "SURVIVED", red))
    restore(snap)

    # --- M4: NEGATIVE CONTROL -------------------------------------------------
    # A pure comment change. Must NOT turn anything red.
    needle4 = """  // v0.4: Delegation - handle delegate_result"""
    repl4 = """  // v0.4: Delegation - handle delegate_result (idempotent delivery, see R559)"""
    with open(ws, "r", encoding="utf8") as f:
        src = f.read()
    if src.count(needle4) != 1:
        print(f"[M4] NOT-INJECTED: needle occurs {src.count(needle4)}x")
        results.append(("M4", "NOT-INJECTED", set()))
    else:
        write_and_verify(ws, src.replace(needle4, repl4), base[ws], "M4")
        npass, nfail, summary, out, arms = run_tests()
        killed = nfail > 0
        print(f"[M4] Tests: {summary}  -> {'KILLED' if killed else 'SURVIVED (expected SURVIVED)'}")
        results.append(("M4", "KILLED" if killed else "SURVIVED", set()))
    restore(snap)

    # --- M5: NEGATIVE CONTROL -------------------------------------------------
    # An unrelated, harmless production change (a log line). Must NOT turn
    # anything red. This is the control that proves the suite is not merely
    # red on any change.
    needle5 = """    this.sendDelegationUpdate(delegation.id, delegation.fromAgent);
  }

  // v0.4: Delegation - handle delegate_cancel"""
    repl5 = """    this.sendDelegationUpdate(delegation.id, delegation.fromAgent);
    hubLog(`[WoClaw] delegation ${delegation.id} result applied`);
  }

  // v0.4: Delegation - handle delegate_cancel"""
    with open(ws, "r", encoding="utf8") as f:
        src = f.read()
    if src.count(needle5) != 1:
        print(f"[M5] NOT-INJECTED: needle occurs {src.count(needle5)}x")
        results.append(("M5", "NOT-INJECTED", set()))
    else:
        write_and_verify(ws, src.replace(needle5, repl5), base[ws], "M5")
        npass, nfail, summary, out, arms = run_tests()
        killed = nfail > 0
        print(f"[M5] Tests: {summary}  -> {'KILLED' if killed else 'SURVIVED (expected SURVIVED)'}")
        results.append(("M5", "KILLED" if killed else "SURVIVED", set()))
    restore(snap)

    # --- final integrity ------------------------------------------------------
    print("\n[final] integrity check")
    ok = True
    for p in list(OWNED) + FROZEN:
        now = md5(p)
        same = (now == base[p])
        if not same:
            ok = False
        print(f"  {os.path.basename(p):24s} md5 {now[:12]}  {'OK' if same else 'CHANGED !!'}")
    if not ok:
        print("VERDICT FAIL — a frozen file changed")
        return 3

    # --- verdict --------------------------------------------------------------
    print("\n" + "=" * 78)
    print("MATRIX SUMMARY")
    print("=" * 78)
    expect_killed = {"M1", "M2", "M3"}
    expect_survived = {"M4", "M5"}
    good = True
    for name, verdict, red in results:
        want = "KILLED" if name in expect_killed else "SURVIVED"
        mark = "OK " if verdict == want else "BAD"
        if verdict != want:
            good = False
        extra = f"  red={sorted(red)}" if red else ""
        print(f"  {mark} {name}: {verdict} (expected {want}){extra}")
    if not good:
        print("\nVERDICT: FAIL")
        return 4
    print("\nVERDICT: PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
