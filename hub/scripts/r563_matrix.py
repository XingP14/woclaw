#!/usr/bin/env python3
"""R563 mutation matrix — record-before-effect census.

Discipline:
  * R475-2: restore by BYTE SNAPSHOT of an explicit OWNED file list, never
    `git checkout` (concurrent agents may hold other files dirty).
  * R456-1a: `assert new != old` is the check that catches a no-op mutation.
  * R482-10(2): parse the `Tests N passed` SUMMARY line and judge SHAPE; a
    compile failure prints `Tests  no tests` which must NOT read as SURVIVED.
  * R482-10(3): poll, never a fixed sleep — the arms already do this.
"""
import hashlib, re, subprocess, sys, pathlib

# R564: the path was HARDCODED to one checkout (the R511/R513 family that
# R559-7 fixed in r498b/r501/r502 by deriving from `__file__`). A driver that
# names one absolute path cannot tell "the tree under test" from "the tree I
# happened to write this in", so a copy run anywhere else silently mutates the
# WRONG tree. Derive it, and assert the marker that proves we resolved a hub.
ROOT = pathlib.Path(__file__).resolve().parent.parent
assert (ROOT / 'package.json').exists() and (ROOT / 'src').is_dir(), \
    f'R563-MARKER: {ROOT} is not a hub checkout'
# R514: the TREE decides the runner. `npx vitest` downloads another major when
# the network is up, so a verdict could come from a runner this tree never
# pinned. Resolve the binary this checkout actually installed.
VITEST = str(ROOT / 'node_modules' / '.bin' / 'vitest')
assert pathlib.Path(VITEST).exists(), f'R563-MARKER: no local vitest at {VITEST}'
OWNED = ['src/ws_server.ts']
BASE = {p: (ROOT / p).read_bytes() for p in OWNED}
MD5_BASE = {p: hashlib.md5(b).hexdigest() for p, b in BASE.items()}
SUITE = 'test/r563_record_before_effect_census.test.ts'

# (name, file, old, new, kind)
MUTANTS = [
    ('M1', 'src/ws_server.ts',
     "    await this.db.saveMessage({\n      id: message.id,",
     "    // R563-M1: record AFTER the effect\n    const recipientsM1 = this.topics.broadcast(topic, message);\n    for (const agentId of recipientsM1) {\n      const a = this.agents.get(agentId);\n      if (a && a.ws.readyState === 1) this.send(a.ws, message);\n    }\n    await this.db.saveMessage({\n      id: message.id,",
     'repair-half'),

    ('M2', 'src/ws_server.ts',
     "    delegation.status = msg.status === 'done' ? 'done' : 'failed';\n    delegation.result = msg.result;\n    delegation.error = msg.error;\n    delegation.summary = msg.summary;\n    delegation.progress = 100;\n    delegation.completedAt = Date.now();\n    delegation.updatedAt = Date.now();\n",
     "    // R563-M2: durable record BEFORE the in-memory mutation\n    if (delegation.topic) {\n      try {\n        await this.db.saveMessage({\n          id: uuidv4(), topic: delegation.topic, from: agentId,\n          content: this.serializeDelegationResult({ ...delegation, status: msg.status === 'done' ? 'done' : 'failed', result: msg.result, error: msg.error, summary: msg.summary, progress: 100, completedAt: Date.now(), updatedAt: Date.now() } as any),\n          timestamp: Date.now(),\n        });\n      } catch (e) { this.sendError(this.agents.get(agentId)!.ws, 'record_failed', 'record before effect'); return; }\n    }\n    delegation.status = msg.status === 'done' ? 'done' : 'failed';\n    delegation.result = msg.result;\n    delegation.error = msg.error;\n    delegation.summary = msg.summary;\n    delegation.progress = 100;\n    delegation.completedAt = Date.now();\n    delegation.updatedAt = Date.now();\n    if (delegation.topic) { const dup = await this.db.getMessages(delegation.topic, 1); if (dup.length) { /* already recorded */ } }\n",
     'repair'),

    ('M3', 'src/ws_server.ts',
     "    const recipients = this.topics.broadcast(topic, message);\n    for (const agentId of recipients) {\n      const agent = this.agents.get(agentId);\n      if (agent && agent.ws.readyState === 1) {\n        this.send(agent.ws, message);\n      }\n    }\n\n    const sender = this.agents.get(fromAgent);",
     "    // R563-M3: effect guarded by the record having landed\n    let recorded = true;\n    try { await this.db.getMessages(topic, 1); } catch { recorded = false; }\n    if (!recorded) return;\n    const recipients = this.topics.broadcast(topic, message);\n    for (const agentId of recipients) {\n      const agent = this.agents.get(agentId);\n      if (agent && agent.ws.readyState === 1) {\n        this.send(agent.ws, message);\n      }\n    }\n\n    const sender = this.agents.get(fromAgent);",
     'guard'),

    ('M4', 'src/ws_server.ts',
     "      await this.db.saveStream(\n        envelope.run_id,",
     "      // R563-M4 NEGATIVE CONTROL: a guard that never fires\n      if (false) { throw new Error('never'); }\n      await this.db.saveStream(\n        envelope.run_id,",
     'neg-control'),

    ('M5', 'src/ws_server.ts',
     "    delegation.progress = 100;\n    delegation.completedAt = Date.now();",
     "    delegation.progress = 100;\n    delegation.completedAt = Date.now();\n    // R563-M5: prose only, no behaviour\n    /* record before effect invariant */",
     'neg-control'),
]

