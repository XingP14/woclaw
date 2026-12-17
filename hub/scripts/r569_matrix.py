#!/usr/bin/env python3
"""R569 mutation matrix — control first, byte-level snapshot/restore (R475-2).

Rules encoded here (each earned by a prior round):
  R456-1  assert the needle WAS present and the file DID change.
  R469-3  the needle must be UNIQUE in the file.
  R475-2  restore from a BYTE SNAPSHOT of ONLY the files this driver owns,
          never `git checkout`.
  R482-10 parse the `Tests  N passed` summary line and assert N == a known
          constant (a compile failure prints `Tests  no tests`).
  R566-5  call the resolved runner binary, not `npx`; classify a timeout as
          HARNESS, never as a survivor.
  R567-5  a file OUTSIDE the OWNED list (docs/) gets its own snapshot.
"""
import subprocess, sys, pathlib, hashlib, re

HUB = pathlib.Path(__file__).resolve().parent.parent
REPO = HUB.parent
TEST = "test/r569_message_addressing_plane.test.ts"
OWNED = ["src/ws_server.ts", "src/types.ts"]
EXTRA = ["../docs/README.md"]
EXPECTED_TESTS = 10

def md5(p):
    return hashlib.md5(p.read_bytes()).hexdigest()

snapshot = {f: (HUB / f).read_bytes() for f in OWNED + EXTRA}
baseline = {f: md5(HUB / f) for f in OWNED + EXTRA}
print("baseline:", baseline)

def restore():
    for f, b in snapshot.items():
        (HUB / f).write_bytes(b)
    for f in OWNED + EXTRA:
        assert md5(HUB / f) == baseline[f], f"RESTORE CHANGED {f}"

def run_suite():
    try:
        p = subprocess.run(
            ["./node_modules/.bin/vitest", "run", TEST, "--reporter=basic", "--no-file-parallelism"],
            cwd=str(HUB), capture_output=True, text=True, timeout=420)
        out = p.stdout + p.stderr
    except subprocess.TimeoutExpired:
        return ("HARNESS", 0, 0, []), "suite timed out at 420s"
    m = re.search(r"Tests\s+(?:(\d+) failed \| )?(\d+) passed", out)
    if not m:
        return ("NO-SUMMARY", 0, 0, []), out[-3000:]
    failed = int(m.group(1) or 0)
    passed = int(m.group(2))
    # independent enumeration of EVERY red arm label (R556-12 / R567-14)
    arms = sorted(set(re.findall(r"FAIL\s+test/r569_message_addressing_plane\.test\.ts > .*? > ([A-Z][0-9]?)[.\s]", out)))
    if failed and not arms:
        return ("NO-ARMS", passed, failed, []), out[-3000:]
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
    print("\n(full-run CONTROL already recorded: GREEN passed=10)")

MUTANTS = []
def M(label, path, old, new, note=""):
    MUTANTS.append(dict(label=label, path=path, old=old, new=new, note=note))

# M1 REPAIR (the headline shape): handleChatMessage parses @mentions and sends
# only to the mentioned members of the topic.
M("M1 repair: parse @mentions and deliver only to the addressed members",
  "src/ws_server.ts",
  """    const recipients = this.topics.broadcast(topic, message);""",
  """    const mentioned = Array.from(content.matchAll(/@([A-Za-z0-9_-]+)/g)).map(m => m[1]);
    const allRecipients = this.topics.broadcast(topic, message);
    const recipients = mentioned.length > 0
      ? allRecipients.filter(id => mentioned.includes(id))
      : allRecipients;""")

# M2 REPAIR (the docs-side shape): stop promising mention routing.
M("M2 repair(docs): withdraw the mention-routing claim from docs/README.md",
  "../docs/README.md",
  "When a topic message includes `@agent` mentions, WoClaw routes it only to the mentioned agents that are already members of that topic.",
  "A topic message is delivered to every member of that topic.")

# M3 DECLARATION-ONLY: the frame grows a `mentions` field and nobody reads it
# (the 'recognise but refuse' shape — runtime arms must stay green).
M("M3 declaration-only: InboundMessage grows mentions?: string[] and nothing reads it",
  "src/types.ts",
  "  stream?: StreamEnvelope;\n}",
  "  stream?: StreamEnvelope;\n  mentions?: string[];\n}")

# M4 negative control: an inert comment that names the vocabulary.
M("M4 neg-control: a comment that names @mention routing",
  "src/ws_server.ts",
  "  private async handleChatMessage(fromAgent: string, topic: string, content: string): Promise<void> {",
  "  // @mention routing is documented but not implemented here\n  private async handleChatMessage(fromAgent: string, topic: string, content: string): Promise<void> {")

# M5 negative control: an unused local variable that carries NO address
# vocabulary. (The first draft named it `unusedMentionFilter` — the census arm
# greps for the word, so that control was not a no-op against this instrument:
# it went RED on arm A and was recorded INVALID, not killed. R482-10 shape.)
M("M5 neg-control: an unused local beside the broadcast (no vocabulary)",
  "src/ws_server.ts",
  "    const recipients = this.topics.broadcast(topic, message);",
  "    const unusedLocal = null;\n    const recipients = this.topics.broadcast(topic, message);")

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
    restore()

print("\n===== SUMMARY =====")
killed = sum(1 for _, v, _ in results if v[0] == "RED")
surv = sum(1 for _, v, _ in results if v[0] == "GREEN")
harness = sum(1 for _, v, _ in results if v[0] not in ("RED", "GREEN"))
for label, v, path in results:
    print(f"{label:4} {v[0]:6} passed={v[1]} failed={v[2]} arms={v[3]}  [{path}]")
print(f"KILLED={killed} SURVIVED={surv} HARNESS={harness}")
print("VERDICT", "PASS" if harness == 0 and killed >= 2 and surv >= 2 else "CHECK")
