#!/usr/bin/env python3
"""R566 mutation matrix — control first, byte-level snapshot/restore (R475-2).

Rules encoded here, each earned by a prior round:
  R456-1  assert the needle WAS present and the file DID change; a `replace`
          that matches nothing returns the file itself and every assertion
          downstream is then measuring the pre-image.
  R469-3  the needle must be UNIQUE in the file — two matches means the
          injection may have edited the wrong twin.
  R475-2  restore from a BYTE SNAPSHOT of only the files this driver owns,
          never `git checkout`, which would silently destroy another agent's
          in-flight edits under hub/src.
  R482-10 parse the `Tests  N passed` summary line and assert N == a known
          constant, because a compile failure prints `Tests  no tests`, which a
          naive substring check scores as SURVIVED.
"""
import subprocess, sys, pathlib, hashlib, json, re

REPO = pathlib.Path(__file__).resolve().parents[2]
HUB = REPO / "hub"
TEST = "test/r566_rest_fault_attribution.test.ts"
OWNED = ["src/rest_server.ts", "src/memory.ts"]
EXPECTED_TESTS = 9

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
            cwd=str(HUB), capture_output=True, text=True, timeout=180)
        out = p.stdout + p.stderr
    except subprocess.TimeoutExpired:
        return ("HARNESS", "suite timed out at 180s")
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

# M1 REPAIR — a server-side failure answers 500 (separate the two catch domains)
M("M1 repair: storage fault answers 500",
  "src/rest_server.ts",
  """      const { mem, duplicate, conflict, previousValue } = await this.memory.write(key, value ?? '', 'rest-api', tags ?? [], ttl ?? 0);""",
  """      const wr = await this.memory.write(key, value ?? '', 'rest-api', tags ?? [], ttl ?? 0).catch((e: unknown) => {
        RestServer.sendJsonError(res, 500, errorMessage(e));
        return null;
      });
      if (!wr) return;
      const { mem, duplicate, conflict, previousValue } = wr;""",
  "RED")

# M2 PARTIAL repair — split the PARSE domain only. The effect fault still
# reaches the same outer catch and still answers 400. Recorded expectation is
# SURVIVED, and that survival is the finding: a diff that visibly separates the
# two concerns changes nothing measurable about the pinned subject. Arms 1/2/3/6
# are therefore discriminating a COMPLETE repair from a partial one (R475-1:
# a shape detector and an effect detector are not the same gate).
M("M2 partial repair: parse-side split only (expect SURVIVED)",
  "src/rest_server.ts",
  """      const { key, value, tags, ttl } = JSON.parse(body);""",
  """      let parsed: any;
      try { parsed = JSON.parse(body); } catch (e: unknown) {
        RestServer.sendJsonError(res, 400, errorMessage(e));
        return;
      }
      const { key, value, tags, ttl } = parsed;""",
  "SURVIVED")

# M3 REPAIR — commit the graph mirror INSIDE the try (the effect must not land on failure)
M("M3 repair: graph mirror fault no longer lands the row",
  "src/memory.ts",
  """    if (this.graphStore) {
      const memNode = this.graphStore.syncMemoryNode(key, serialized, updatedBy, tags);""",
  """    if (this.graphStore) {
      let memNode;
      try { memNode = this.graphStore.syncMemoryNode(key, serialized, updatedBy, tags); }
      catch (e) { await this.db.deleteMemory(key); throw e; }""",
  "RED")

# M4 REPAIR — a named error code on the error body (attribution without status change)
M("M4 repair: error body carries a code",
  "src/rest_server.ts",
  """    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: msg }));""",
  """    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: msg, code: status >= 500 ? 'server_error' : 'bad_request' }));""",
  "RED")

# M5 repair — Retry-After on EVERY error, not only 5xx. This is the honest
# version of the remedy mutant: the first attempt gated the header on
# status >= 500, and since no status >= 500 is reachable on this surface the
# gate could never open. A mutant whose precondition is unreachable is not
# evidence that the suite is blind (R470 family) — it is evidence that the
# repair as written does nothing.
M("M5 repair: Retry-After on every error response",
  "src/rest_server.ts",
  """    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: msg }));""",
  """    res.writeHead(status, { 'Content-Type': 'application/json', 'Retry-After': '1' });
    res.end(JSON.stringify({ error: msg }));""",
  "RED")

# ── negative controls: must SURVIVE ────────────────────────────────────────
M("M6 neg-control: a comment",
  "src/rest_server.ts",
  """  private async handleMemoryWrite(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {""",
  """  // R566 negative control: this comment changes no behaviour.
  private async handleMemoryWrite(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {""",
  "SURVIVED")

M("M7 neg-control: an unused local",
  "src/rest_server.ts",
  """      const { key, value, tags, ttl } = JSON.parse(body);""",
  """      const r566Unused = 42; void r566Unused;
      const { key, value, tags, ttl } = JSON.parse(body);""",
  "SURVIVED")

# M8 — the opposite polarity: make the census agree by weakening the FAULT
M("M8 neg-control: syncMemoryNode made a no-op",
  "src/memory.ts",
  """      const memNode = this.graphStore.syncMemoryNode(key, serialized, updatedBy, tags);""",
  """      const memNode = this.graphStore.syncMemoryNode(key, serialized, updatedBy, tags);
      void memNode;""",
  "SURVIVED")

print("\n── running mutants ──")
rows = []
for m in MUTANTS:
    restore()
    try:
        inject(m["path"], m["old"], m["new"], m["label"])
    except AssertionError as e:
        rows.append((m["label"], "NOT-INJECTED", str(e).splitlines()[0]))
        print(f"{m['label']:<52} NOT-INJECTED")
        restore()
        continue
    try:
        verdict, out = run_suite()
        kind = verdict[0] if verdict != "NO-SUMMARY" else "HARNESS"
        got = m["expect"]
        ok = (kind == "RED" and got == "RED") or (kind == "GREEN" and got == "SURVIVED")
        # A green run must still have run all 9 tests, else it is not a survivor.
        if kind == "GREEN" and verdict[1] != EXPECTED_TESTS:
            kind = "HARNESS"
        rows.append((m["label"], kind, f"passed={verdict[1]} failed={verdict[2]}" if verdict != "NO-SUMMARY" else "-"))
        print(f"{m['label']:<52} {kind:<12} {'OK' if ok else 'UNEXPECTED'}"
              + ("" if verdict == "NO-SUMMARY" else f" (p={verdict[1]} f={verdict[2]})"))
    finally:
        restore()

restore()
final = {f: md5(HUB / f) for f in OWNED}
print("\nfinal md5:", final)
assert final == baseline, "TREE NOT RESTORED"
assert snapshot and all((HUB / f).read_bytes() == b for f, b in snapshot.items()), "BYTES DIFFER"

killed = [r for r in rows if r[1] == "RED"]
survived = [r for r in rows if r[1] == "GREEN"]
harness = [r for r in rows if r[1] in ("HARNESS", "NOT-INJECTED")]
# Expected shape: 4 repair mutants KILLED (M1/M3/M4/M5) and 4 non-repairs
# SURVIVED (M2 partial, M6/M7/M8 negative controls). Any deviation is a report,
# not a pass.
ok = (not harness) and len(killed) == 4 and len(survived) == 4
print(f"\nKILLED={len(killed)} SURVIVED={len(survived)} HARNESS/NOT-INJECTED={len(harness)}")
for r in rows:
    print(f"  {r[1]:<12} {r[0]}")
print("VERDICT", "PASS" if ok else "REVIEW")
