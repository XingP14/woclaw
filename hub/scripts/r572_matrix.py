#!/usr/bin/env python3
"""R572 mutation matrix — control first, byte-level snapshot/restore (R475-2).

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
TEST = "test/r572_router_edge_plane.test.ts"
OWNED = ["src/rest_server.ts"]
EXPECTED_TESTS = 13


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
        r"FAIL\s+test/r572_router_edge_plane\.test\.ts > .*? > ([A-Z][0-9]?[ab]?)[.]", out)))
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


def M(label, path, old, new, note=""):
    MUTANTS.append(dict(label=label, path=path, old=old, new=new, note=note))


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

CATCH_ALL = """      } else {
        RestServer.sendJsonError(res, 405, 'Method not allowed');
      }
    } catch (e: unknown) {
      hubError('REST error:', errorMessage(e));"""

# M1 REPAIR (F1): the catch-all answers 404 for a path that matched nothing.
M("M1 repair F1: the catch-all answers 404 Not found instead of 405",
  "src/rest_server.ts", CATCH_ALL,
  """      } else {
        RestServer.sendJsonError(res, 404, 'Not found');
      }
    } catch (e: unknown) {
      hubError('REST error:', errorMessage(e));""")

# M2 REPAIR (F2): sendJsonError emits an Allow header on 405.
M("M2 repair F2: sendJsonError adds an Allow header on 405",
  "src/rest_server.ts",
  """    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: msg }));""",
  """    const hdrs: Record<string, string> = { 'Content-Type': 'application/json' };
    if (status === 405) hdrs['Allow'] = 'GET, POST, PUT, DELETE, OPTIONS';
    res.writeHead(status, hdrs);
    res.end(JSON.stringify({ error: msg }));""")

# M3 REPAIR (F3): HEAD is routed as GET.
M("M3 repair F3: HEAD is normalised to GET before routing",
  "src/rest_server.ts",
  "    const method = req.method || 'GET';",
  "    const method = req.method === 'HEAD' ? 'GET' : (req.method || 'GET');")

# M4 REPAIR (F4): the preflight advertises PUT.
M("M4 repair F4: the CORS preflight advertises PUT",
  "src/rest_server.ts",
  "    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');",
  "    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');")

# M5 REPAIR (F5a): /health is gated to GET.
M("M5 repair F5a: /health is gated to GET",
  "src/rest_server.ts",
  """      if (path === '/health') {
        this.handleHealth(res);""",
  """      if (path === '/health' && method === 'GET') {
        this.handleHealth(res);""")

# M6 REPAIR (F5b): /ready is gated to GET.
M("M6 repair F5b: /ready is gated to GET",
  "src/rest_server.ts",
  """      } else if (path === '/ready') {
        this.handleReady(res);""",
  """      } else if (path === '/ready' && method === 'GET') {
        this.handleReady(res);""")

# M7 negative control: an inert comment that names the vocabulary.
M("M7 neg-control: an inert comment naming the Allow header and 404/405",
  "src/rest_server.ts",
  "    if (req.method === 'OPTIONS') {\n      res.writeHead(200);",
  "    // NOTE: 405 should carry an Allow header; unknown paths should be 404.\n    if (req.method === 'OPTIONS') {\n      res.writeHead(200);")

# M8 negative control: an unused local (no vocabulary).
M("M8 neg-control: an unused local variable",
  "src/rest_server.ts",
  "    const method = req.method || 'GET';",
  "    const unusedMethodAlias = 1;\n    const method = req.method || 'GET';")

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
print("VERDICT", "PASS" if harness == 0 and killed >= 4 and surv >= 2 else "CHECK")
