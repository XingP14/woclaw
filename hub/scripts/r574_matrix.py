#!/usr/bin/env python3
"""R574 mutation matrix — control first, byte-level snapshot/restore (R475-2).

Rules encoded here (each earned by a prior round):
  R456-1  assert the needle WAS present and the file DID change.
  R469-3  the needle must be UNIQUE in the file.
  R475-2  restore from a BYTE SNAPSHOT of ONLY the files this driver owns,
          never `git checkout`.
  R482-10 parse the `Tests  N passed` summary line and assert N == a known
          constant (a compile failure prints `Tests  no tests`).
  R566-5  call the resolved runner binary, not `npx`; classify a timeout as
          HARNESS, never as a survivor.
"""
import subprocess, sys, pathlib, hashlib, re

HUB = pathlib.Path(__file__).resolve().parent.parent
TEST = "test/r574_session_protection_plane.test.ts"
OWNED = ["src/rest_server.ts", "src/db.ts", "src/session_store.ts"]
EXPECTED_TESTS = 12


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
    m = re.search(r"Tests\s+(?:(?:(\d+) failed) \| )?(\d+) passed", out)
    if not m:
        return ("NO-SUMMARY", 0, 0, []), out[-3000:]
    failed = int(m.group(1) or 0)
    passed = int(m.group(2))
    arms = sorted(set(re.findall(
        r"FAIL\s+test/r574_session_protection_plane\.test\.ts > .*? > ([A-Z][0-9]?)[.]", out)))
    if failed and not arms:
        return ("NO-ARMS", passed, failed, []), out[-3000:]
    if failed and re.search(r"(ReferenceError|TypeError|SyntaxError)", out):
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


MUTANTS = []


def M(label, patches, note=""):
    MUTANTS.append(dict(label=label, patches=patches, note=note))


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

# M1 REPAIR (A1): the eviction query skips flagged rows.
M("M1 repair A1: the session eviction query honours `flagged`",
  [("src/db.ts",
    "      FROM sessions WHERE importance < ?\n      ORDER BY (importance * 0.5) + ((1.0 - MIN((COALESCE(last_accessed_at, ended_at, created_at) - ?), ?) / ?) * 0.3)",
    "      FROM sessions WHERE importance < ? AND flagged = 0\n      ORDER BY (importance * 0.5) + ((1.0 - MIN((COALESCE(last_accessed_at, ended_at, created_at) - ?), ?) / ?) * 0.3)")])

# M2 REPAIR (B1/B2/B3): the read path stops writing at all.
M("M2 repair B1: handleSessionGet no longer increments the counter",
  [("src/rest_server.ts",
    "      await this.sessionStore.incrementAccessCount(id);\n",
    "")])

# M3 REPAIR (B3/B4): an atomic SQL bump instead of the read-modify-write.
M("M3 repair B3: incrementAccessCount becomes an atomic UPDATE",
  [("src/db.ts",
    "  async setSession(session: DBSession): Promise<void> {\n    this.db.prepare(`\n      INSERT OR REPLACE INTO sessions",
    "  async bumpSessionAccess(id: string): Promise<void> {\n"
    "    this.db.prepare(\n"
    "      'UPDATE sessions SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?'\n"
    "    ).run(Date.now(), id);\n"
    "  }\n\n"
    "  async setSession(session: DBSession): Promise<void> {\n    this.db.prepare(`\n      INSERT OR REPLACE INTO sessions"),
   ("src/db.ts",
    "  async getSession(id: string): Promise<DBSession | undefined> {\n    await this.ensureReady();",
    "  async bumpSessionAccess(id: string): Promise<void> {\n"
    "    await this.ensureReady();\n"
    "    const st = this.storage as unknown as { bumpSessionAccess(id: string): Promise<void> };\n"
    "    await st.bumpSessionAccess(id);\n"
    "  }\n\n"
    "  async getSession(id: string): Promise<DBSession | undefined> {\n    await this.ensureReady();"),
   ("src/session_store.ts",
    "    const existing = await this.db.getSession(id);\n"
    "    if (!existing) {\n"
    "      throw new Error(`Session not found: ${id}`);\n"
    "    }\n"
    "    await this.db.setSession({\n"
    "      ...existing,\n"
    "      accessCount: (existing.accessCount ?? 0) + 1,\n"
    "      lastAccessedAt: Date.now(),\n"
    "    });",
    "    const s = this.db as unknown as { bumpSessionAccess(id: string): Promise<void> };\n"
    "    if (await this.db.getSession(id)) await s.bumpSessionAccess(id);")])

# M4 REPAIR (D1): the create route stops dropping the protection fields.
M("M4 repair D1: POST /sessions accepts flagged / extracted / accessCount from the body",
  [("src/rest_server.ts",
    "          accessCount: 0,\n          tags: data.tags ?? [],\n          extracted: false,\n          flagged: false,",
    "          accessCount: data.accessCount ?? 0,\n          tags: data.tags ?? [],\n          extracted: data.extracted ?? false,\n          flagged: data.flagged ?? false,")])

# M5 negative control: a comment naming the vocabulary in SQL (must stay green)
M("M5 neg-control: a comment that names flagged / SELECT / WHERE",
  [("src/db.ts",
    "      FROM sessions WHERE importance < ?\n      ORDER BY (importance * 0.5) + ((1.0 - MIN((COALESCE(last_accessed_at, ended_at, created_at) - ?), ?) / ?) * 0.3)",
    "      -- SELECT flagged FROM sessions WHERE importance < ? (never implemented)\n"
    "      FROM sessions WHERE importance < ?\n      ORDER BY (importance * 0.5) + ((1.0 - MIN((COALESCE(last_accessed_at, ended_at, created_at) - ?), ?) / ?) * 0.3)")])

# M6 negative control: an inert local, no behaviour change
M("M6 neg-control: an unused local in the GET handler",
  [("src/rest_server.ts",
    "      const session = await this.sessionStore.getSession(id);\n",
    "      const unusedProtectionAlias = 1;\n      const session = await this.sessionStore.getSession(id);\n")])

results = []
for mut in MUTANTS:
    if sys.argv[1:] and not any(a == mut["label"].split(" ")[0] for a in sys.argv[1:] if a.startswith("M")):
        continue
    restore()
    print(f"\n=== {mut['label']}")
    for path, old, new in mut["patches"]:
        inject(path, old, new, mut["label"])
    verdict, out = run_suite()
    results.append((mut["label"].split(" ")[0], verdict, len(mut["patches"])))
    print(f"  {verdict[0]} passed={verdict[1]} failed={verdict[2]} arms={verdict[3]}")
    if verdict[0] in ("HARNESS", "NO-SUMMARY", "NO-ARMS"):
        print(out[-1500:])
    restore()

print("\n===== SUMMARY =====")
killed = sum(1 for _, v, _ in results if v[0] == "RED")
surv = sum(1 for _, v, _ in results if v[0] == "GREEN")
harness = sum(1 for _, v, _ in results if v[0] not in ("RED", "GREEN"))
for label, v, n in results:
    print(f"{label:4} {v[0]:8} passed={v[1]} failed={v[2]} arms={v[3]}")
print(f"KILLED={killed} SURVIVED={surv} HARNESS={harness}")
print("VERDICT", "PASS" if harness == 0 and killed >= 3 and surv >= 2 else "CHECK")
