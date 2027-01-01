# dsh-zen

Status: Draft
Owner: 148x
Repository: https://github.com/148x/dsh-zen
License: MIT (planned)

## 1. Goal

Bring LarpCode/Arcode-style egress rotation and OpenCode Zen free models to
DeepSeek Harness (DSH).

DSH is MIT-licensed and plugin-based. This project should ship as a DSH plugin
plus a local sidecar process. Avoid a hard DSH fork unless the plugin hooks
prove insufficient.

Success criteria:

- DSH can use OpenCode Zen free models without an API key.
- The plugin supports three explicit egress modes: `direct`, `warp`, `tor`.
- WARP rotates the public exit identity on demand and verifies the new exit.
- Tor rotates circuits with `SIGNAL NEWNYM` and verifies the new exit.
- Free-limit responses trigger a bounded rotation and recovery flow.
- Selected tunnel failures fail closed; traffic never silently falls back to
  direct.
- Rotation cap, history, and burned-IP state survive restarts.
- Other DSH traffic and other applications keep using the normal connection.

This is not a guarantee of "unlimited" access. Per-IP limits can reset, but
account-bound, session-bound, or fingerprint-bound limits may not. Provider
terms still apply.

## 2. Background

### 2.1 DeepSeek Harness

- Repository: https://github.com/deepseek-ai/deepseek-harness
- License: MIT
- Architecture: everything-is-a-plugin on Cordis. Web UI, headless, ACP, and
  SDK entry modes.
- Existing plugin ecosystem already covers OpenCode Zen adapters, proxy
  routing, retry, and rate-limit handling. None were found that combine all of:
  model provider, tunnel lifecycle, rotation, verification, and auto-recovery.

### 2.2 LarpCode network routes

Source reference: https://github.com/Tazmyan/LarpCode
(`docs/network.md`, `packages/util/src/larpcode-egress-router.ts`)

The user-facing contract to copy:

| Route | What dsh-zen sends through it |
| --- | --- |
| Direct | Nothing. Uses the normal connection. This is the default. |
| WARP | All dsh-zen model/provider requests use WARP, except loopback and private/LAN hosts. Ambient `NO_PROXY` entries do not bypass WARP; use Direct for host-level bypasses. Other apps are unaffected. |
| Tor | Only `opencode.ai` and `*.opencode.ai` requests use Tor. Other dsh-zen traffic is direct. |

Implementation details worth preserving from LarpCode:

- Hostnames are matched before DNS so the proxy resolves them remotely.
- Loopback, private/LAN, and explicit direct rules are handled first.
- If the selected tunnel is not ready, the router throws before dispatching.
  This is the fail-closed path.
- WARP uses an authenticated loopback HTTP CONNECT listener.
- Tor uses an ephemeral loopback SOCKS5 listener for allowed hosts only.
- Tunnel sidecars run with proxy environment variables removed.
- A supervisor process owns tunnel children and reaps them when the parent dies.
- No system proxy settings and no TUN device are changed.

### 2.3 Arcode reset engine

Source reference: https://github.com/e2sy/arcode-opensource
(`packaging/egress-bridge.mjs`, `packaging/egress-bridge.mjs` helpers,
`docs/IP-ROTATION.md`, `src/desktop/out/main/arcode-reset-engine.js`)

Useful patterns:

- Always-on loopback CONNECT proxy dials the live active egress per
  connection, so rotation does not restart the agent engine.
- WARP rotation: `warp-cli tunnel rotate-keys` first; registration recycle as
  fallback.
- Tor rotation: cookie-authenticated control port, `SIGNAL NEWNYM`, wait, then
  verify exit.
- Success requires a real exit change, not just a local state change.
- Burned-IP tracking, bounded retries, cooldown, and rotation cap.
- Auto-continue queued chats after a limit reset.

### 2.4 Existing DSH building blocks

- `dsh-llm-opencode` / `dsh-opencode-free` / `dsh-llm-opencode-zen`: provider
  adapters for OpenCode Zen free models.
- `dsh-provider-proxy`: per-provider hostname proxy routing; wraps `fetch`,
  undici dispatcher, and `node:https`.
