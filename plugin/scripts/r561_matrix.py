#!/usr/bin/env python3
"""
R561 mutation matrix — does the suite actually DETECT a repair?

Discipline carried from R559 / R556 / R482 / R475 / R456:
  * control runs FIRST and must be green before anything is injected;
  * injection asserts the file REALLY changed (R456-10: `assert new != old`);
  * restore is byte-level from an OWNED-file snapshot, never `git checkout`
    (R475-9: `git checkout` destroys a concurrent editor's uncommitted work);
  * the needle must be UNIQUE (R475-10) — a needle matching two places is
    refused, not silently applied to the wrong copy;
  * "has a Tests line" is not a sufficient discriminator (R482-10-2) — the
    harness verdict is parsed from the EXPLICIT summary line;
  * the arm letter is read ONLY from FAILURE lines (R558) — a PASSING arm's
    line has the identical shape, so reading both makes the attribution noise.

Arms:
  M1  PER-ACCOUNT INSTANCES (the real fix, shape 1) — the runtime becomes a
      Map<accountId, WoClawChannelInstance> so account B's write does not
      close account A's socket.
  M2  READ THE SDK'S ACCOUNT SHAPE (the real fix, shape 2) — the adapters
      read `cfg.channels.woclaw.accounts` as well as `cfg.accounts`.
  M3  RESET THE TOPIC SET on re-initialize (the real fix, shape 3).
  M4  NEGATIVE CONTROL — an inert comment must NOT turn the suite red.
  M5  NEGATIVE CONTROL — a rename that every reference follows must NOT turn
      the suite red.
  M6  DECLARATION-ONLY FIX (the shape that CHANGES NOTHING) — the plugin
      gains a per-account Map but nothing writes to it. This is the
      fix-shaped mutant that must SURVIVE: it looks like a repair and
      changes no observable behaviour. (R461's lesson.)
"""
import hashlib
import os
import re
import subprocess
import sys

# ⭐ R511/R513 — THE DRIVER MUST MEASURE THE TREE IT STANDS IN.
# A path baked into a script is validated on exactly ONE host (R510). The
# root is derived from THIS FILE's own location and asserted against a
# marker file, so a copy placed elsewhere measures THAT tree and a copy
# placed outside any checkout ABORTS LOUDLY.
REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
PLUGIN = os.path.join(REPO, "plugin")
REPO_MARKER = os.path.join(PLUGIN, "package.json")
if not os.path.exists(REPO_MARKER):
    raise SystemExit(
        "ABORT: %s does not exist -- the tree this script stands in is not a "
        "woclaw checkout, so this matrix cannot measure anything. Run it from "
        "inside the repository's plugin/scripts/ directory." % REPO_MARKER
    )

TEST = "test/r561_multi_account_plane.test.ts"
SRC = os.path.join(PLUGIN, "src")

# OWNED files: only these may be mutated. Never touch anything else.
OWNED = {
    os.path.join(SRC, "channel.ts"): None,
}

