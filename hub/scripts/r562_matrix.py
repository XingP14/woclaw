#!/usr/bin/env python3
"""R562 mutation matrix — the delegation durability plane.

Discipline carried from R456/R475/R482/R556/R558/R559:
  * control runs FIRST, and a red control aborts the matrix (a matrix that
    measures dirt measures nothing);
  * backup is taken BEFORE injection, and the preflight refuses a dirty tree
    (R557-16b: a backup taken after injection already contains the mutation);
  * restore is BYTE-level on an OWNED-file list, never `git checkout`
    (R469-8b: checkout can destroy concurrent uncommitted work);
  * every injection asserts the file actually CHANGED (R456-1a: `assert new
    != old` is the only check that catches a no-op needle);
  * the arm extractor is INDEPENDENT and never guided by an expectation
    (R557-14 / R556b-11: prediction is an artefact, measurement is a fact);
  * HARNESS vs SURVIVED is decided by the SUMMARY LINE, never by `passed == 0`
    (R558-11: a real kill yields `20 passed | 1 failed`);
  * arm letters are read ONLY from FAILURE lines (R558-9/R559-9: a passing
    arm's line has the identical shape);
  * a missing vitest binary is resolved from THIS tree (R559-7 / R514).
"""
import hashlib
import re
import shutil
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent.parent
# R559-7: the repo root is DERIVED from this file and then MARKER-ASSERTED, so
# a mis-derivation aborts loudly instead of silently mutating the wrong tree.
if not (REPO / "hub" / "src" / "ws_server.ts").exists():
    sys.exit(f"HARNESS: REPO mis-derived as {REPO} — marker file absent")
if not (REPO / ".git").exists():
    sys.exit(f"HARNESS: REPO {REPO} is not a git checkout")
TEST = "hub/test/r562_delegation_durability_plane.test.ts"

# Files this matrix is allowed to touch. Nothing else may be written.
OWNED = ["hub/src/ws_server.ts", "hub/src/db.ts"]

VITEST = REPO / "node_modules" / ".bin" / "vitest"
if not VITEST.exists():
    sys.exit("HARNESS: no vitest in this tree's node_modules (R514: never npx)")


def md5(p: Path) -> str:
    return hashlib.md5(p.read_bytes()).hexdigest()


def snapshot() -> dict:
    return {rel: (REPO / rel).read_bytes() for rel in OWNED}


def restore(snap: dict) -> None:
    for rel, data in snap.items():
        (REPO / rel).write_bytes(data)


def preflight() -> None:
    """Refuse to run against a dirty tree — R475-2 / R557-16."""
    r = subprocess.run(["git", "status", "--porcelain", "--"] + OWNED,
                       cwd=REPO, capture_output=True, text=True)
    if r.stdout.strip():
        sys.exit(f"PREFLIGHT ABORT: owned files dirty:\n{r.stdout}")


def run_suite() -> tuple[bool, set, str]:
    """Return (harness_ok, red_arm_letters, summary)."""
    r = subprocess.run([str(VITEST), "run", TEST, "--reporter=verbose"],
                       cwd=REPO, capture_output=True, text=True, timeout=600)
    out = r.stdout + r.stderr

    # R558-11: decide HARNESS by the presence of a Tests summary line.
    m = re.search(r"Tests\s+(?:(\d+)\s+failed\s*\|?\s*)?(?:(\d+)\s+passed)?", out)
    if not m or "Tests" not in out:
        return (False, set(), "NO-TESTS-LINE")

    # R558-9 / R559-9: arm letter ONLY from a FAILURE line.
    # R561-1: the apostrophe is OPTIONAL — a regex demanding it read every
    # unprimed arm as SURVIVED and looked exactly like "the probe died".
    red = set()
    for line in out.splitlines():
        if "×" not in line:
            continue
        am = re.search(r"×\s+\S+\s+>\s+.*>\s+([A-Z]'?)(?:\s|$)", line)
        if am:
            red.add(am.group(1))

    summ = re.search(r"Tests\s+.*", out)
    return (True, red, summ.group(0).strip() if summ else "")


def inject(rel: str, needle: str, replacement: str, expect_count: int = 1) -> None:
    """Replace `needle` in `rel`. R456-1a: the file MUST actually change."""
    p = REPO / rel
    before = p.read_text()
    n = before.count(needle)
    if n != expect_count:
        raise NotImplementedError(
            f"NOT-INJECTED: needle occurs {n}x, expected {expect_count} in {rel}")
    after = before.replace(needle, replacement)
    if after == before:
        raise NotImplementedError(f"NOT-INJECTED: replacement is a no-op in {rel}")
    p.write_text(after)
    # R456-1a: verify on disk, not in memory.
    if p.read_text() == before:
        raise NotImplementedError(f"NOT-INJECTED: write did not land in {rel}")