- `tr1v3r/dsh-proxy`: runtime-switchable HTTP(S)/SOCKS5 outbound proxy.
- `dsh-network-settings`: UA rewrite, HTTP/SOCKS proxy, auto-retry.
- `dsh-auto-rerun`: retry on 429, 5xx, transport failure, stream drop.
- `DSH-GOD`: free model router with egress outlet switching and probing.
- `dsh-opencode-bridge`: OpenCode client emulation with optional egress rotation.

Reuse or vendor small pieces where practical. Keep attribution and licenses.

## 3. Architecture

### 3.1 Components

```text
+----------------------------- DeepSeek Harness -----------------------------+
|  Zen provider adapter (Cordis plugin)                                       |
|   - register provider route: opencode-zen                                   |
|   - model discovery, streaming, reasoning, tools, usage, cancellation       |
|   - points base URL at local dsh-zen gateway                                |
+-------------------------------+---------------------------------------------+
                                |
                                v
+----------------------------- dsh-zen sidecar ------------------------------+
|  Local gateway (127.0.0.1, random port + auth token)                        |
|   - OpenAI-compatible forwarding to OpenCode Zen                            |
|   - per-request egress route decision                                       |
+-------------------+-----------------------------+---------------------------+
                    |                             |
                    v                             v
+-----------------------------+   +-------------------------------------------+
| Egress router               |   | Reset / rotation engine                   |
| - direct / warp / tor       |   | - detect limit responses                  |
| - host matching before DNS  |   | - burn exit, rotate, verify               |
| - fail closed when not ready|   | - persisted cap/history/burned state      |
| - dynamic loopback proxy    |   | - retry or auto-continue                  |
+-------------+---------------+   +---------------------+---------------------+
              |                                         |
              v                                         v
+-----------------------------+   +-------------------------------------------+
| Tunnel supervisor           |   | WARP / Tor helpers                        |
| - owns child processes      |   | - warp-cli, usque/wireproxy, wgcf         |
| - strips proxy env          |   | - tor + control port + bridges            |
| - reaps on parent exit      |   | - trace verification                      |
+-----------------------------+   +-------------------------------------------+
```

### 3.2 OpenCode Zen provider

- Register a DSH LLM provider route named `opencode-zen`.
- Anonymous access uses the OpenCode Zen public endpoint. API key is optional.
- Fetch model list from Zen `/models`. Include chat models whose declared price
  is zero and/or IDs in the official `-free` allowlist. Refresh lazily and in
  the background; keep last-good list on failure.
- Support:
  - streaming SSE
  - reasoning deltas
  - tool calls
  - token usage
  - cancellation / abort
  - images where the model supports them; otherwise reject cleanly
- Do not bundle a hardcoded list as the only catalog. A small fallback list is
  acceptable for offline startup.
- Match the gateway's expected client headers and request shape. Keep this in
  one transport module so it can be updated independently.
- The provider should be usable even when egress mode is Direct.

### 3.3 Egress router

Route decision order:

1. Loopback and private/LAN destinations: direct in all modes.
2. Explicit direct/bypass rules for Direct mode.
3. In Tor mode: `opencode.ai` and `*.opencode.ai` use Tor; all other hosts
   direct.
4. In WARP mode: every external destination uses WARP. Ambient `NO_PROXY` does
   not bypass WARP.
5. Direct mode: normal connection; user proxy environment may apply.

Fail-closed rule:

- If mode is `warp` or `tor` and the selected tunnel is not ready, verification
  has not passed, or the listener is unavailable, reject the request with a
  typed error. Never dispatch directly.

How to intercept DSH traffic:

- Preferred: point the Zen provider's base URL at the local loopback gateway.
  The gateway owns the live upstream connection, so rotation never restarts
  DSH.
- For global routing or other providers, wrap the same transport hooks used by
  `dsh-provider-proxy` (`fetch`, undici dispatcher, `node:https`).
- Keep hostname matching before DNS resolution.
- Do not break MCP, plugin market, or other provider traffic when only the Zen
  route needs a tunnel.

### 3.4 Tunnel lifecycle

Owned by the sidecar, not the DSH renderer.

- One sidecar process per DSH host profile.
- Tunnel children run under a supervisor that exits them when parent dies.
- Remove all `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` variants from
  child environments before starting registration or tunnels.