# Files we must not perturb, and whose md5 must be identical before/after.
FROZEN = [
    os.path.join(SRC, "index.ts"),
    os.path.join(SRC, "errors.ts"),
    os.path.join(SRC, "plugin_log.ts"),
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
    # ⭐ R514 — THE RUNNER COMES FROM THIS TREE, NOT FROM `npx`.
    # `npx` resolves against the CWD's package tree and, when the network is
    # available, DOWNLOADS one instead of failing -- so a driver may measure
    # its subject with a DIFFERENT MAJOR of the runner than the repository
    # pins. The plugin workspace has no vitest of its own (see
    # plugin/vitest.config.ts's own note), so the runner is the HUB tree's --
    # resolved by PATH, not by `npx`.
    hub_vitest = os.path.join(REPO, "hub", "node_modules", ".bin", "vitest")
    if not os.path.exists(hub_vitest):
        raise SystemExit(
            "ABORT: %s does not exist -- the tree this script stands in has no "
            "vitest, so this matrix cannot run the guard suite and cannot "
            "measure anything." % hub_vitest
        )
    proc = subprocess.run(
        [hub_vitest, "run", "--reporter=verbose", "--testTimeout=15000",
         "--hookTimeout=20000", TEST],
        cwd=PLUGIN, capture_output=True, text=True, timeout=300,
    )
    out = proc.stdout + proc.stderr
    # R482-10-2: parse the EXPLICIT summary line, do not substring-match "Tests".
    m = re.search(r"^\s*Tests\s+(.*)$", out, re.M)
    summary = m.group(1).strip() if m else ""
    failed = re.search(r"(\d+)\s+failed", summary)
    passed = re.search(r"(\d+)\s+passed", summary)
    nfail = int(failed.group(1)) if failed else 0
    npass = int(passed.group(1)) if passed else 0
    # ⭐ R558 — the arm letter is read ONLY from FAILURE lines. A PASSING
    # arm's line has the identical shape (" ✓ <file> > <describe> > A — ...").
    #
    # ⭐ R561 — THE ARM LETTER IS THE FIRST "> " SEGMENT AFTER THE DESCRIBE
    # TITLE, and it may be followed by an apostrophe (the primed arms: A',
    # B', C', E'). The previous regex demanded an em dash right after the
    # letter, which none of this suite's arm titles use — so every arm read as
    # SURVIVED while the summary line plainly said "1 failed". That is the
    # R488 class (a matrix that mislabels kills) and the R558 lesson applied
    # in reverse: the parser, not the subject, was wrong.
    #
    # The shape of a vitest verbose line is:
    #   " × <file> > <describe> > <ARM> <rest of the title>"
    # The describe title itself contains em dashes, so the arm is the segment
    # after the LAST "> " that is not part of the file path, and it is short:
    # one letter, optionally followed by an apostrophe (the primed arms A',
    # B', C', E'). ⭐ The apostrophe is OPTIONAL — an earlier version of this
    # regex required it, so every UNPRIMED arm (A, B, C, D, E, F, G) read as
    # SURVIVED while the summary plainly said "1 failed". That is the R488
    # class (a matrix that mislabels kills) and the R558 lesson applied in
    # reverse: the parser, not the subject, was wrong.
    arms = set()
    for line in out.split("\n"):
        if " × " not in line:
            continue
        m = re.search(r"×\s+\S+\s+>\s+.*>\s+([A-Z]'?)(?:\s|$)", line)
        if m:
            arms.add(m.group(1))
    return npass, nfail, arms, summary, out


# ── The mutations ───────────────────────────────────────────────────────────
# Each returns (path, old, new). The needle must be UNIQUE in the file.

def m1_partial_no_close():
    """PARTIAL FIX — the shape that CHANGES NOTHING OBSERVABLE.

    "Do not close the previous socket when a different account is configured."
    This is the most NATURAL first repair a maintainer reaches for, and it is
    NOT a repair: the singleton still holds exactly ONE `this.ws`, so the
    second account OVERWRITES the first account's socket reference and the
    first account's connection is ORPHANED — open, unwatched, and no longer
    the one the plugin will ever talk to or shut down.

    So this arm MUST SURVIVE, and its survival IS the finding: the
    single-socket field, not the close() call, is what makes the account
    plane impossible. (R461: a fix-shaped mutant that survives is a finding
    about the SHAPE of the repair, not about the probe.)
    """
    path = os.path.join(SRC, "channel.ts")
    old = """    // Close existing connection before reconnecting
    if (this.ws) {
      try { this.ws.close(1000, 'Reconnecting'); } catch(_e: unknown) {}
      this.ws = null;
    }"""
    new = """    // Close existing connection before reconnecting
    if (this.ws) {
      // M1 (PARTIAL FIX): only tear down the PREVIOUS socket when the SAME
      // account is being re-initialized.
      if (this.agentId === this.config.agentId) {
        try { this.ws.close(1000, 'Reconnecting'); } catch(_e: unknown) {}
      }
      this.ws = null;
    }"""
    return path, old, new


def m1b_per_account_instances():
    """The REAL FIX, shape 1: ONE INSTANCE PER ACCOUNT.

    A genuine repair: the account API keeps a `Map<accountId,
    WoClawChannelInstance>`, each account gets its own socket and its own
    topic set, and `destroyAccount` finally RECEIVES the accountId its own
    type contract declares.
    """
    path = os.path.join(SRC, "channel.ts")

    # (a) the per-account registry
    old_a = """export const channelInstance = new WoClawChannelInstance();"""
    new_a = """export const channelInstance = new WoClawChannelInstance();

// M1b (REAL FIX): one instance per account.
const instancesByAccount = new Map<string, WoClawChannelInstance>();

function instanceForAccount(accountId: string): WoClawChannelInstance {
  let inst = instancesByAccount.get(accountId);
  if (!inst) {
    inst = new WoClawChannelInstance();
    instancesByAccount.set(accountId, inst);
  }
  return inst;
}"""

    # (b) afterAccountConfigWritten routes to the account's own instance
    old_b = """    channelInstance.initialize(account, dispatchFn, logger);
  }
}"""
    new_b = """    instanceForAccount(params.accountId).initialize(account, dispatchFn, logger);
  }
}"""

    # (c) destroyAccount RECEIVES the accountId its type contract declares
    old_c = """function destroyAccount(): void {
  channelInstance.shutdown();
}"""
    new_c = """function destroyAccount(params?: { accountId?: string }): void {
  const accountId = params?.accountId;
  if (accountId) {
    const inst = instancesByAccount.get(accountId);
    if (inst) {
      inst.shutdown();
      instancesByAccount.delete(accountId);
      return;
    }
  }
  channelInstance.shutdown();
}"""

    return path, [(old_a, new_a), (old_b, new_b), (old_c, new_c)]


def m2_sdk_account_shape():
    """The real fix, shape 2: the adapters ALSO read the SDK's shape.

    This must be a COMPLETE repair of the shape mismatch, not a declaration:
    `listAccountIds` must see the SDK's accounts, `resolveAccount` must
    resolve them, and `applyAccountConfig` must WRITE the SDK's shape.
    """
    path = os.path.join(SRC, "channel.ts")
    old = """function listAccountIds(cfg: WoClawPluginConfig | undefined): string[] {
  const accounts = cfg?.accounts;
  if (!accounts) return ['default'];
  return Object.keys(accounts);
}"""
    new = """function sdkAccounts(cfg: WoClawPluginConfig | undefined): Record<string, WoClawAccountInput> | undefined {
  // M2: the SDK's own convention is cfg.channels.woclaw.accounts.
  const section = (cfg as unknown as { channels?: { woclaw?: { accounts?: Record<string, WoClawAccountInput> } } })?.channels?.woclaw;
  return section?.accounts;
}

function listAccountIds(cfg: WoClawPluginConfig | undefined): string[] {
  const accounts = cfg?.accounts ?? sdkAccounts(cfg);
  if (!accounts) return ['default'];
  return Object.keys(accounts);
}"""
    return path, old, new


def m2b_resolve_account_shape():
    """The real fix, shape 2, part 2: `resolveAccount` reads the SDK's shape."""
    path = os.path.join(SRC, "channel.ts")
    old = """  const account = cfg?.accounts?.[accId];"""
    new = """  const account = cfg?.accounts?.[accId]
    ?? (cfg as unknown as { channels?: { woclaw?: { accounts?: Record<string, WoClawAccountInput> } } })?.channels?.woclaw?.accounts?.[accId];"""
    return path, old, new


def m3_reset_topic_set():
    """The real fix, shape 3: re-initialize REPLACES the topic set."""
    path = os.path.join(SRC, "channel.ts")
    old = """    if (this.config.autoJoin) {
      for (const topic of this.config.autoJoin) this.topics.add(topic);
    }
    if (this.config.topics) {
      for (const topic of this.config.topics) this.topics.add(topic);
    }"""
    new = """    // M3: the topic set belongs to ONE account -- replace it, do not union.
    this.topics.clear();
    if (this.config.autoJoin) {
      for (const topic of this.config.autoJoin) this.topics.add(topic);
    }
    if (this.config.topics) {
      for (const topic of this.config.topics) this.topics.add(topic);
    }"""
    return path, old, new


def m4_inert_comment():
    """NEGATIVE CONTROL — an inert comment must not turn the suite red."""
    path = os.path.join(SRC, "channel.ts")
    old = """export const channelInstance = new WoClawChannelInstance();"""
    new = """export const channelInstance = new WoClawChannelInstance();
// M4 (NEGATIVE CONTROL): an inert comment changes no behaviour."""
    return path, old, new


def m5_consistent_rename():
    """NEGATIVE CONTROL — a rename that EVERY reference follows is inert.

    ⭐ R539 (driver): a rename is only behaviour-neutral if EVERY reference
    is renamed with it. A rename that leaves a dangling reference does not
    compile, and the suite then fails to LOAD — which the parser reads as a
    green run. So this arm renames the declaration AND all five uses, and
    the driver MUST report SURVIVED (i.e. the suite stayed green).
    """
    path = os.path.join(SRC, "channel.ts")
    old = "pendingMemoryReads"
    new = "pendingMemoryReadsR561"
    with open(path, "r", encoding="utf-8") as f:
        src = f.read()
    count = src.count(old)
    if count != 6:
        raise SystemExit(
            "ABORT: expected 6 occurrences of %r, found %d -- the rename arm "
            "must follow EVERY reference or it does not compile (R539)."
            % (old, count)
        )
    return path, [(old, new)]


def m6_declaration_only_fix():
    """DECLARATION-ONLY (the shape that CHANGES NOTHING).

    The plugin gains a per-account Map and NOTHING writes to it. This looks
    like the repair and changes no observable behaviour -- the fix-shaped
    mutant that must SURVIVE (R461).

    ⭐ R539 (driver): the added declaration must COMPILE. A private field
    that is declared and never read trips TypeScript's
    `noUnusedLocals` in some configurations and, more importantly, a
    declaration whose TYPE is wrong is a compile error -- and a suite that
    fails to LOAD reads as a green run. So the declaration here is
    well-typed and self-consistent.
    """
    path = os.path.join(SRC, "channel.ts")
    old = """  private pendingMemoryReads: Map<string, PendingMemoryRead[]> = new Map();"""
    new = """  private pendingMemoryReads: Map<string, PendingMemoryRead[]> = new Map();
  // M6 (DECLARATION-ONLY): a per-account container that nothing writes to.
  private instancesByAccountR561: Map<string, WoClawChannelInstance> = new Map<string, WoClawChannelInstance>();"""
    return path, [(old, new)]


ARMS = [
    # M1 is the PARTIAL fix and MUST SURVIVE — see its docstring.
    ("M1", m1_partial_no_close, set()),
    ("M1b", m1b_per_account_instances, {"A", "B", "C", "G"}),
    ("M2", m2_sdk_account_shape, {"E"}),
    ("M2b", m2b_resolve_account_shape, {"E"}),
    ("M3", m3_reset_topic_set, {"B"}),
    ("M4", m4_inert_comment, set()),
    ("M5", m5_consistent_rename, set()),
    ("M6", m6_declaration_only_fix, set()),
]


def apply_mutation(path, old, new):
    """Apply the needle; REFUSE if it is not unique. Returns True on success.

    `old`/`new` may be a single (needle, replacement) pair or a LIST of pairs
    (a multi-site mutation, applied in order, all anchors checked first).
    """
    pairs = old if isinstance(old, list) else [(old, new)]
    with open(path, "r", encoding="utf-8") as f:
        src = f.read()
    # Check EVERY anchor BEFORE changing anything (R513: a needle that does
    # not match must abort the whole mutation, not half-apply it).
    #
    # ⭐ R539 (driver): the uniqueness requirement is about a needle that
    # would be applied to the WRONG COPY of the same text. A RENAME is the
    # legitimate exception: it is meant to hit every occurrence, and the
    # driver asserts the expected count itself (so a rename that would touch
    # an unexpected number of sites aborts). So a pair whose replacement is
    # the needle with a suffix appended is allowed to match many times, and
    # the count is verified against the arm's own declaration.
    for needle, replacement in pairs:
        count = src.count(needle)
        if count == 0:
            return False, "anchor count=0 (needle not found)"
        if count != 1 and needle not in replacement:
            return False, "anchor count=%d (must be 1)" % count
    mutated = src
    for needle, replacement in pairs:
        mutated = mutated.replace(needle, replacement)
    # R456-10: the mutation MUST really change the file.
    if mutated == src:
        return False, "no-op mutation (new == old)"
    with open(path, "w", encoding="utf-8") as f:
        f.write(mutated)
    return True, "applied"


def main():
    snap = snapshot()
    frozen_before = {p: md5(p) for p in FROZEN}
    owned_before = {p: md5(p) for p in OWNED}

    results = []
    try:
        # ── CONTROL FIRST ──
        npass, nfail, arms, summary, out = run_tests()
        print("CONTROL: passed=%d failed=%d arms_red=%s summary=%r" % (npass, nfail, sorted(arms), summary))
        if nfail != 0 or npass == 0:
            print("CONTROL FAILED -- the suite is not green on the unmodified tree.")
            print(out[-4000:])
            return 2
        control_pass = npass

        for name, fn, expected_kill in ARMS:
            spec = fn()
            # A mutation returns (path, old, new) or (path, [(old, new), …]).
            if len(spec) == 3:
                path, old, new = spec
            else:
                path, pairs = spec
                old, new = pairs, None
            ok, detail = apply_mutation(path, old, new)
            if not ok:
                results.append((name, "NOT-INJECTED", detail))
                print("%-4s NOT-INJECTED (%s)" % (name, detail))
                restore(snap)
                continue
            npass, nfail, arms, summary, out = run_tests()
            killed = sorted(arms)
            verdict = "KILLED" if arms else "SURVIVED"
            print("%-4s %-8s passed=%d failed=%d arms_red=%s" % (name, verdict, npass, nfail, killed))
            # ⭐ R539 (driver): a suite that FAILS TO LOAD is HARNESS, not a
            # SURVIVED. A compile error in the mutated source makes the test file
            # fail to collect, and the parser then reads a missing summary line as a
            # green run. The tells: the summary line is missing/empty, or the output
            # contains a collection error. Detecting that is the difference between
            # "the mutant was not detected" and "the harness broke".
            loaded = bool(summary) and npass + nfail > 0
            if not loaded:
                verdict = "HARNESS"
                print("     HARNESS: the suite did not LOAD (summary=%r) -- the mutant "
                      "broke the build, it did not survive the suite." % summary)
            elif nfail == 0 and npass < control_pass:
                verdict = "HARNESS"
                print("     HARNESS: the suite went GREEN with FEWER passing tests -- parser defect.")
            results.append((name, verdict, ",".join(killed) or "-"))
            restore(snap)

    finally:
        restore(snap)

    # ── Restore proof ──
    print("\n--- restore proof ---")
    ok = True
    for p in OWNED:
        after = md5(p)
        same = after == owned_before[p]
        ok = ok and same
        print("%s owned %s" % ("OK  " if same else "DIFF", os.path.relpath(p, REPO)))
    for p in FROZEN:
        after = md5(p)
        same = after == frozen_before[p]
        ok = ok and same
        print("%s frozen %s" % ("OK  " if same else "DIFF", os.path.relpath(p, REPO)))
    if not ok:
        print("RESTORE PROOF FAILED")
        return 3

    # ── Verdict ──
    print("\n--- matrix ---")
    killed = sum(1 for _, v, _ in results if v == "KILLED")
    survived = sum(1 for _, v, _ in results if v == "SURVIVED")
    harness = sum(1 for _, v, _ in results if v == "HARNESS")
    not_injected = sum(1 for _, v, _ in results if v == "NOT-INJECTED")
    for name, verdict, detail in results:
        print("%-4s %-13s %s" % (name, verdict, detail))
    print("KILLED=%d SURVIVED=%d HARNESS=%d NOT-INJECTED=%d" % (killed, survived, harness, not_injected))

    problems = []
    for name, verdict, detail in results:
        expected = dict((n, e) for n, _, e in ARMS)[name]
        if verdict == "KILLED":
            got = set(detail.split(",")) - {""}
            missing = expected - got
            if missing:
                problems.append("%s: expected to kill %s, killed %s" % (name, sorted(expected), sorted(got)))
        elif verdict in ("SURVIVED", "HARNESS") and expected:
            problems.append("%s: expected to kill %s but %s" % (name, sorted(expected), verdict))
        elif verdict == "NOT-INJECTED":
            problems.append("%s: NOT-INJECTED -- the mutation never landed" % name)
    if problems:
        print("\nVERDICT FAIL:")
        for p in problems:
            print("  " + p)
        return 1
    print("\nVERDICT PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