# --- mutants ---------------------------------------------------------------
# Each: (name, kind, [(rel, needle, replacement, expect_count)])
# kind: REAL-FIX  -> must be KILLED (a genuine repair)
#       DEAD-FIX  -> must SURVIVE (R561-4: the maintainer's most natural first
#                    fix, whose survival is the FINDING — it proves the defect
#                    is structural, not a missing call site)
#       NEG-CTRL  -> must SURVIVE (proves the suite measures the plane, and
#                    not the implementation's spelling)

MUTANTS = [
    # M1: the real repair — a durable delegations table. The needle occurs
    # TWICE because db.ts carries one DDL block per backend (SQLite :479 and
    # MySQL :1068). R469-8a: the first run REFUSED to inject because the
    # uniqueness guard saw 2 hits; it did not silently mutate one copy. The
    # correct repair adds the table to BOTH backends, so expect_count=2.
    ("M1", "REAL-FIX", [
        ("hub/src/db.ts",
         "      CREATE TABLE IF NOT EXISTS sessions (",
         "      CREATE TABLE IF NOT EXISTS delegations (\n"
         "        id TEXT PRIMARY KEY,\n"
         "        from_agent TEXT NOT NULL,\n"
         "        to_agent TEXT NOT NULL,\n"
         "        status TEXT NOT NULL DEFAULT 'requested',\n"
         "        created_at INTEGER NOT NULL\n"
         "      );\n"
         "      CREATE TABLE IF NOT EXISTS sessions (", 2),
    ]),
    # M2: the real repair — write the record durably at creation. Two
    # corrections, both measured:
    #   (a) the first draft called `this.db.saveDelegationRecord(...)`, which
    #       DOES NOT EXIST (R482-10: a call to a nonexistent method is a
    #       broken-source arm whose redness proves nothing);
    #   (b) the second draft anchored on `async saveMessage(msg: DBMessage)`,
    #       which occurs 3x — the SQLite backend, the MySQL backend and the
    #       ClawDB facade. The guard REFUSED rather than mutating one copy
    #       (R469-8a / R475-10). The anchor is now the SQLite implementation,
    #       identified by the statement that follows it.
    ("M2", "REAL-FIX", [
        ("hub/src/db.ts",
         "  async saveMessage(msg: DBMessage): Promise<void> {\n"
         "    this.db.prepare(`\n"
         "      INSERT OR REPLACE INTO messages (id, topic, from_agent, content, timestamp)\n"
         "      VALUES (?, ?, ?, ?, ?)\n"
         "    `).run(msg.id, msg.topic, msg.from, msg.content, msg.timestamp);",
         "  async saveDelegationRecord(d: { id: string; fromAgent: string;\n"
         "    toAgent: string; status: string; createdAt: number }): Promise<void> {\n"
         "    this.db.prepare(\n"
         "      `INSERT OR REPLACE INTO delegations (id, from_agent, to_agent, status, created_at)\n"
         "       VALUES (?, ?, ?, ?, ?)`\n"
         "    ).run(d.id, d.fromAgent, d.toAgent, d.status, d.createdAt);\n"
         "  }\n\n"
         "  async saveMessage(msg: DBMessage): Promise<void> {\n"
         "    this.db.prepare(`\n"
         "      INSERT OR REPLACE INTO messages (id, topic, from_agent, content, timestamp)\n"
         "      VALUES (?, ?, ?, ?, ?)\n"
         "    `).run(msg.id, msg.topic, msg.from, msg.content, msg.timestamp);", 1),
        ("hub/src/ws_server.ts",
         "    this.delegations.set(id, delegation);",
         "    this.delegations.set(id, delegation);\n"
         "    void this.db.saveDelegationRecord(delegation);", 1),
    ]),
    # M3: the DEAD repair — a rehydration method that nothing calls. This is
    # the maintainer's most natural first fix and it must SURVIVE: the boot
    # path never invokes it, so no observable behaviour changes. Its survival
    # is the finding (R561-4 / R556b-M6): the defect is not a missing call.
    ("M3", "DEAD-FIX", [
        ("hub/src/ws_server.ts",
         "  createDelegation(d: import('./types.js').Delegation): void {\n"
         "    this.delegations.set(d.id, d);\n"
         "  }",
         "  createDelegation(d: import('./types.js').Delegation): void {\n"
         "    this.delegations.set(d.id, d);\n"
         "  }\n"
         "  async rehydrateDelegations(): Promise<void> {\n"
         "    for (const row of await this.db.getDelegationRecords()) {\n"
         "      this.delegations.set(row.id, row);\n"
         "    }\n"
         "  }", 1),
    ]),
    # M4: negative control — an inert comment.
    ("M4", "NEG-CTRL", [
        ("hub/src/ws_server.ts",
         "  createDelegation(d: import('./types.js').Delegation): void {",
         "  // R562-M4 negative control: a comment changes no behaviour.\n"
         "  createDelegation(d: import('./types.js').Delegation): void {", 1),
    ]),
    # M5: negative control — a rename that follows its references. This arm is
    # what caught the suite pinning a parameter SPELLING in arm A (R561-2).
    ("M5", "NEG-CTRL", [
        ("hub/src/ws_server.ts",
         "  private sendDelegationUpdate(delegationId: string, toAgentId: string): void {",
         "  private sendDelegationUpdate(deliveryId: string, toAgentId: string): void {", 1),
        ("hub/src/ws_server.ts",
         "    const delegation = this.delegations.get(delegationId);",
         "    const delegation = this.delegations.get(deliveryId);", 1),
    ]),
]