- Local listener binds only `127.0.0.1` with a random per-start credential.
- WARP:
  - default protocol MASQUE (`usque`), optional WireGuard (`wireproxy` + `wgcf`)
  - no silent protocol fallback
  - verify Cloudflare trace reports `warp=on` or `warp=plus`
- Tor:
  - ephemeral loopback SOCKS5 and control ports
  - cookie authentication
  - `ClientOnly 1`, `AvoidDiskWrites 1`, mode `0600` config
  - support `obfs4`, `snowflake`, `meek_lite`, `webtunnel`, `conjure` bridges
- Direct: stop owned tunnels and restore normal networking.

### 3.5 Rotation engine

Trigger:

- Only responses from `opencode.ai` / `*.opencode.ai`.
- HTTP 429 or 403 whose body matches the free-limit class, such as
  `FreeUsageLimitError`.
- Ignore probe-session and unrelated quota errors such as `BudgetLimit`.
- Ignore responses routed through Direct; Direct has no tunnel to rotate.

Default wave:

1. Reset local usage counters/state to clear stale limit display.
2. If `autoRotate` is enabled and the selected tunnel is live and proven:
   - burn current exit identity
   - rotate egress
   - run bounded attempts (default max 5, 1 second apart)
   - probe new exit and optionally a fresh request
   - stop on clear success; burn and continue if still limited
3. Recover the triggering session:
   - if DSH exposes a safe retry hook, retry the refused request once after a
     verified new exit
   - otherwise send a synthetic `"continue"` prompt to the triggering session
     and active root sessions, matching LarpCode behavior
   - never prompt probe sessions

Rotation methods:

- Tor:
  - send `SIGNAL NEWNYM` over control port
  - wait for bootstrap/circuit
  - verify exit via `check.torproject.org` (`IsTor: true`)
  - retry up to twice if exit IP is unchanged
- WARP:
  - `warp-cli tunnel rotate-keys` first
  - fallback: `registration delete` then `registration new`
  - alternative WARP-direct path: fresh `wgcf` registration via `wireproxy`
  - verify trace shows `warp=on|plus` and a new IPv6 `/64`
- Outcomes: `rotated`, `same_ip`, `unverified`, `failed`, `cancelled`.

Persistence:

- `rotations.json` with lock file; default cap 30 rotations per rolling hour,
  shared by manual and automatic rotation.
- `history.json`: last 100 rotations, burned IPs, recent per-IP usage.
- Burned IPv6 `/64` expires at next UTC midnight + 65 minutes; burned IPv4
  expires after 24 hours.
- Rotation fails honestly when exit IP is unchanged; do not report `same_ip`
  as success.
- Optional identity rotation stays off by default. It can derive session and
  cache identifiers per exit epoch, but only enable after live gateway testing.

### 3.6 Auto-continue and retry

Prefer request-level retry when possible:

- Hold the failed request, rotate, verify, then retry once.
- Never retry when rotation failed, returned `same_ip`, hit the cap, or mode is
  Direct.

If DSH cannot safely hold/retry a streaming request:

- Queue the triggering session and send a synthetic `"continue"` after the
  failed request settles.
- Wave guards: one wave at a time, 5 second cooldown, max 120 waves per 10
  minutes, max 32 participants per wave, parent walk depth cap 16.
- Deduplicate repeated limits from the same failed request.

## 4. Configuration

Proposed plugin config in DSH profile:

```yaml
dsh-zen:
  mode: direct
  opencodeZen:
    baseUrl: https://opencode.ai/zen/v1
    anonymous: true
    refreshMinutes: 5
    allowPaid: false
  rotation:
    autoReset: true
    autoRotate: true
    autoContinue: true
    maxRotationsPerHour: 30
    maxAttemptsPerWave: 5
    retryDelayMs: 1000
    identityRotation: false
  warp:
    protocol: masque
  tor:
    bridges: []
```

Runtime state lives under the DSH profile data directory, for example
`~/.dsh/zen/`. Credentials stay local. Never log API keys, prompts, or full
request bodies by default.

## 5. Repository layout

```text
dsh-zen/
  package.json
  tsconfig.json
  cordis.patch.yml
  docs/
    project.md
    architecture.md
    testing.md
  src/
    index.ts
    provider/
      catalog.ts
      transport.ts
      adapter.ts
    egress/
      router.ts
      service.ts
      supervisor.ts
      warp.ts
      tor.ts
      local-gateway.ts
      state.ts
    rotation/
      engine.ts
      detect.ts
      history.ts
      wave.ts
    settings/
      schema.ts
  test/
    router.test.ts
    rotation.test.ts
    provider.test.ts
```

