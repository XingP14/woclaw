#!/usr/bin/env python3
"""R568 mutation matrix — control first, byte-level snapshot/restore (R475-2).

Rules encoded here, each earned by a prior round:
  R456-1  assert the needle WAS present and the file DID change.
  R469-3  the needle must be UNIQUE in the file.
  R475-2  restore from a BYTE SNAPSHOT of ONLY the files this driver owns,
          never `git checkout`.
  R482-10 parse the `Tests  N passed` summary line and assert N == a known
          constant (a compile failure prints `Tests  no tests`).
  R566-5  call the resolved runner binary, not `npx`; classify a timeout as
          HARNESS, never as a survivor.
  R567-5  a file OUTSIDE the OWNED list (docs/) gets its own snapshot and the
          md5 guard is skipped for it.
"""
import subprocess, sys, pathlib, hashlib, re

HUB = pathlib.Path(__file__).resolve().parent.parent
REPO = HUB.parent
TEST = "test/r568_private_topic_durability.test.ts"
OWNED = ["src/topics.ts", "src/ws_server.ts", "src/rest_server.ts"]
EXTRA = ["../docs/ROADMAP.md"]
EXPECTED_TESTS = 15

def md5(p):
    return hashlib.md5(p.read_bytes()).hexdigest()

snapshot = {f: (HUB / f).read_bytes() for f in OWNED + EXTRA}
baseline = {f: md5(HUB / f) for f in OWNED + EXTRA}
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
        return ("HARNESS", []), "suite timed out at 420s"
    m = re.search(r"Tests\s+(?:(\d+) failed \| )?(\d+) passed", out)
    if not m:
        return ("NO-SUMMARY", []), out[-3000:]
    failed = int(m.group(1) or 0)
    passed = int(m.group(2))
    # independent enumeration of EVERY red arm label (556-12: never trust the
    # expected set to define the observed one)
    arms = sorted(set(re.findall(r"FAIL\s+test/r568_private_topic_durability\.test\.ts > .*? > ([A-Z][0-9]?)\.", out)))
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
    if path in baseline:
        assert md5(p) != baseline[path], f"{label}: R456-1 md5 unchanged"

# ── control first ─────────────────────────────────────────────────────────
restore()
if not [a for a in sys.argv[1:] if a.startswith("M")]:
    verdict, out = run_suite()
    print(f"\nCONTROL (no mutation): {verdict[0]} passed={verdict[1]}")
    if verdict[0] != "GREEN" or verdict[1] != EXPECTED_TESTS:
        print(out[-3000:])
        sys.exit("control is not green at the expected count — matrix aborted")
else:
    print("\n(full-run CONTROL already recorded: GREEN passed=15)")

MUTANTS = []

def M(label, path, old, new, note=""):
    MUTANTS.append(dict(label=label, path=path, old=old, new=new, note=note))

# M1 REPAIR (headline shape): a rebuilt topic that HAS history but no in-memory
# record is refused instead of auto-created on join.
M("M1 repair: join refuses a history-bearing rebuilt topic instead of auto-creating it",
  "src/ws_server.ts",
  """  private async handleJoin(agentId: string, topic: string): Promise<void> {
    const agent = this.agents.get(agentId);
    if (!agent) return;

    this.topics.joinTopic(agentId, topic);""",
  """  private async handleJoin(agentId: string, topic: string): Promise<void> {
    const agent = this.agents.get(agentId);
    if (!agent) return;

    const prior = await this.db.getMessages(topic, 1);
    if (prior.length > 0 && !this.topics.getTopic(topic)) {
      this.sendError(agent.ws, 'forbidden', 'Topic history exists without a live record');
      return;
    }

    this.topics.joinTopic(agentId, topic);""")

# M2 REPAIR: POST {isPrivate:true} upgrades an existing public record
M("M2 repair: createTopic upgrades an existing public record when isPrivate is requested",
  "src/topics.ts",
  """  createTopic(name: string, isPrivate: boolean = false): Topic {
    if (!this.topics.has(name)) {""",
  """  createTopic(name: string, isPrivate: boolean = false): Topic {
    if (this.topics.has(name) && isPrivate) {
      this.topics.get(name)!.isPrivate = true;
    }
    if (!this.topics.has(name)) {""")

# M3 REPAIR: the roster entry names the access-control class
M("M3 repair: the GET /topics entry carries an isPrivate field",
  "src/rest_server.ts",
  """      return { name, agents: live ? live.agents : 0 };""",
  """      return { name, agents: live ? live.agents : 0, isPrivate: false };""")