def main() -> int:
    preflight()
    base = snapshot()
    baseline_md5 = {rel: md5(REPO / rel) for rel in OWNED}

    ok, red, summ = run_suite()
    if not ok:
        print(f"CONTROL HARNESS-FAIL: {summ}")
        return 1
    if red:
        print(f"CONTROL RED — matrix would measure dirt: arms={sorted(red)} {summ}")
        restore(base)
        return 1
    print(f"CONTROL: GREEN arms_red=[] summary='{summ}'")

    killed, survived, harness, notinj = [], [], [], []
    for name, kind, edits in MUTANTS:
        restore(base)
        try:
            for rel, needle, repl, cnt in edits:
                inject(rel, needle, repl, cnt)
        except NotImplementedError as e:
            notinj.append((name, str(e)))
            print(f"{name}  NOT-INJECTED  {e}")
            continue

        ok, red, summ = run_suite()
        if not ok:
            harness.append((name, summ))
            print(f"{name}  HARNESS  {summ}")
            continue

        verdict = "KILLED" if red else "SURVIVED"
        if verdict == "KILLED":
            killed.append(name)
        else:
            survived.append(name)
        print(f"{name}  {verdict:<9} {sorted(red) if red else ''}  [{kind}]  {summ}")

        restore(base)

    restore(base)
    for rel in OWNED:
        got = md5(REPO / rel)
        assert got == baseline_md5[rel], f"RESTORE-FAILED {rel}: {got} != {baseline_md5[rel]}"

    print()
    print(f"KILLED={len(killed)} SURVIVED={len(survived)} "
          f"HARNESS={len(harness)} NOT-INJECTED={len(notinj)}")
    print(f"killed={killed}")
    print(f"survived={survived}")
    if harness:
        print(f"harness={harness}")
    if notinj:
        print(f"not-injected={notinj}")

    # A negative control that is KILLED means the suite is pinned to spelling,
    # not to the property (R561-2). A DEAD-FIX that SURVIVES is the expected
    # finding (R561-4), not a failure.
    neg_killed = [n for n, k, _ in MUTANTS if k == "NEG-CTRL" and n in killed]
    dead_survived = [n for n, k, _ in MUTANTS if k == "DEAD-FIX" and n in survived]
    dead_killed = [n for n, k, _ in MUTANTS if k == "DEAD-FIX" and n in killed]
    real_survived = [n for n, k, _ in MUTANTS if k == "REAL-FIX" and n in survived]
    ok_verdict = (not neg_killed and not real_survived
                  and not dead_killed and not harness and not notinj)
    print("VERDICT", "PASS" if ok_verdict else "FAIL")
    if neg_killed:
        print(f"  negative controls wrongly KILLED: {neg_killed}")
    if real_survived:
        print(f"  real fixes SURVIVED: {real_survived}")
    if dead_killed:
        print(f"  dead fixes KILLED (unexpected): {dead_killed}")
    if dead_survived:
        print(f"  dead fixes SURVIVED as predicted (R561-4 finding): {dead_survived}")
    return 0 if ok_verdict else 1


if __name__ == "__main__":
    sys.exit(main())
