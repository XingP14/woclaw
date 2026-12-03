/**
 * R561 — the MULTI-ACCOUNT plane: the plugin ships one account-shaped API and
 * ONE runtime instance behind it.
 *
 * ── The question ───────────────────────────────────────────────────────────
 * This repository has 60+ rounds that audited the HUB. R556 audited the
 * protocol roster. R549 audited the REST auth boundary. R553 the revocation
 * plane. R547 the MCP bridge's wire contract.
 *
 * None of them looked at the OTHER half of the product: the OpenClaw channel
 * PLUGIN, which is the surface an OpenClaw host actually calls. The plugin
 * exposes a full account API — `listAccountIds`, `resolveAccount`,
 * `inspectAccount`, `applyAccountConfig`, `afterAccountConfigWritten`,
 * `destroyAccount` — and the OpenClaw SDK calls every one of them (measured
 * against the installed SDK, `plugin/node_modules/openclaw`).
 *
 * The plugin's account API and its runtime are two DIFFERENT shapes:
 *
 *   - the account API is a SET (listAccountIds returns N ids);
 *   - the runtime is a SINGLETON (`export const channelInstance = new
 *     WoClawChannelInstance()`, `plugin/src/channel.ts:361`).
 *
 * A set-shaped API over a singleton runtime is a defect waiting for a host.
 * This round measures it.
 *
 * ── F1  THE SINGLETON IS A SINGLETON: a second account's config write
 *        KILLS the first account's live socket. ─────────────────────────────
 * `afterAccountConfigWritten` → `channelInstance.initialize(account, …)`
 * (`plugin/src/channel.ts:447`). `initialize` closes the existing socket
 * before opening the new one (`channel.ts:158-162`:
 *
 *     if (this.ws) { this.ws.close(1000, 'Reconnecting'); this.ws = null; }
 *
 * So configuring account B tears down account A's connection. Measured: two
 * `afterAccountConfigWritten` calls for two accounts ⇒ 2 sockets opened, and
 * the FIRST socket received `close(1000, 'Reconnecting')`.
 *
 * ── F2  THE TOPIC SET IS NEVER RESET: account B joins account A's topics. ──
 * `initialize` UNIONS the new account's `autoJoin`/`topics` into
 * `this.topics` (`channel.ts:165-169`) and never removes the previous
 * account's entries — `this.topics` is a field on the singleton. Measured:
 * after alpha (`autoJoin: ['topicA']`) then beta (`autoJoin: ['topicB']`),
 * beta's socket sends `join topicA` AND `join topicB`. ⇒ **account B is
 * subscribed to account A's topics**, and A's topics are joined on A's hub —
 * which for a multi-hub deployment means B's traffic goes to A's hub.
 *
 * ── F3  `destroyAccount` IS ACCOUNT-BLIND: it shuts down whichever
 *        connection is live, not the account it was asked to destroy. ───────
 * `destroyAccount()` (`channel.ts:451-453`) takes NO accountId and calls
 * `channelInstance.shutdown()`, which closes the one live socket. Measured:
 * destroying alpha while beta is live closes BETA's socket.
 *
 * There is a SECOND, sharper form of the same fact. The plugin's OWN type
 * contract declares the account-scoped signature
 * (`src/plugin-types.d.ts:63`):
 *     destroyAccount?(params: { cfg: any; accountId: string; runtime: RuntimeEnv }): void | Promise<void>;
 * and the implementation takes NO parameters at all. So the account
 * IDENTITY the contract promises is not merely ignored — it is not received.
 * A host that calls `destroyAccount({cfg, accountId, runtime})` gets the
 * accountId dropped on the floor, and the wrong connection closed.
 *
 * HONEST LIMIT on F3: as measured against the INSTALLED SDK, `destroyAccount`
 * is NOT among the setup hooks the SDK invokes — the SDK reads
 * `setup.applyAccountConfig`, `setup.resolveAccountId`, `setup.validateInput`
 * and `setup.afterAccountConfigWritten` (and never `setup.destroyAccount`;
 * grep over `node_modules/openclaw/dist` finds zero call sites). So F3 is a
 * defect in the plugin's OWN declared contract and in any host that honours
 * it, not a defect reachable through the SDK as shipped. Arm C is therefore
 * scoped to the plugin's declared contract, and the suite says so.
 *
 * ── F4  STARTUP CONNECTS ZERO ACCOUNTS (or the wrong one). ────────────────
 * The startup path is `register`/`setChannelRuntime` → `initWoclaw`
 * (`plugin/src/index.ts:19-51`), which resolves ONE config object and calls
 * `channelInstance.initialize(cfg, …)` — ONCE. Measured with a config
 * holding THREE accounts: exactly ONE socket is opened, and its URL is the
 * TOP-LEVEL fallback (`ws://toplevel:9999?agentId=toplevel-agent`), not any
 * account. With an accounts-only config (no top-level fields), the single
 * socket is `ws://vm153:8082?agentId=openclaw-us-vps4&token=WoClaw2026` —
 * i.e. the hard-coded PRODUCTION default, because `resolveAccount`'s
 * fallbacks chain to it (`channel.ts:378-381`).
 *
 * ⇒ **N accounts ⇒ 1 socket, and not necessarily to any of them.**
 *
 * ── F5  THE ACCOUNT SHAPE IS NOT THE SDK'S SHAPE. ──────────────────────────
 * This is the ROOT CAUSE of F4 and it is a REGRESSION with a dated culprit.
 *
 * The OpenClaw SDK's own account convention is `cfg.channels.<key>.accounts`:
 *   - `account-helpers-DihevCTm.js:31`:
 *       `const accounts = (cfg.channels?.[channelKey])?.accounts;`
 *   - `accounts-CH8CDXJ9.js:24` (discord): `resolveAccountEntry(cfg.channels?.discord?.accounts, accountId)`
 *   - `setup-helpers-CPWoWqOy.js:295-298`: the SDK's own account-promotion
 *     helper reads `params.cfg.channels?.[params.channelKey]` and
 *     `base.accounts`.
 * Every bundled channel follows it. The SDK passes the WHOLE config to the
 * account adapters (`channels-cli-DuQJXwFp.js:40-41`:
 * `plugin.config.listAccountIds(cfg)` / `plugin.config.resolveAccount(cfg, accountId)`),
 * so the adapter is the one that must reach into `cfg.channels.woclaw`.
 *
 * The plugin instead reads `cfg.accounts` — the TOP-LEVEL key. Commit
 * `f484497` ("refactor(channel): type config/setup adapters with
 * WoClawPluginConfig/…", 2026-06-28) is where the shape changed; its diff
 * removes exactly:
 *     -  const accounts = cfg?.channels?.['woclaw']?.accounts;
 *     +  const accounts = cfg?.accounts;
 *     -  const section = cfg?.channels?.['woclaw'];
 *     -  const account = section?.accounts?.[accId] ?? {};
 *     +  const account = cfg?.accounts?.[accId];
 *     -  config.channels['woclaw'].accounts[accountId] = { … }
 *     +  config.accounts[accountId] = { … }
 *     -  const channelsCfg = cfg?.channels?.['woclaw'];
 *     -  const effectiveCfg = channelsCfg || pluginCfg || {};
 *     +  const effectiveCfg = cfg ?? {};
 *
 * Measured consequences:
 *   - `listAccountIds({channels:{woclaw:{accounts:{alpha,beta}}}})` ⇒
 *     `['default']` — the SDK's shape is INVISIBLE to the plugin.
 *   - `resolveAccount(sdkShape, 'alpha')` ⇒ the DEFAULT fallback
 *     (`ws://localhost:8080`, empty agentId/token), not alpha's values.
 *   - `applyAccountConfig` on the SDK's shape WRITES `cfg.accounts` — a
 *     TOP-LEVEL key — and does NOT touch `cfg.channels.woclaw.accounts`.
 *
 * ⇒ **the plugin writes an account the SDK will never read back, and reads
 * an account shape the SDK never writes.** The account feature is inert
 * against a real host.
 *
 * ── F6  THE MANIFEST DECLARES A CONFIG SHAPE THAT CANNOT HOLD AN ACCOUNT. ──
 * `plugin/openclaw.plugin.json` has
 * `configSchema: { type: 'object', additionalProperties: false, properties:
 * {enabled, hubUrl, agentId, token, autoJoin, topics} }` — `accounts` is NOT
 * declared, and `additionalProperties: false` forbids it. Meanwhile
 * `applyAccountConfig` writes `accounts`. The SDK's own multi-account
 * schema builder adds the catchall
 * (`config-schema-CFVaMM-z.js`:
 * `buildCatchallMultiAccountChannelSchema` → `accounts: object({}).catchall(accountSchema).optional()`)
 * — the plugin's manifest never did.
 *
 * ── F7  THE TOPIC SET AND THE SOCKET SET ARE THE SAME SINGLETON, so F1 and
 *        F2 are ONE defect with two symptoms. ───────────────────────────────
 * The `channelInstance` singleton holds `ws`, `topics`, `configSignature`,
 * `pendingMemoryReads`. There is no per-account map anywhere. The account
 * API is per-account; the state is global.
 *
 * ── What is pinned here ───────────────────────────────────────────────────
 * This is a DISCLOSURE-style suite (defect-presence gate): green today, RED
 * when the multi-account plane is repaired. It does NOT decide the repair —
 * that is father-gated (see the commit body): the plausible shapes are
 *   (a) a per-account `Map<accountId, WoClawChannelInstance>`;
 *   (b) refuse multi-account (one account per plugin) and make the API say so;
 *   (c) keep the singleton but make the API single-account-shaped.
 * Each is a behaviour decision about what the plugin claims to support.
 *
 * Every arm drives the PRODUCTION plugin object (`woclawChannelPlugin`) with
 * the PRODUCTION `ws` mocked at the module boundary — the same seam the
 * repository's existing `channel-runtime.test.ts` uses — and asserts CURRENT
 * behaviour, so the suite is GREEN at HEAD.
 *
 * ── WHY EACH ARM GETS A FRESH MODULE ──────────────────────────────────────
 * `WoClawChannelInstance` is not exported as a class, so the singleton is the
 * only handle and its state (`ws`, `topics`) survives across arms — the
 * repository's own `channel-runtime.test.ts` documents the same constraint
 * and solves it with `vi.resetModules()` + a fresh `import()`. Without that
 * seam the FIRST draft of arm B' (a single account joins exactly its own
 * topics) FAILED with `['topicA','topicB']` — the previous arm's `topicB` was
 * still in the singleton's topic set. That failure is not a bug in the arm;
 * it is F2/F7 measured across a test boundary, and it is the reason every arm
 * here reloads the module.
 *
 * Arms with an explicit ROLE, because the mutation matrix reads roles:
 *   A    F1 — account B's config write closes account A's socket
 *   A'   NEGATIVE CONTROL — the same adapter on ONE account opens exactly
 *        ONE socket and closes NONE (so A is about the SECOND account)
 *   B    F2 — account B joins account A's topics (the topic set is not reset)
 *   B'   NEGATIVE CONTROL — a single account joins exactly its own topics
 *   C    F3 — `destroyAccount` closes the OTHER account's live socket
 *   C'   NEGATIVE CONTROL — `destroyAccount` with nothing live is a no-op
 *   D    F4 — N accounts at startup ⇒ exactly ONE socket, and it is not an
 *        account's socket
 *   E    F5 — the SDK's account shape (`cfg.channels.woclaw.accounts`) is
 *        invisible to the plugin's adapters, and `applyAccountConfig` writes
 *        a shape the SDK does not read
 *   E'   NEGATIVE CONTROL — the plugin's OWN shape (`cfg.accounts`) IS visible
 *        (so E is a shape mismatch, not a broken reader)
 *   F    F6 — the manifest's schema forbids the key the plugin writes
 *   G    F7 — the plugin exports ONE instance and no per-account map
 *
 * ── Scope and honest limits ───────────────────────────────────────────────
 *   - This suite measures the LOCAL plugin against the INSTALLED SDK's
 *     conventions (read out of `plugin/node_modules/openclaw/dist`). It does
 *     not assert anything about a running OpenClaw host's network behaviour.
 *   - The `ws` mock is the repository's existing seam; no socket is opened.
 *   - No production code is modified. `git diff --stat -- plugin/src` is empty.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const h = vi.hoisted(() => {
  const instances: any[] = [];
  return { instances };
});

vi.mock('ws', () => {
  class MockWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = 1;
    sent: string[] = [];
    closeCalls: Array<[number, string]> = [];
    pongCalls = 0;
    on: (event: string, cb: () => void) => void;
    onopen: (() => void) | null = null;
    private handlers: Record<string, () => void> = {};

    constructor(public url: string) {
      h.instances.push(this);
      this.on = (event: string, cb: () => void) => {
        this.handlers[event] = cb;
        return this as any;
      };
    }
    send(data: string): void { this.sent.push(data); }
    close(code?: number, reason?: string): void {
      this.closeCalls.push([code ?? 1000, reason ?? '']);
      this.readyState = 3;
    }
    ping(): void {}
    pong(): void { this.pongCalls++; }
    /** Fire the open handler the way the real socket would. */
    open(): void { this.onopen?.(); }
  }
  return { WebSocket: MockWebSocket, default: MockWebSocket };
});

