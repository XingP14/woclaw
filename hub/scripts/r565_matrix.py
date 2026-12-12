#!/usr/bin/env python3
"""R565 mutation matrix — the error-disposition plane.

Discipline carried forward (all verified in earlier rounds, none re-litigated):
  * R564-4: derive ROOT from `__file__` + assert a marker, never a hardcoded
    absolute path (the R511/R513 family).
  * R514 / R564-4: the TREE decides the runner — resolve this checkout's
    `node_modules/.bin/vitest`; `npx` would fetch another major.
  * R475-2: restore by BYTE SNAPSHOT of an explicit OWNED file list, never
    `git checkout` (a concurrent agent may hold other files dirty).
  * R456-1a: `assert after != before` is the check that catches a no-op mutation.
  * R482-10(2): judge the SHAPE of the `Tests ...` summary line; a compile
    failure prints `Tests  no tests`, which must NOT read as SURVIVED.
  * R482-10(3): the arms poll, never a fixed sleep, so a verdict cannot flip
    between runs on identical source.
"""
import hashlib, re, subprocess, sys, pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent
assert (ROOT / 'package.json').exists() and (ROOT / 'src').is_dir(), \
    f'R565-MARKER: {ROOT} is not a hub checkout'
VITEST = str(ROOT / 'node_modules' / '.bin' / 'vitest')
assert pathlib.Path(VITEST).exists(), f'R565-MARKER: no local vitest at {VITEST}'

OWNED = ['src/ws_server.ts']
BASE = {p: (ROOT / p).read_bytes() for p in OWNED}
MD5_BASE = {p: hashlib.md5(b).hexdigest() for p, b in BASE.items()}
SUITE = 'test/r565_error_disposition_plane.test.ts'

SEND_ERROR_SIG = "  private sendError(ws: WS, code: string, message: string, retryAfter?: number): void {"
ERROR_FRAME = "    const msg: OutboundMessage = { type: 'error', code, message, timestamp: Date.now() };"
GENERIC_CATCH = "          this.sendError(ws, 'internal_error', 'Failed to process message');"
DELEG_SAVE = ("      await this.db.saveMessage({\n"
              "        id: uuidv4(),\n"
              "        topic: delegation.topic,\n"
              "        from: agentId,\n"
              "        content: this.serializeDelegationResult(delegation),\n"
              "        timestamp: Date.now(),\n"
              "      });")

# (name, file, old, new, kind)
MUTANTS = [
    # The real repair, half one: a disposition field on the wire. Arms A and D
    # name this field explicitly, so the suite must go red when it appears.
    ('M1', 'src/ws_server.ts', ERROR_FRAME,
     "    const msg: OutboundMessage = { type: 'error', code, message, timestamp: Date.now(), disposition: 'DidNotHappen' };",
     'repair'),

    # The real repair, half two: a per-path code instead of the catch-all.
    # Arms B/C assert `code === 'internal_error'` on those two paths.
    ('M2', 'src/ws_server.ts', GENERIC_CATCH,
     "          this.sendError(ws, 'effect_in_doubt', 'Failed to process message');",
     'repair'),

    # A third repair shape: a correlation id on the error frame. Arm A pins the
    # exact key set, so any added field turns it red.
    ('M3', 'src/ws_server.ts', ERROR_FRAME,
     "    const msg: OutboundMessage = { type: 'error', code, message, timestamp: Date.now(), effect_id: 'r565-m3' };",
     'repair'),

    # NEGATIVE CONTROL: prose only, no wire change. Must SURVIVE.
    ('M4', 'src/ws_server.ts', SEND_ERROR_SIG,
     SEND_ERROR_SIG + "\n    /* R565-M4: errors carry a disposition (prose only, no behaviour) */",
     'neg-control'),

    # NEGATIVE CONTROL: an optional parameter that no caller ever passes.
    # Must SURVIVE — the plane is about what reaches the wire.
    ('M5', 'src/ws_server.ts', SEND_ERROR_SIG,
     "  private sendError(ws: WS, code: string, message: string, retryAfter?: number, _disposition?: string): void {",
     'neg-control'),

    # POSITIVE CONTROL on the effect side: the real repair for arm C — when the
    # durable effect fails, ROLL BACK the in-memory record to its pre-result
    # state and refuse. Then the disposition genuinely becomes DidNotHappen and
    # arm C's `status === 'done'` assertion must go red.
    #
    # R479/R456 discipline, applied to a SURVIVED mutant: the first M6 wrapped
    # the save in `try { ... } catch (e) { throw e; }` — a rethrow does NOT
    # change ordering or the observable record, so the mutant was a NO-OP and
    # its survival said nothing about the suite. The mutant below is the
    # behaviour-changing form; the verdict was re-measured after the fix.
    ('M6', 'src/ws_server.ts', DELEG_SAVE,
     "      // R565-M6: durable effect first, and ROLL BACK on failure\n"
     "      try {\n"
     "        await this.db.saveMessage({\n"
     "          id: uuidv4(),\n"
     "          topic: delegation.topic,\n"
     "          from: agentId,\n"
     "          content: this.serializeDelegationResult(delegation),\n"
     "          timestamp: Date.now(),\n"
     "        });\n"
     "      } catch (e) {\n"
     "        delegation.status = 'accepted';\n"
     "        delegation.result = undefined;\n"
     "        delegation.summary = undefined;\n"
     "        delegation.progress = 0;\n"
     "        delegation.completedAt = undefined;\n"
     "        this.sendError(this.agents.get(agentId)!.ws, 'effect_did_not_happen', 'record failed; nothing happened');\n"
     "        return;\n"
     "      }\n",
     'repair-effect'),
]


