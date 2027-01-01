# dsh-zen

Status: Implementation
Owner: 148x
Repository: https://github.com/148x/dsh-zen
Working codebase: `/home/akash/Projects/deepseek-harness` (clone of https://github.com/deepseek-ai/deepseek-harness, baseline `c66d0951`)
Reference codebase: `/home/akash/Projects/LarpCode` (clone of https://github.com/Tazmyan/LarpCode, baseline `8b1f3a5`)
License: MIT

## 1. Goal

Bring LarpCode's free-model providers, app-scoped egress modes, exit
rotation, and automatic limit recovery directly into DeepSeek Harness (DSH).
DSH is the product and the working codebase. LarpCode is the behavioral
reference.

The result must remain normal DSH: Web UI, headless/CLI, ACP, and SDK entry
modes keep working, existing providers and model adapters stay usable, and
tools, MCP servers, plugins, sessions, persistence, profiles, and settings are
unchanged for traffic outside the managed free-model routes. The goal is
universal DSH compatibility plus managed free models, not a reduced fork.

Success criteria:

- DSH exposes OpenCode Zen free models and Kilo Free through normal DSH model
  catalogs, selection, streaming, tools, reasoning, usage, cancellation, and
  retry behavior.
- Anonymous access works without an API key where the provider allows it.
- Three explicit egress modes exist: `direct`, `warp`, and `tor`.
- `direct` uses the normal DSH connection.
- `warp` routes managed free-model traffic through an app-owned WARP tunnel,
  except loopback and private/LAN destinations. Ambient `NO_PROXY` entries do
  not bypass WARP. Other DSH traffic and other applications keep their normal
  connection.
- `tor` routes only `opencode.ai` and `*.opencode.ai` through an app-owned Tor
  process. Other managed traffic is direct under Tor.
- WARP and Tor setup, readiness, and rotation are verified by real exit
  evidence, not only local process state.
- Selected tunnel failures fail closed. Managed requests never silently fall
  back to direct when WARP or Tor is selected.
- Free-limit responses trigger bounded reset, rotation, verification, and
  session recovery without restarting DSH.
- Rotation cap, history, burned identities, and per-IP usage survive restarts.
- Normal DSH providers, tools, MCP, plugins, and profiles continue to work.

This is not a guarantee of "unlimited" access. Per-IP limits can reset, but
account-bound, session-bound, or fingerprint-bound limits may not. Provider
terms still apply.

## 2. Source references

### 2.1 DeepSeek Harness (working codebase)

- Repository: https://github.com/deepseek-ai/deepseek-harness
- Local clone: `/home/akash/Projects/deepseek-harness`
- License: MIT
- Architecture: everything-is-a-plugin on Cordis. Profiles compose bundles
  and patch files. Model providers register adapters on `ctx.llm`; model
  requests stream through `ctx.llm.stream()` with a provider-neutral chunk
  protocol. `dsh-llm-retry` handles failed-step retry at the agent-loop
  extension point.
- Entry modes: Web UI, headless/CLI, ACP, TypeScript SDK, Python SDK, Desktop.
- Existing model packages include `dsh-llm`, `dsh-llm-deepseek`,
  `dsh-llm-deepseek-api-key`, `dsh-llm-deepseek-account`, and
  `dsh-llm-pi-ai`. The pi-ai adapter already exposes configurable
  `openai-completions` style provider rows with custom `baseURL`, `headers`,
  models, discovery, reasoning, images, and retry policy.
- DSH conventions that this work must follow are in `AGENTS.md`,
  `docs/architecture.md`, `docs/core-guidelines/`, and
  `docs/defensive-patterns/`.

### 2.2 LarpCode (behavioral reference)

- Repository: https://github.com/Tazmyan/LarpCode
- Local clone: `/home/akash/Projects/LarpCode`
- Network contract: `docs/network.md`
- Router: `packages/util/src/larpcode-egress-router.ts`
- Egress state and history:
  `packages/util/src/larpcode-egress-state.ts`,
  `packages/util/src/larpcode-egress-history.ts`,
  `packages/util/src/larpcode-egress-identity.ts`,
  `packages/util/src/larpcode-rotation-limit.ts`
- Egress service: `packages/core/src/larpcode-egress-service.ts`
- Supervisor: `packages/util/src/larpcode-egress-supervisor.ts`
- WARP: `packages/util/src/larpcode-warp.ts`,
  `packages/util/src/larpcode-warp-pool.ts`,
  `packages/util/src/larpcode-masque.ts`,
  `packages/util/src/larpcode-egress-route.ts`
- Tor: `packages/core/src/larpcode-tor.ts`
- Dependencies: `packages/util/src/larpcode-egress-manifest.ts`,
  `packages/util/src/larpcode-dependencies.ts`,
  `packages/util/src/larpcode-deps-install.ts`
- Rotation and recovery: `packages/core/src/plugin/larpcode-auto-rotate.ts`,
  `packages/core/src/larpcode-limit-state.ts`,
  `packages/core/src/larpcode-usage-reset.ts`
- Providers: `packages/core/src/plugin/provider/opencode.ts`,
  `packages/core/src/plugin/provider/larpcode.ts`
- Request identity: `packages/core/src/plugin/larpcode-egress-identity.ts`
- Tests: `packages/core/test/larpcode-egress-service.test.ts`,
  `packages/core/test/larpcode-auto-rotate-reset.test.ts`,
  `packages/core/test/larpcode-auto-rotate-resume.test.ts`,
  `packages/util/test/larpcode-egress-router.test.ts`,
  `packages/util/test/larpcode-warp.test.ts`,
  `packages/core/test/larpcode-tor.test.ts`
- License: MIT (`LICENSE`, `THIRD_PARTY_NOTICES.md`)

### 2.3 LarpCode network contract to preserve

| Route | What managed dsh-zen provider traffic does |
| --- | --- |
| Direct | Uses the normal DSH connection. Default. |
| WARP | All managed dsh-zen provider requests use WARP, except loopback and private/LAN hosts. Ambient `NO_PROXY` entries do not bypass WARP; use Direct for host-level bypasses. Other DSH traffic and other apps are unaffected. |
| Tor | Only `opencode.ai` and `*.opencode.ai` requests use Tor. Other managed dsh-zen traffic is direct. Other DSH traffic and other apps are unaffected. |

Routing invariants:

- Match hostnames before DNS so remote proxies resolve names.
- Handle loopback, private/LAN, and explicit direct rules first.
- If the selected tunnel is not ready or fails verification, fail closed with
  a typed error before dispatch. Never fall back to direct.
- Use an always-on loopback gateway that dials the live active egress per
  request, so rotation does not restart DSH.
- Tunnel children run under a supervisor that owns and reaps them, with all
  `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` variants removed from
  child environments.
- Local listeners bind only `127.0.0.1` with random per-start credentials.
- Do not change system proxy settings or install a TUN device.

### 2.4 LarpCode features to port

- **WARP**: app-owned userspace tunnel. Default MASQUE via `usque`, optional
  WireGuard via `wireproxy` + `wgcf`; no silent protocol fallback. Managed
  helper downloads are pinned, SHA-256 verified, lock-protected, and stored
  under the user data directory without admin rights. Optional upstream proxy
  applies only to registration. Custom endpoint pool, last-good profile
  cache, registration lock, endpoint rotation, and rate-limit backoff.
  Verification uses Cloudflare trace (`warp=on|plus` plus exit IP) and
  wrong-route detection against a direct probe so another WARP client or VPN
  cannot share the exit unnoticed.
- **Tor**: app-owned Tor process with random loopback SOCKS/HTTP/control
  ports, cookie authentication, `ClientOnly 1`, `AvoidDiskWrites 1`, `0600`
  config. Optional bridges: `obfs4`, `snowflake`, `meek_lite`, `webtunnel`,
  `conjure`; resolve matching pluggable transport (`lyrebird` or
  `conjure-client`) and run `tor --verify-config` before start. Warm daemon is
  reused across Tor/WARP switches and stops on Direct, explicit stop, or exit.
  Verify exit with Cloudflare trace (fallback `api.ipify.org`).
- **Rotation**: manual and automatic rotation share a persisted cap of 30 per
  rolling hour across restarts. Rotation succeeds only on a real exit change.
  Report honest `rotated`, `same_ip`, `unverified`, `failed`, and `cancelled`
  outcomes. Burn identities by canonical form: IPv4 exact for 24 hours; IPv6
  `/64` until next UTC midnight plus 65 minutes. Keep last 100 rotations,
  burned IPs, and recent per-IP usage in locked, atomically written JSON.
- **WARP rotation**: rotate MASQUE device key or WireGuard account key with
  larger endpoint budget where available; restore the last-good profile on
  failure; reject same or burned identities.
- **Tor rotation**: cookie-authenticated control port or per-circuit SOCKS
  username (`IsolateSOCKSAuth`), wait for a new circuit/exit, exclude burned
  exits, verify the new exit IP, and retry a bounded number of times when the
  exit is unchanged.
- **Limit handling**: trigger only on responses from `opencode.ai` or
  `*.opencode.ai` with HTTP 429 or 403 and a free-limit body such as
  `FreeUsageLimitError`. Ignore unrelated quota errors such as `BudgetLimit`
  and `GoUsageLimitError`, probe sessions, and Direct mode.
- **Recovery wave**: reset local usage counters/state; burn current identity;
  rotate if enabled and tunnel is live/proven; bounded attempts (default 5,
  1 second apart); verify new exit; stop on clear success; recover the
  session by holding/retrying the refused request when DSH has a safe hook (or
  sending a synthetic invisible `continue` prompt otherwise). Enforce one
  wave at a time, 5 second cooldown, 120 waves per 10 minutes, 32
  participants, parent depth cap 16, and dedupe repeated limits from the same
  failed request. Never prompt probe sessions.
- **Identity and fingerprint refresh**: optional per-exit request identity
  rotation (OpenCode-shaped session and cache identifiers) and device/TLS
  profile refresh. Keep these configurable and off until live gateway tests
  prove they are safe in DSH.
- **Health and diagnostics**: 15-second tunnel watchdog, readiness checklist,
  route preview for a target URL, route-target probe, rotation history,
  burned IPs, per-IP usage, request log, safe error messages, and redacted
  diagnostic reports. Never log API keys, prompts, or full request bodies by
  default.
- **Timeouts**: configurable stream first-byte/idle timeout and local
  tool-wait timeout, mapping timeouts to provider timeout errors rather than
  leaving sessions spinning.

## 3. Architecture in DSH

### 3.1 Integration seams

DSH is PLUGIN-FIRST, so the feature belongs in DSH packages that mount like
normal DSH plugins, not in patches to the agent loop.

```text
+------------------------------- DeepSeek Harness -------------------------------+
| Existing DSH features (unchanged)                                             |
|  Web / CLI / ACP / SDK / Desktop, sessions, tools, MCP, plugins, other LLMs    |
+-------------------------------+-----------------------------------------------+
                                |
                                v
+----------------------------- dsh-zen plugin tree -----------------------------+
| LLM provider adapter(s) on ctx.llm                                             |
|  - opencode-zen route: anonymous/free catalog, streaming, reasoning, tools,    |
|    usage, abort, images, cancellation                                         |
|  - kilo-free route: keyless Kilo Free model                                    |
|  - points wire traffic at local egress gateway                                 |
|  - normal DSH model metadata, discovery, settings, retry policy                |
+-------------------------------+-----------------------------------------------+
                                |
                                v
+----------------------------- ctx Egress service -------------------------------+
| Local loopback gateway (127.0.0.1, random port + per-start auth token)         |
|  - OpenAI-compatible forwarding for managed providers                          |
|  - per-request route decision and fail-closed errors                           |
|  - identity header/session shaping and optional per-exit identity epochs       |
+-------------------+-----------------------------+---------------------------+
                    |                             |
                    v                             v
+-----------------------------+   +-------------------------------------------+
| Egress router               |   | Rotation / reset engine                   |
| - direct / warp / tor       |   | - limit detector on opencode.ai hosts     |
| - host match before DNS     |   | - burn, rotate, verify, bounded retries   |
| - fail closed when not ready|   | - persisted cap/history/burned/usage      |
| - dynamic per-request dial  |   | - DSH retry hook or invisible continue    |
+-------------+---------------+   +---------------------+---------------------+
              |                                         |
              v                                         v
+-----------------------------+   +-------------------------------------------+
| Tunnel supervisor           |   | WARP / Tor helpers                        |
| - owns child processes      |   | - usque / wireproxy + wgcf                |
| - strips proxy env          |   | - tor + control port + bridges/PT         |
| - reaps on DSH exit         |   | - trace and exit verification             |
| - per-start loopback creds  |   | - dependency manifest, SHA-256 install    |
+-----------------------------+   +-------------------------------------------+
```

### 3.2 DSH-native provider behavior

- Register provider routes through the normal `ctx.llm` adapter seam. Each
  route must implement standard model metadata, catalog listing/discovery,
  settings integration, streaming chunks, tool calls, reasoning deltas, token
  usage, cancellation, and error classification.
- Opencode Zen base URL defaults to `https://opencode.ai/zen/v1`. Fetch the
  model list from `/models`; include free models (declared zero price and/or
  official `-free` allowlist). Refresh lazily and in the background; keep the
  last-good catalog on failure. A small fallback list is allowed for offline
  startup.
- Kilo Free uses the keyless `kilo-auto/free` route with the same gateway and
  transport abstractions. Provider-specific headers and request fields stay in
  one transport module.
- Keep existing DSH providers (`deepseek`, pi-ai providers, etc.) registered
  and working. Only managed free-model routes enter the egress gateway by
  default. Optional global provider routing may be added later without
  changing normal DSH entry modes.
- Normal DSH model selection, profiles, retries, context compaction, token
  metering, attachments/images, session persistence, and UI remain intact.
- Preserve request-shape constraints required by opencode.ai (native fetch
  transport, official client identity, session/project/client headers) while
  keeping the provider implementation isolated and testable.

### 3.3 Egress service

Route order in the local gateway and router:

1. Loopback and private/LAN destinations: direct in all modes.
2. Explicit direct/bypass rules for Direct mode.
3. Tor mode: `opencode.ai` and `*.opencode.ai` use Tor; other hosts direct.
4. WARP mode: every external managed destination uses WARP. Ambient
   `NO_PROXY` does not bypass WARP.
5. Direct mode: normal DSH connection; ambient proxy environment may apply.

Tunnel lifecycle:

- One service per DSH host/profile, owned by a host-side Cordis service.
- Supervised children exit when the DSH parent exits; no detached daemons.
- WARP and Tor use ephemeral loopback listeners with random ports and
  credentials, so rotation swaps the live upstream without restarting DSH.
- Fail-closed typed error when the selected tunnel is not ready, unverified,
  unavailable, or unhealthy. Watchdog failures stop routing fail-closed.
- Direct mode stops owned tunnels and restores normal networking.

### 3.4 Rotation and recovery in DSH

Use DSH's native mechanisms where they exist:

- Hook a failed agent step via the DSH retry extension point when a request
  can be safely held and retried once after a verified new exit.
- If streaming or request ownership makes request-level retry unsafe, queue
  recovery through the session/agent mechanism and emit a hidden synthetic
  `continue` prompt after the failed request settles. Recovery prompts stay
  out of the visible transcript and are deduplicated per failed request.
- Keep the rotation engine independent of DSH internals behind a small
  interface so provider/session changes do not affect tunnel logic.

Persistence lives under the DSH profile data directory, for example
`$DSH_HOME/zen/` or the profile-scoped equivalent:

- `rotations.json` with lock file: rolling-hour rotation timestamps shared by
  manual and automatic rotation.
- `history.json`: last 100 rotations, burned identities, per-IP usage.
- Tunnel state, last-good WARP profile, dependency installs, and logs.
- Locked, atomic writes; corrupt or unreadable state fails loudly or recovers
  honestly without counting a failed rotation as success.

### 3.5 Configuration

Plugin config lives in DSH profile configuration (Cordis patch/config fields),
not a parallel settings file, while credentials and runtime state stay under
the DSH profile data directory. Proposed shape:

```yaml
dsh-zen:
  mode: direct
  opencodeZen:
    baseUrl: https://opencode.ai/zen/v1
    anonymous: true
    refreshMinutes: 5
    allowPaid: false
  kiloFree:
    enabled: true
  rotation:
    autoReset: true
    autoRotate: true
    autoContinue: true
    maxRotationsPerHour: 30
    maxAttemptsPerWave: 5
    retryDelayMs: 1000
    identityRotation: false
    fingerprintRotation: false
  warp:
    protocol: masque
    endpoints: []
    upstreamProxy: null
  tor:
    bridges: []
  timeouts:
    streamFirstByteMs: 90000
    streamIdleMs: 120000
    toolWaitMs: 600000
```

Config fields follow DSH conventions (validated schema, no hardcoded
deployment-varying tunables). Settings/UI surfaces follow DSH settings and
Web client plugin patterns; CLI/headless diagnostics use normal DSH command
entry points.

## 4. Agentic mapping flow

The work is split into parallel mapping passes followed by a dependency-ordered
implementation flow. Each pass records decisions in this repository and links
the exact DSH seams and LarpCode references.

```text
                 +--------------------------------------+
                 | M1 DSH provider + catalog seam       |
                 +------------------+-------------------+
                                    |
+-----------------------------------+-----------------------------------+
|                                   |                                   |
v                                   v                                   v
+----------------------+  +----------------------+  +----------------------+
| M2 DSH settings, UI, |  | M3 DSH retry/session |  | M4 Tunnel lifecycle  |
| profile, data-dir,   |  | recovery, streaming, |  | WARP/Tor/deps/       |
| packaging seams      |  | headers, timeouts    |  | supervisor/diagnostics|
+----------+-----------+  +----------+-----------+  +----------+-----------+
           |                         |                         |
           +-------------------------+-------------------------+
                                     |
                                     v
                 +--------------------------------------+
                 | M5 Rotation/state/persistence contract|
                 +------------------+-------------------+
                                    |
                                    v
                 +--------------------------------------+
                 | Implementation waves                 |
                 | W1 packages + LLM provider           |
                 | W2 egress gateway + router           |
                 | W3 WARP + Tor tunnels + supervisor   |
                 | W4 rotation + recovery + persistence |
                 | W5 settings/UI/CLI + diagnostics     |
                 | W6 compatibility + hardening/tests   |
                 +--------------------------------------+
```

Mapping rules:

- Map DSH seams before editing. Prefer existing seams and packages over new
  forks or core edits.
- Port LarpCode behavior into DSH-owned packages with attribution and MIT
  notices for copied or adapted code.
- Keep changes reversible and standard DSH plugins where possible. Any change
  to an existing DSH package must preserve its documented contracts and tests.
- Record package boundaries, exported types, and events before
  implementation. Do not couple rotation logic to DSH session internals.
- Use subagents/worktrees for independent map and implementation workstreams;
  integrate through small typed interfaces.

## 5. Proposed repository layout inside DSH

Exact package names follow DSH conventions after M1-M5 mapping. Target
layout inside the working DSH clone:

```text
packages/
  llm/
    llm-opencode-free/          # provider routes + catalog + transport
      src/
        index.ts                # Cordis adapter registration
        catalog.ts              # Zen model discovery/filter/cache
        transport.ts            # wire request/headers/SSE/errors
        adapter.ts              # DSH llm adapter + model metadata
  network/ (or egress/)         # new DSH network packages
    egress/                     # router + state + gateway + service
      src/
        router.ts
        gateway.ts
        service.ts
        state.ts
        diagnostics.ts
    tunnel/                     # supervisor + WARP/Tor providers
      src/
        supervisor.ts
        warp.ts
        warp-pool.ts
        masque.ts
        tor.ts
        tor-bridges.ts
        manifest.ts
        deps-install.ts
    rotation/                   # limit detect + wave + history + cap
      src/
        detect.ts
        engine.ts
        wave.ts
        history.ts
        state.ts
```

Web UI/settings contributions, CLI commands, and tests live with the DSH
packages that own those seams. `dsh-zen/docs/` keeps design, references, and
third-party notices; implementation lands in the DSH working clone.

## 6. Milestones

### Phase 0: Baseline and mapping

- [x] Clone DSH and LarpCode references.
- [x] Rewrite project plan around DSH as working codebase.
- [ ] Complete M1-M5 mapping notes with exact DSH seams, files, and tests.
- [ ] Confirm package names, workspace wiring, and DSH build/test commands.
- [ ] Add third-party notices for LarpCode-derived code and tunnel helper
      binaries.

### Phase 1: DSH free providers

- [ ] Implement `opencode-zen` provider route on `ctx.llm`.
- [ ] Implement anonymous catalog discovery, free filtering, cache, and
      fallback list.
- [ ] Implement streaming SSE, reasoning deltas, tool calls, usage,
      cancellation, images, and typed failures.
- [ ] Implement Kilo Free keyless provider route.
- [ ] Verify against DSH Web UI and headless profiles; keep existing
      providers and models working.

### Phase 2: Egress gateway and router

- [ ] Implement pure route decision and hostname matcher.
- [ ] Implement local loopback gateway with per-start auth token and dynamic
      upstream dialing.
- [ ] Implement Direct, WARP, and Tor routing rules, including fail-closed
      errors.
- [ ] Implement host supervisor and proxy-env-stripped child lifecycle.
- [ ] Add settings, readiness, probe, and status surfaces using DSH patterns.

### Phase 3: WARP and Tor tunnels

- [ ] Implement pinned dependency manifest, verification, locking, and
      managed installs without admin rights.
- [ ] Implement WARP MASQUE setup/verify/rotate and optional WireGuard path.
- [ ] Implement endpoint pool, registration lock/backoff, last-good profile,
      upstream proxy option, and wrong-route detection.
- [ ] Implement Tor setup/verify, cookie auth, ports, config, bridges, and
      pluggable transports.
- [ ] Implement watchdogs, health checks, and clean shutdown.

### Phase 4: Rotation and recovery

- [ ] Implement free-limit detector for opencode.ai hosts.
- [ ] Implement identity burn rules and persistent cap/history/usage state
      with locks and atomic writes.
- [ ] Implement WARP and Tor rotation methods with real-exit verification and
      honest outcomes.
- [ ] Implement recovery wave, DSH retry integration or invisible continue,
      wave limits, dedupe, and probe-session exclusion.
- [ ] Implement optional identity and fingerprint rotation behind config.

### Phase 5: Diagnostics and DSH UX

- [ ] Add DSH settings UI/CLI for mode, route preview, readiness, probe,
      rotate, stop/start, history, burned IPs, usage, and log.
- [ ] Add safe diagnostics and error messages; redact secrets/content.
- [ ] Add timeouts and provider timeout mapping.
- [ ] Verify all DSH entry modes and normal features remain compatible.

### Phase 6: Hardening and packaging

- [ ] Unit/integration tests for routes, fail-closed behavior, rotation cap,
      burn expiry, detectors, provider streaming, tunnel lifecycle, recovery.
- [ ] Process-cleanup tests: no tunnel children left after DSH exits.
- [ ] Live manual checks for real WARP and Tor exits.
- [ ] Confirm other DSH traffic and other apps stay on normal connection.
- [ ] Package plugin/bundle and document configuration and troubleshooting.

## 7. Test plan

Unit tests:

- Route table for Direct, WARP, Tor; loopback/private/LAN always direct;
  ambient `NO_PROXY` ignored under WARP; Tor only matches opencode.ai and
  subdomains; fail-closed on not-ready tunnels.
- Provider catalog filtering, cache fallback, SSE parsing, reasoning, tool
  calls, usage, cancellation, image capability rejection.
- Rotation cap shared across concurrent callers and restarts; burn expiry for
  IPv4 and IPv6 `/64`; detector cases (`FreeUsageLimitError`, `BudgetLimit`,
  `GoUsageLimitError`, random 429, non-opencode hosts, Direct mode).
- Recovery wave cooldown/dedupe/participant/parent-depth limits.

Integration tests:

- Mock Zen and Kilo endpoints returning streaming chat, tool call, and limits.
- Mock WARP/Tor helpers with fake exit traces; wrong-route detection.
- Rotation changes the gateway's upstream connection without restarting DSH.
- DSH failed-step retry or hidden continue recovery path.
- Sidecar/supervisor teardown leaves no tunnel processes.
- Existing DSH provider/model/tool/MCP flows still pass.

Manual checks:

- Real `usque`/`wireproxy` WARP and Tor environments.
- Verify Cloudflare trace (`warp=on|plus`) and Tor exit evidence.
- Confirm other apps and normal DSH traffic keep the direct connection.

## 8. Risks and constraints

- **Provider terms**: rotating exits to reset free-tier quotas may violate
  provider terms. Users accept that risk. Do not ship credential sharing or
  bypass paid account controls.
- **Not always effective**: per-account, session, or fingerprint limits may
  persist across IP changes.
- **Free models are not private**: free pools may log prompts. Default logs
  must avoid content; warn users not to send secrets.
- **Free models change**: catalog and behavior may change without notice.
  Keep the transport module isolated and refresh lazily.
- **DSH API churn**: DSH is pre-stable. Keep core tunnel/rotation logic
  independent of DSH internals and use documented extension seams.
- **Network variability**: Tor can be blocked; WARP registration can rate
  limit. Expose clear diagnostics and never silently downgrade security.
- **Licensing**: DSH, LarpCode, and Arcode references are MIT. Keep notices
  for copied or adapted code and third-party tunnel binaries.
- **Compatibility**: any change to DSH core must preserve normal entry modes,
  providers, sessions, tools, MCP, plugins, and persistence tests.

## 9. Open questions for mapping

1. Which DSH package seam is best for a multi-route custom LLM adapter:
   extend `dsh-llm-pi-ai` provider rows or add a dedicated `ctx.llm` adapter?
2. How should the plugin own a host-side egress service across Web, headless,
   ACP, SDK, and Desktop profiles?
3. Where should profile-scoped runtime state live and how is it shared between
   host services and workers?
4. What is the safest DSH request-level retry hook for a streaming free-limit
   failure, and when must recovery fall back to a hidden continue prompt?
5. How do DSH settings/Web client plugins register a network settings page
   and CLI diagnostics without breaking normal profiles?
6. Which LarpCode modules can be copied with minimal adaptation versus
   rewritten against DSH's typed service seams?

## 10. References

- DeepSeek Harness: https://github.com/deepseek-ai/deepseek-harness
- LarpCode: https://github.com/Tazmyan/LarpCode
- LarpCode network routes: https://github.com/Tazmyan/LarpCode/blob/main/docs/network.md
- Arcode Open Source: https://github.com/e2sy/arcode-opensource
- Arcode IP rotation: https://github.com/e2sy/arcode-opensource/blob/main/docs/IP-ROTATION.md
- OpenCode Zen: https://opencode.ai/docs/zen/
- OpenCode Console DSH integration: https://opencode.ai/console/integrations/deepseek-harness
- `dsh-provider-proxy`: https://github.com/wagalicn/dsh-provider-proxy
- `dsh-proxy`: https://github.com/tr1v3r/dsh-proxy
- `dsh-network-settings`: https://github.com/dsh-plugins/dsh-network-settings
- `dsh-auto-rerun`: https://github.com/good-saltfish/dsh-auto-rerun