## 6. Milestones

### Phase 0: Repo and scaffolding

- [x] Create repo and project document.
- [ ] Initialize TypeScript package, lint, test runner.
- [ ] Add DSH plugin manifest and local dev profile.
- [ ] Add MIT license and third-party notices.

### Phase 1: Zen provider

- [ ] Implement `opencode-zen` provider route.
- [ ] Anonymous free model catalog discovery and cache.
- [ ] Streaming, tool calls, reasoning, usage, cancellation.
- [ ] Verify against DSH Web UI and headless profile.

### Phase 2: Egress router and sidecar

- [ ] Implement route table and hostname matcher.
- [ ] Implement Direct, WARP, Tor modes.
- [ ] Implement local loopback gateway with auth token.
- [ ] Add sidecar supervisor and fail-closed errors.
- [ ] Add basic settings UI: route, status, probe, stop/start.

### Phase 3: Rotation and recovery

- [ ] Implement Tor NEWNYM rotation and verification.
- [ ] Implement WARP `tunnel rotate-keys` + registration fallback.
- [ ] Implement cap, history, burned-IP state, locks.
- [ ] Detect free-limit responses and run reset wave.
- [ ] Add auto-retry or auto-continue.
- [ ] Add diagnostics and safe error messages.

### Phase 4: Hardening

- [ ] Test proxy env stripping and child cleanup.
- [ ] Test fail-closed behavior when tunnel drops.
- [ ] Test IPv4/IPv6 burned-identity expiry.
- [ ] Test against DSH version changes and profile reload.
- [ ] Add CLI commands or commands for status/mode/rotate.
- [ ] Package and publish plugin.

## 7. Test plan

Unit tests:

- Route table for Direct, WARP, Tor.
- Loopback and private/LAN always direct.
- Ambient `NO_PROXY` ignored in WARP.
- Tor only matches `opencode.ai` and subdomains.
- Fail-closed on not-ready tunnel.
- Rotation cap and lock behavior across concurrent callers.
- Burned IPv6 `/64` and IPv4 expiry.
- Limit-body detector cases: `FreeUsageLimitError`, `BudgetLimit`, random 429.
- Streaming parser and tool-call events.

Integration tests:

- Mock Zen endpoint returning streaming chat, tool call, and 429.
- Mock WARP/tor helpers with fake exit trace.
- Rotation causes new gateway connection without restarting DSH.
- Sidecar teardown leaves no tunnel child processes.
- Session recovery with auto-continue enabled vs disabled.
- Direct mode never invokes rotation.

Manual checks:

- Real `warp-cli` and Tor environment.
- Verify Cloudflare trace and Tor exit through a fresh request.
- Confirm other apps and other DSH traffic stay on normal connection.

## 8. Risks and constraints

- **Provider terms**: rotating exits to reset free-tier quotas may violate
  provider terms. Users accept that risk. This project should not ship
  credential sharing or bypass paid account controls.
- **Not always effective**: per-account, per-session, or fingerprint limits may
  persist across IP changes.
- **Free models are not private**: some free pools log prompts. Default logs
  should avoid content; warn users not to send secrets.
- **Free models change**: catalog and model behavior may change without notice.
- **DSH API churn**: DSH is early. Keep core logic independent of DSH internals
  and isolate adapter hooks.
- **Network variability**: Tor can be blocked; WARP registration can rate-limit.
  Expose clear diagnostics and never silently downgrade security.
- **Licensing**: DSH and LarpCode are MIT; Arcode is MIT. Keep notices for any
  copied or adapted code.

## 9. Open questions

1. Does DSH expose a stable request retry hook, or is synthetic `"continue"`
   the only reliable recovery path?
2. Should the provider route be named `opencode-zen` or `opencode-free` to
   match existing DSH plugins?
3. Can the local gateway be the only transport, or do we also need global DSH
   fetch interception for non-Zen providers?
4. How should profile data directories be shared between plugin and sidecar?
5. Do we need a DSH fork for per-request proxy dispatch, or is the loopback
   gateway sufficient?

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