def run():
    p = subprocess.run([VITEST, 'run', SUITE],
                       cwd=ROOT, capture_output=True, text=True, timeout=600)
    out = p.stdout + p.stderr
    tests_line = re.search(r'^\s*Tests\s+(.*)$', out, re.M)
    if not tests_line:
        return ('HARNESS', out[-1500:])
    line = tests_line.group(1)
    if 'no tests' in line:
        return ('NOT-INJECTED/COMPILE', out[-1500:])
    f = re.search(r'(\d+)\s+failed', line)
    p_ = re.search(r'(\d+)\s+passed', line)
    npass = int(p_.group(1)) if p_ else 0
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
    print('=== CONTROL (baseline must be GREEN 5/5) ===')
    for p in OWNED:
        assert hashlib.md5((ROOT / p).read_bytes()).hexdigest() == MD5_BASE[p], f'dirty {p}'
    verdict, tail = run()
    print(f'control: {verdict}')
    if not verdict.startswith('GREEN(5'):
        print('CONTROL NOT GREEN — aborting before any mutation')
        print(tail)
        sys.exit(1)

    results = []
    for name, rel, old, new, kind in MUTANTS:
        path = ROOT / rel
        before = path.read_bytes()
        assert old.encode() in before, f'{name} NEEDLE-NOT-FOUND'
        assert before.count(old.encode()) == 1, \
            f'{name} NEEDLE-NOT-UNIQUE ({before.count(old.encode())})'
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
        print(f'  {name:4} {kind:14} {verdict:18} {k}')
    killed = sum(1 for r in results if r[3] == 'KILLED')
    survived = sum(1 for r in results if r[3] == 'SURVIVED')
    harness = sum(1 for r in results if r[2].startswith(('HARNESS', 'NOT-INJECTED')))
    print(f'\nKILLED={killed} SURVIVED={survived} HARNESS={harness} '
          f'NOT-INJECTED={sum(1 for r in results if r[2].startswith("NOT-INJECTED"))}')
    print('VERDICT', 'PASS' if harness == 0 else 'FAIL')

    print('\nfinal md5 check:')
    for p in OWNED:
        got = hashlib.md5((ROOT / p).read_bytes()).hexdigest()
        print(f'  {p}: {got} {"OK" if got == MD5_BASE[p] else "MISMATCH"}')
    assert all(hashlib.md5((ROOT / p).read_bytes()).hexdigest() == MD5_BASE[p] for p in OWNED)


if __name__ == '__main__':
    main()