SUMMARY = re.compile(r'Tests\s+(\d+)\s+passed|Tests\s+no tests|Tests\s+(\d+)\s+failed')


def run():
    p = subprocess.run([VITEST, 'run', SUITE],
                       cwd=ROOT, capture_output=True, text=True, timeout=600)
    out = p.stdout + p.stderr
    # R482-10(2), re-measured during R563: the first draft used a bare
    # `(\d+)\s+passed` search, which matched `Test Files  1 passed (1)` BEFORE
    # `Tests  6 passed (6)` — so a 6/6 green run was read as GREEN(1p) and the
    # control aborted. "There is a Tests line" is NOT a sufficient
    # discriminator; the line must be anchored to the `Tests` token.
    tests_line = re.search(r'^\s*Tests\s+(.*)$', out, re.M)
    if not tests_line:
        return ('HARNESS', out[-1500:])
    line = tests_line.group(1)
    if 'no tests' in line:
        return ('NOT-INJECTED/COMPILE', out[-1500:])
    f = re.search(r'(\d+)\s+failed', line)
    p = re.search(r'(\d+)\s+passed', line)
    npass = int(p.group(1)) if p else 0
    nfail = int(f.group(1)) if f else 0
    if nfail > 0:
        return (f'RED({nfail}f/{npass}p)', out[-1200:])
    return (f'GREEN({npass}p)', '')


def restore():
    for p in OWNED:
        (ROOT / p).write_bytes(BASE[p])
    for p in OWNED:
        got = hashlib.md5((ROOT / p).read_bytes()).hexdigest()
        assert got == MD5_BASE[p], f'RESTORE-FAILED {p} {got} != {MD5_BASE[p]}'


def main():
    print('=== CONTROL (baseline must be GREEN 6/6) ===')
    for p in OWNED:
        assert hashlib.md5((ROOT / p).read_bytes()).hexdigest() == MD5_BASE[p], f'dirty {p}'
    verdict, tail = run()
    print(f'control: {verdict}')
    if not verdict.startswith('GREEN(6'):
        print('CONTROL NOT GREEN — aborting before any mutation')
        print(tail)
        sys.exit(1)

    results = []
    for name, rel, old, new, kind in MUTANTS:
        path = ROOT / rel
        before = path.read_bytes()
        assert old.encode() in before, f'{name} NEEDLE-NOT-FOUND'
        assert before.count(old.encode()) == 1, f'{name} NEEDLE-NOT-UNIQUE ({before.count(old.encode())})'
        after = before.replace(old.encode(), new.encode())
        assert after != before, f'{name} NO-OP MUTATION (R456-1a)'
        path.write_bytes(after)
        try:
            verdict, tail = run()
        finally:
            restore()
        killed = verdict.startswith('RED')
        results.append((name, kind, verdict, 'KILLED' if killed else 'SURVIVED'))
        print(f'{name} [{kind}]: {verdict} -> {"KILLED" if killed else "SURVIVED"}')
        if tail and not killed:
            print('   tail:', tail[-400:].replace('\n', ' | '))

    print('\n=== SUMMARY ===')
    for name, kind, verdict, k in results:
        print(f'  {name:4} {kind:12} {verdict:16} {k}')
    print('\nfinal md5 check:')
    for p in OWNED:
        got = hashlib.md5((ROOT / p).read_bytes()).hexdigest()
        print(f'  {p}: {got} {"OK" if got == MD5_BASE[p] else "MISMATCH"}')
    assert all(hashlib.md5((ROOT / p).read_bytes()).hexdigest() == MD5_BASE[p] for p in OWNED)


if __name__ == '__main__':
    main()