# M4 REPAIR: a policy refusal uses a policy code, not internal_error
M("M4 repair: a private-topic refusal answers with a policy code",
  "src/ws_server.ts",
  """      case 'join':
        if (!msg.topic) {
          this.sendError(agent.ws, 'missing_fields', 'topic required');
          return;
        }
        await this.handleJoin(agentId, msg.topic);
        break;""",
  """      case 'join':
        if (!msg.topic) {
          this.sendError(agent.ws, 'missing_fields', 'topic required');
          return;
        }
        try {
          await this.handleJoin(agentId, msg.topic);
        } catch (e) {
          this.sendError(agent.ws, 'forbidden', errorMessage(e));
        }
        break;""")

# M5 REPAIR (doc): the ROADMAP stops claiming a WS-side invite check
M("M5 repair: the ROADMAP drops the false WS invite-check claim",
  "../docs/ROADMAP.md",
  "  - ws_server.ts 在 `topic_join` 处理中验证 private Topic 邀请",
  "  - (R568) private Topic 邀请仅经 REST `POST /topics/:name/join` 验证；WS `join` 帧无凭据字段")

# M6 REPAIR (partial): the WS join frame grows a credential field
M("M6 repair: the WS join frame honours msg.inviteToken",
  "src/ws_server.ts",
  """      case 'join':
        if (!msg.topic) {
          this.sendError(agent.ws, 'missing_fields', 'topic required');
          return;
        }
        await this.handleJoin(agentId, msg.topic);
        break;""",
  """      case 'join':
        if (!msg.topic) {
          this.sendError(agent.ws, 'missing_fields', 'topic required');
          return;
        }
        if (typeof (msg as any).inviteToken === 'string') {
          try {
            this.topics.joinPrivateTopic(agentId, msg.topic, (msg as any).inviteToken);
          } catch (e) {
            this.sendError(agent.ws, 'forbidden', errorMessage(e));
          }
          break;
        }
        await this.handleJoin(agentId, msg.topic);
        break;""")

# negative controls — must SURVIVE
M("M7 neg-control: a comment",
  "src/ws_server.ts",
  """  private async handleJoin(agentId: string, topic: string): Promise<void> {""",
  """  // R568 negative control: this comment changes no behaviour.
  private async handleJoin(agentId: string, topic: string): Promise<void> {""")

M("M8 neg-control: an unused local",
  "src/ws_server.ts",
  """  private async handleJoin(agentId: string, topic: string): Promise<void> {
    const agent = this.agents.get(agentId);
    if (!agent) return;""",
  """  private async handleJoin(agentId: string, topic: string): Promise<void> {
    const r568Unused = 42; void r568Unused;
    const agent = this.agents.get(agentId);
    if (!agent) return;""")

print("\n── running mutants ──")
rows = []
ONLY = [a for a in sys.argv[1:] if a.startswith("M")]
for m in MUTANTS:
    if ONLY and m["label"].split()[0] not in ONLY:
        continue
    restore()
    try:
        inject(m["path"], m["old"], m["new"], m["label"])
    except AssertionError as e:
        rows.append((m["label"], "NOT-INJECTED", str(e).splitlines()[0], []))
        print(f"{m['label'][:60]:<62} NOT-INJECTED")
        restore()
        continue
    try:
        verdict, out = run_suite()
        kind = verdict[0]
        arms = verdict[3] if kind in ("RED", "GREEN") else []
        detail = f"passed={verdict[1]} failed={verdict[2]}" if kind in ("RED", "GREEN") else "-"
        if kind == "GREEN" and verdict[1] != EXPECTED_TESTS:
            kind = "HARNESS"
        rows.append((m["label"], kind, detail, arms))
        print(f"{m['label'][:60]:<62} {kind:<10} {detail}  arms={arms}")
    finally:
        restore()

restore()
final = {f: md5(HUB / f) for f in OWNED + EXTRA}
print("\nfinal md5:", final)
assert final == baseline, "TREE NOT RESTORED"
assert all((HUB / f).read_bytes() == snapshot[f] for f in OWNED + EXTRA), "BYTES DIFFER"

killed = [r for r in rows if r[1] == "RED"]
survived = [r for r in rows if r[1] == "GREEN"]
harness = [r for r in rows if r[1] in ("HARNESS", "NOT-INJECTED", "NO-SUMMARY")]
ok = (not harness) and (len(killed) + len(survived) == len(rows))
print(f"\nKILLED={len(killed)} SURVIVED={len(survived)} HARNESS={len(harness)}")
for r in rows:
    print(f"  {r[1]:<10} {r[0]}  arms={r[3]}")
print("VERDICT", "PASS" if ok else "REVIEW")
