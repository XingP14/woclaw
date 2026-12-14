#!/usr/bin/env python3
"""R567 mutation matrix — control first, byte-level snapshot/restore (R475-2).

Rules encoded here, each earned by a prior round:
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
REPO = HUB.parent
TEST = "test/r567_delegation_id_ownership.test.ts"
OWNED = ["src/ws_server.ts", "src/rest_server.ts"]
EXPECTED_TESTS = 7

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
            cwd=str(HUB), capture_output=True, text=True, timeout=300)
        out = p.stdout + p.stderr
    except subprocess.TimeoutExpired:
        return ("HARNESS", "suite timed out at 300s")
    m = re.search(r"Tests\s+(?:(\d+) failed \| )?(\d+) passed", out)
    if not m:
        return ("NO-SUMMARY", out)
    failed = int(m.group(1) or 0)
    passed = int(m.group(2))
    return (("RED" if failed else "GREEN", passed, failed), out)

def inject(path, old, new, label):
    p = HUB / path
    txt = p.read_text()
    n = txt.count(old)
    assert n == 1, f"{label}: needle count={n} in {path} (R469-3 wants exactly 1)\n---\n{old[:200]}"
    before = txt
    p.write_text(txt.replace(old, new))
    after = p.read_text()
    assert after != before, f"{label}: R456-1 the file did not change"
    if path in baseline:
        assert md5(p) != baseline[path], f"{label}: R456-1 md5 unchanged"

# ── control first (R404-M1 / R475-1) ──────────────────────────────────────
restore()
(verdict, out) = run_suite()
print(f"\nCONTROL (no mutation): {verdict}")
if verdict[0] != "GREEN" or verdict[1] != EXPECTED_TESTS:
    print(out[-3000:])
    sys.exit("control is not green at the expected count — matrix aborted")

MUTANTS = []

def M(label, path, old, new, expect, note=""):
    MUTANTS.append(dict(label=label, path=path, old=old, new=new, expect=expect, note=note))

# M1 REPAIR (WS side) — refuse a delegate_request whose id already exists
M("M1 repair: WS handleDelegateRequest refuses an existing id",
  "src/ws_server.ts",
  """    this.delegations.set(id, delegation);

    // Notify target agent""",
  """    if (this.delegations.has(id)) {
      const a = this.agents.get(fromAgent);
      if (a) this.sendError(a.ws, 'already_exists', `Delegation ${id} already exists`);
      return;
    }
    this.delegations.set(id, delegation);

    // Notify target agent""",
  "RED")

# M2 REPAIR (REST side) — POST /delegations answers 409 on a colliding id
M("M2 repair: REST POST /delegations answers 409 on an existing id",
  "src/rest_server.ts",
  """          const id = requestedId || uuidv4();""",
  """          const id = requestedId || uuidv4();
          if (requestedId && this.wsServer.getDelegation(requestedId)) {
            RestServer.sendJsonError(res, 409, `Delegation ${requestedId} already exists`);
            return;
          }""",
  "RED")

# M3 REPAIR (terminal only) — the create path refuses to rewrite a terminal record
M("M3 repair: create path refuses to reset a terminal record",
  "src/rest_server.ts",
  """          this.wsServer.createDelegation(delegation);""",
  """          const prior = this.wsServer.getDelegation(id);
          if (prior && !WSServer.isDelegationCancellable(prior.status)) {
            RestServer.sendJsonError(res, 409, `Delegation ${id} is ${prior.status}`);
            return;
          }
          this.wsServer.createDelegation(delegation);""",
  "RED")

# M4 REPAIR (ignore caller id) — the documented body wins: client-chosen ids ignored
M("M4 repair: REST ignores the caller-supplied id (mints one)",
  "src/rest_server.ts",
  """          const id = requestedId || uuidv4();""",
  """          const id = uuidv4();""",
  "RED")

# M5 REPAIR (doc) — the contract names the id field the server honours
M("M5 repair: docs name the id field",
  "../docs/S12-1-DELEGATION-PROTOCOL.md",
  """POST /delegations  body: { toAgent, task, topic? }""",
  """POST /delegations  body: { id?, toAgent, task, topic? }""",
  "RED")

# ── negative controls: must SURVIVE ────────────────────────────────────────
M("M6 neg-control: a comment",
  "src/ws_server.ts",
  """  private handleDelegateRequest(fromAgent: string, msg: import('./types.js').InboundMessage): void {""",
  """  // R567 negative control: this comment changes no behaviour.
  private handleDelegateRequest(fromAgent: string, msg: import('./types.js').InboundMessage): void {""",
  "SURVIVED")

M("M7 neg-control: an unused local",
  "src/ws_server.ts",
  """    const id = msg.id;
    const toAgent = msg.toAgent;""",
  """    const r567Unused = 42; void r567Unused;
    const id = msg.id;
    const toAgent = msg.toAgent;""",
  "SURVIVED")

print("\n── running mutants ──")
rows = []
for m in MUTANTS:
    restore()
    # OWNED only covers hub/src files; docs edits must be snapshotted too
    doc_path = HUB.parent / "docs" / "S12-1-DELEGATION-PROTOCOL.md"
    doc_before = doc_path.read_bytes() if m["path"].startswith("../docs") else None
    try:
        inject(m["path"], m["old"], m["new"], m["label"])
    except AssertionError as e:
        rows.append((m["label"], "NOT-INJECTED", str(e).splitlines()[0]))
        print(f"{m['label']:<56} NOT-INJECTED")
        if doc_before is not None: doc_path.write_bytes(doc_before)
        restore()
        continue
    try:
        verdict, out = run_suite()
        kind = verdict[0] if verdict != "NO-SUMMARY" else "HARNESS"
        got = m["expect"]
        ok = (kind == "RED" and got == "RED") or (kind == "GREEN" and got == "SURVIVED")
        if kind == "GREEN" and verdict[1] != EXPECTED_TESTS:
            kind = "HARNESS"
        rows.append((m["label"], kind, f"passed={verdict[1]} failed={verdict[2]}" if verdict != "NO-SUMMARY" else "-"))
        print(f"{m['label']:<56} {kind:<12} {'OK' if ok else 'UNEXPECTED'}"
              + ("" if verdict == "NO-SUMMARY" else f" (p={verdict[1]} f={verdict[2]})"))
    finally:
        if doc_before is not None: doc_path.write_bytes(doc_before)
        restore()

restore()
if "doc" in str(MUTANTS[4]['path']):
    pass
final = {f: md5(HUB / f) for f in OWNED}
print("\nfinal md5:", final)
assert final == baseline, "TREE NOT RESTORED"
assert snapshot and all((HUB / f).read_bytes() == b for f, b in snapshot.items()), "BYTES DIFFER"

killed = [r for r in rows if r[1] == "RED"]
survived = [r for r in rows if r[1] == "GREEN"]
harness = [r for r in rows if r[1] in ("HARNESS", "NOT-INJECTED")]
ok = (not harness) and len(killed) == 5 and len(survived) == 2
print(f"\nKILLED={len(killed)} SURVIVED={len(survived)} HARNESS/NOT-INJECTED={len(harness)}")
for r in rows:
    print(f"  {r[1]:<12} {r[0]}")
print("VERDICT", "PASS" if ok else "REVIEW")