const logger = { info() {}, warn() {}, error() {}, debug() {} };
const dispatch = () => {};

const ACCOUNTS = {
  alpha: { hubUrl: 'ws://hubA:1', agentId: 'agentA', token: 'tokA', autoJoin: ['topicA'] },
  beta: { hubUrl: 'ws://hubB:2', agentId: 'agentB', token: 'tokB', autoJoin: ['topicB'] },
};

/** The topics a socket was told to join, in order. */
function joinedTopics(sock: any): string[] {
  return sock.sent
    .map((s: string) => { try { return JSON.parse(s); } catch { return null; } })
    .filter((m: any) => m && m.type === 'join')
    .map((m: any) => m.topic);
}

describe('R561 — the multi-account plane: a set-shaped account API over a singleton runtime', () => {
  // A FRESH module per arm: the singleton's `ws`/`topics` state is global, so
  // an arm that inherits the previous arm's state measures the leak instead
  // of its own subject (see the header note).
  let plugin: any;
  let instance: any;

  beforeEach(async () => {
    h.instances.length = 0;
    vi.resetModules();
    const mod = await import('../src/channel.js');
    plugin = mod.woclawChannelPlugin;
    instance = mod.channelInstance;
  });

  afterEach(() => {
    try { instance?.shutdown(); } catch { /* already gone */ }
  });

  // ── A: the second account's config write closes the first account's socket ──
  it('A configuring account B closes account A\'s live socket (the runtime is one singleton)', () => {
    const cfg = { accounts: ACCOUNTS };

    plugin.setup.afterAccountConfigWritten({
      cfg: cfg as any, accountId: 'alpha', runtime: { dispatch, logger },
    });
    const alpha = h.instances[0];
    expect(h.instances).toHaveLength(1);
    expect(alpha.closeCalls).toEqual([]);

    plugin.setup.afterAccountConfigWritten({
      cfg: cfg as any, accountId: 'beta', runtime: { dispatch, logger },
    });
    const beta = h.instances[1];

    expect(h.instances).toHaveLength(2);
    // A's socket was closed by B's write.
    expect(alpha.closeCalls).toEqual([[1000, 'Reconnecting']]);
    expect(beta.closeCalls).toEqual([]);
  });

  // ── A': NEGATIVE CONTROL — one account opens one socket and closes none ──
  it('A\' NEGATIVE CONTROL one account opens exactly one socket and closes none', () => {
    plugin.setup.afterAccountConfigWritten({
      cfg: { accounts: { alpha: ACCOUNTS.alpha } } as any,
      accountId: 'alpha', runtime: { dispatch, logger },
    });

    expect(h.instances).toHaveLength(1);
    expect(h.instances[0].closeCalls).toEqual([]);
    expect(h.instances[0].url).toContain('agentId=agentA');
  });

  // ── B: the topic set is never reset, so B joins A's topics ───────────────
  it('B account B joins account A\'s topics (the singleton\'s topic set is never reset)', () => {
    const cfg = { accounts: ACCOUNTS };

    plugin.setup.afterAccountConfigWritten({
      cfg: cfg as any, accountId: 'alpha', runtime: { dispatch, logger },
    });
    plugin.setup.afterAccountConfigWritten({
      cfg: cfg as any, accountId: 'beta', runtime: { dispatch, logger },
    });

    const beta = h.instances[1];
    beta.open();
    const topics = joinedTopics(beta);

    // B joins its OWN topic ...
    expect(topics).toContain('topicB');
    // ... and A's, which it never configured.
    expect(topics).toContain('topicA');
  });

  // ── B': NEGATIVE CONTROL — a single account joins exactly its own topics ──
  it('B\' NEGATIVE CONTROL a single account joins exactly its own topics', () => {
    plugin.setup.afterAccountConfigWritten({
      cfg: { accounts: { alpha: ACCOUNTS.alpha } } as any,
      accountId: 'alpha', runtime: { dispatch, logger },
    });

    const alpha = h.instances[0];
    alpha.open();
    expect(joinedTopics(alpha)).toEqual(['topicA']);
  });

  // ── C: destroyAccount is account-blind ───────────────────────────────────
  it('C destroyAccount closes the OTHER account\'s live socket, and the type contract\'s accountId is not received', () => {
    const cfg = { accounts: ACCOUNTS };

    plugin.setup.afterAccountConfigWritten({
      cfg: cfg as any, accountId: 'alpha', runtime: { dispatch, logger },
    });
    plugin.setup.afterAccountConfigWritten({
      cfg: cfg as any, accountId: 'beta', runtime: { dispatch, logger },
    });
    const beta = h.instances[1];

    // The plugin's OWN declared contract is account-scoped:
    //   plugin-types.d.ts:63
    //     destroyAccount?(params: { cfg, accountId: string, runtime }): void | Promise<void>;
    // The host passes the account it wants destroyed …
    plugin.setup.destroyAccount({
      cfg: cfg as any, accountId: 'alpha', runtime: { dispatch, logger },
    } as any);

    // … and ALPHA's socket is not the one closed: BETA's is.
    expect(beta.closeCalls).toEqual([[1000, 'Agent shutting down']]);
    expect(beta.readyState).toBe(3);

    // The declared parameter list is the load-bearing part: the
    // implementation takes NO parameters, so the accountId never arrives.
    expect(plugin.setup.destroyAccount.length).toBe(0);
  });

  // ── C': NEGATIVE CONTROL — destroying with nothing live is a no-op ─────────
  it('C\' NEGATIVE CONTROL destroyAccount with no live connection opens and closes nothing', () => {
    expect(h.instances).toHaveLength(0);
    plugin.setup.destroyAccount();
    expect(h.instances).toHaveLength(0);
  });

  // ── D: startup connects ONE socket, and not to an account ────────────────
  it('D startup with THREE accounts opens ONE socket, and it is not an account\'s socket', () => {
    const cfg = {
      hubUrl: 'ws://toplevel:9999',
      agentId: 'toplevel-agent',
      token: 'toplevel-token',
      accounts: {
        alpha: ACCOUNTS.alpha,
        beta: ACCOUNTS.beta,
        gamma: { hubUrl: 'ws://hubG:3', agentId: 'agentG', token: 'tokG', autoJoin: ['topicG'] },
      },
    };

    plugin.register({
      cfg: cfg as any, logger, runtime: { dispatch },
    });

    // Three accounts configured …
    expect(Object.keys(cfg.accounts)).toHaveLength(3);
    // … but exactly ONE socket.
    expect(h.instances).toHaveLength(1);
    // … and it is the TOP-LEVEL fallback, not any account's hub/agent/token.
    expect(h.instances[0].url).toContain('ws://toplevel:9999');
    expect(h.instances[0].url).toContain('agentId=toplevel-agent');
    expect(h.instances[0].url).not.toContain('agentA');
    expect(h.instances[0].url).not.toContain('agentB');
    expect(h.instances[0].url).not.toContain('agentG');
  });

  // ── E: the SDK's account shape is invisible to the plugin ────────────────
  it('E the SDK\'s account shape (cfg.channels.woclaw.accounts) is invisible to the plugin\'s adapters', () => {
    // The SDK's OWN convention, read out of the installed SDK:
    //   account-helpers-DihevCTm.js:31
    //     const accounts = (cfg.channels?.[channelKey])?.accounts;
    const sdkShape = {
      channels: {
        woclaw: {
          accounts: {
            alpha: { hubUrl: 'ws://hubA:1', agentId: 'agentA', token: 'tokA' },
            beta: { hubUrl: 'ws://hubB:2', agentId: 'agentB', token: 'tokB' },
          },
        },
      },
    };

    // The plugin's adapters see ONE account, and it is not alpha or beta.
    expect(plugin.config.listAccountIds(sdkShape as any)).toEqual(['default']);

    const resolved = plugin.config.resolveAccount(sdkShape as any, 'alpha');
    expect(resolved.hubUrl).not.toBe('ws://hubA:1');
    expect(resolved.agentId).not.toBe('agentA');
    expect(resolved.token).not.toBe('tokA');

    // And `applyAccountConfig` on the SDK's shape writes a TOP-LEVEL key the
    // SDK never reads — the section the SDK reads is left untouched.
    const written = plugin.setup.applyAccountConfig({
      cfg: sdkShape as any,
      accountId: 'gamma',
      input: { hubUrl: 'ws://hubG:3', agentId: 'agentG', token: 'tokG' } as any,
    }) as any;

    expect((written.channels?.woclaw as any)?.accounts?.gamma).toBeUndefined();
    expect(written.accounts?.gamma).toBeDefined();
    // The SDK's own convention path is untouched by the write.
    expect((written.channels?.woclaw as any)?.accounts?.alpha).toBeDefined();
  });

  // ── E': NEGATIVE CONTROL — the plugin's OWN shape IS visible ──────────────
  it('E\' NEGATIVE CONTROL the plugin\'s own shape (cfg.accounts) IS visible to its adapters', () => {
    const pluginShape = { accounts: { alpha: ACCOUNTS.alpha } };

    expect(plugin.config.listAccountIds(pluginShape as any)).toEqual(['alpha']);
    const resolved = plugin.config.resolveAccount(pluginShape as any, 'alpha');
    expect(resolved.hubUrl).toBe('ws://hubA:1');
    expect(resolved.agentId).toBe('agentA');
    expect(resolved.token).toBe('tokA');
  });

  // ── F: the manifest's schema forbids the key the plugin writes ────────────
  it('F the manifest\'s configSchema forbids the `accounts` key the plugin writes', () => {
    const manifest = JSON.parse(
      readFileSync(fileURLToPath(new URL('../openclaw.plugin.json', import.meta.url)), 'utf8'),
    );
    const schema = manifest.configSchema;

    // `accounts` is not declared …
    expect(schema.properties).not.toHaveProperty('accounts');
    // … and the schema is closed, so it is REJECTED, not merely undeclared.
    expect(schema.additionalProperties).toBe(false);

    // The plugin's own write path produces exactly that key.
    const written = plugin.setup.applyAccountConfig({
      cfg: {} as any, accountId: 'gamma',
      input: { hubUrl: 'ws://hubG:3', agentId: 'agentG', token: 'tokG' } as any,
    }) as any;
    expect(written.accounts).toBeDefined();
  });

  // ── G: one instance, no per-account map ──────────────────────────────────
  it('G the plugin exports ONE channel instance, exposes no per-account registry, and the instance has ONE socket slot', async () => {
    // (1) The module's EXPORTS: exactly one channel instance, and no
    // exported Map/registry that could hold per-account state.
    const mod = await import('../src/channel.js');
    expect(instance).toBeDefined();
    expect(mod.channelInstance).toBe(instance);

    const exportedMaps = Object.entries(mod).filter(([, v]) => v instanceof Map);
    expect(exportedMaps.map(([k]) => k)).toEqual([]);

    // (2) The instance's socket slots. Counted by SHAPE, never by field
    // name: a socket-like value is one that carries a numeric `readyState`.
    //
    // ⭐ WHY SHAPE AND NOT NAME: the first draft of this arm asserted
    // `Object.keys(instance)` equals `['ws', …]` — a list of field NAMES.
    // That made the arm fire on a pure RENAME of an unrelated private field
    // (matrix arm M5), which is not a defect at all: the arm was pinned to
    // the implementation's spelling rather than to the property it claims.
    // The claim here is "there is exactly ONE place a socket can live", and a
    // socket has a `readyState` — so the shape is the right thing to count.
    const socketSlots = (o: any): string[] =>
      Object.keys(o).filter((k) => {
        const v = o[k];
        return v && typeof v === 'object' && typeof v.readyState === 'number';
      });

    expect(socketSlots(instance)).toEqual([]);   // nothing connected yet

    plugin.setup.afterAccountConfigWritten({
      cfg: { accounts: { alpha: ACCOUNTS.alpha } } as any,
      accountId: 'alpha', runtime: { dispatch, logger },
    });

    // Exactly ONE socket slot, even though a socket is now live.
    expect(socketSlots(instance)).toHaveLength(1);
  });
});
