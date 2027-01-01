# dsh-zen

OpenCode Zen free models and Kilo Free for DeepSeek Harness (DSH), with
app-scoped Direct, WARP, and Tor egress, exit rotation, and bounded free-limit
recovery.

**Implementation status:** workspace implementation complete across all four
packages. The workspace dependency graph resolves; packages are not yet
published to a package registry, so installed bundles must come from the
workspace or from published packages. CI verifies the current tree; the last green baseline before the final
packaging/client/test pass was commit `224fa8a`. See
[Known gaps](#known-gaps) and [Current package layout](#current-package-layout).

## Current package layout

| Path | Package | Purpose |
| --- | --- | --- |
| `packages/dsh-zen` | `dsh-zen` | DSH bundle manifest, `cordis.patch.yml`, and inert entry point |
| `packages/zen-egress` | `dsh-zen-egress` | `zenEgress` service: loopback gateway, Direct/WARP/Tor routing, tunnels, rotation, recovery, persistence, commands |
| `packages/llm-zen` | `dsh-zen-llm` | `opencode-zen` and `kilo-free` adapters on `ctx.llm` |
| `packages/zen-client` | `dsh-zen-client` | Native DSH settings client for the `zen-egress` host namespace; exposes the `dsh-zen` web settings section |

DSH remains the product. Existing DSH providers, sessions, tools, MCP servers,
plugins, profiles, and entry modes are not replaced. Only traffic from the
managed `opencode-zen` and `kilo-free` providers is sent through the dsh-zen
gateway.

## Provider warnings and terms

Read these before enabling WARP, Tor, or automatic rotation.

- **No claim of unrestricted access.** Free pools have provider limits.
  Rotating exit IPs can reset some per-IP limits, but account-bound,
  session-bound, or fingerprint-bound limits may persist or fail. Provider
  limits, model availability, and free catalogs can change at any time.
- **Prompts leave your machine.** Requests go to the selected provider:
  OpenCode Zen at `https://opencode.ai/zen/v1` or Kilo at
  `https://api.kilo.ai/api/gateway`. Free pools may log prompts or use them for
  service improvement. Do not send secrets or sensitive data.
- **Rotation may violate provider terms.** Rotating exits to reset free-tier
  quotas can breach the provider's terms. You accept that risk. This project
  does not provide credential sharing or paid-account bypasses.
- **Automatic rotation is enabled by default in the current schema.**
  `autoReset`, `autoRotate`, and `autoContinue` all default to `true`. If you do
  not want automatic rotation or synthetic continuation, set `autoRotate:
  false` and `autoContinue: false` (and `autoReset: false` to skip recovery
  waves entirely). Automatic recovery only runs in a ready WARP or Tor mode,
  never in Direct mode.
- **Provider terms and privacy:**
  - OpenCode Zen: <https://opencode.ai/docs/zen/> — also check OpenCode's current
    terms and privacy policy.
  - Kilo: <https://kilo.ai/terms> and <https://kilo.ai/privacy>; gateway docs at
    <https://kilocode.ai/docs/gateway>.

## Requirements

- Node.js `>=22.18.0`; CI runs on Node 24.
- A DSH installation satisfying the workspace package peer ranges
  (`@deepseek-ai/*` packages aligned with DSH `0.4.1-alpha.1` contracts in the
  current manifests).
- pnpm `10.15.0` for workspace development (`pnpm-workspace.yaml` includes
  `packages/*`).
- WARP and Tor helper binaries are downloaded on demand for the current
  platform. Pinned assets exist for Linux x64/arm64, macOS x64/arm64, and
  Windows x64. Windows arm64 has no `usque`, `wireproxy`, `wgcf`, or Tor Expert
  Bundle asset in the current manifest; use Direct there. WARP also rejects
  plain HTTP destinations because its local proxy only carries HTTPS CONNECT.

## Setup in this workspace

```sh
pnpm install
pnpm typecheck
pnpm build
pnpm test
```

GitHub Actions (`.github/workflows/ci.yml`) runs `pnpm install
--no-frozen-lockfile`, `pnpm typecheck`, `pnpm build`, and `pnpm test` on Node
24 with pnpm 10.15.0 for pushes, pull requests, and manual runs. Known baseline
CI passed at `224fa8a`; the final packaging/client/test pass is checked by the
same workflow.

All four packages exist, so the pnpm workspace graph resolves locally. Focused
checks:

```sh
pnpm --filter dsh-zen-egress typecheck
pnpm --filter dsh-zen-llm typecheck
pnpm --filter dsh-zen-client typecheck
pnpm exec vitest run packages/zen-egress/tests
```

## DSH bundle integration

`packages/dsh-zen/package.json` declares the bundle manifest:

```json
{
  "name": "dsh-zen",
  "version": "0.1.0",
  "type": "module",
  "main": "lib/index.js",
  "types": "lib/index.d.ts",
  "exports": {
    ".": { "types": "./lib/index.d.ts", "default": "./lib/index.js" },
    "./cordis.patch.yml": "./cordis.patch.yml",
    "./src/*": "./src/*",
    "./package.json": "./package.json"
  },
  "files": ["lib", "cordis.patch.yml", "src"],
  "engines": { "node": ">=22.18.0" },
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "typecheck": "tsc -p tsconfig.json --noEmit"
  },
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } },
  "dependencies": {
    "dsh-zen-client": "workspace:*",
    "dsh-zen-egress": "workspace:*",
    "dsh-zen-llm": "workspace:*"
  },
  "peerDependencies": {
    "@deepseek-ai/cordis": ">=4.3.1-alpha.1"
  },
  "devDependencies": {
    "@deepseek-ai/cordis": "~4.3.1-alpha.1"
  }
}
```

The bundle entry point is an inert host plugin compiled from `src/index.ts` to
`lib/index.js`; the package's substance is `cordis.patch.yml`.

The patch inserts these rows:

```yaml
- insert:
    - id: zen-egress
      name: dsh-zen-egress
      config:
        mode: direct
        warpProtocol: masque
        warpEndpoints: []
        warpUpstreamProxy: ''
        torBridges: []
        autoReset: true
        autoRotate: true
        autoContinue: true
        maxRotationsPerHour: 30
        maxAttemptsPerWave: 5
        retryDelayMs: 1000
        identityRotation: false
        fingerprintRotation: false
        streamFirstByteMs: 90000
        streamIdleMs: 120000
        toolWaitMs: 120000
        opencodeZenEnabled: true
        kiloFreeEnabled: true
        opencodeZenBaseUrl: 'https://opencode.ai/zen/v1'
        kiloFreeBaseUrl: 'https://api.kilo.ai/api/gateway'
        catalogRefreshMinutes: 60
    - id: llm-zen
      name: dsh-zen-llm
    - id: zen-client
      name: dsh-zen-client
```

This follows the DSH bundle contract: a package manifest with
`dsh.bundle.patch` and a YAML patch array using `insert`. The default config
selects Direct mode and enables both provider routes. The host settings
namespace is the row id `zen-egress`, so the client reads
`ctx.configForms.get('zen-egress')`.

The native settings client (`dsh-zen-client`) declares a DSH web client through
`dsh.client` in its package manifest and exports its browser half at
`./client`. It registers the native `dsh-zen` settings section. The client
listens for `/larp` and opens that section via `settingsNavigation`; the
egress `/larp` command returns success with `Opening dsh-zen settings.` Edits
made in the settings page write the flat `zen-egress` host namespace fields.

Workspace dependencies use `workspace:*` for pnpm development. All three
referenced packages exist in this workspace, so the local dependency graph
resolves. `pnpm pack` and `pnpm publish` rewrite those ranges to publishable
versions, but the packages are not yet published to a registry. Installing the
bundle from a registry therefore still requires publishing all three
dependencies. For this workspace checkout, the DSH flow is:

```sh
dsh plugin --profile zen add ./packages/dsh-zen
dsh --profile zen --dump-config
dsh --profile zen
```

### Standalone packages

Use the `dsh-zen` bundle for normal installation. The standalone packages
(`dsh-zen-egress` in `packages/zen-egress`, `dsh-zen-llm` in
`packages/llm-zen`, and `dsh-zen-client` in `packages/zen-client`) do not
declare `dsh.bundle`, so `dsh plugin add` does not add a layer for them by
themselves. For a custom profile, install them as profile dependencies and
mount matching rows in the profile's `cordis.patch.yml`. Keep their peer
packages aligned with the host DSH installation. `dsh-zen-client` also
requires DSH client UI packages for its web settings section.

DSH composes configuration in this order: bundle patches in profile order,
the profile's `cordis.patch.yml`, `$DSH_HOME/cordis.patch.yml`, then `--patch`
overlays. A later patch replaces a row's whole `config`; it does not deep
merge. When overriding `zen-egress`, restate every field you depend on rather
than only the changed field. Omitted fields use schema defaults, not values
from an earlier layer. For example:

```yaml
# $DSH_HOME/profiles/zen/cordis.patch.yml
- id: zen-egress
  config:
    mode: warp
    warpProtocol: masque
    opencodeZenEnabled: true
    kiloFreeEnabled: true
```

## Provider routes

- **`opencode-zen`** registers on `ctx.llm` with display name `OpenCode Zen
  Free`. Its base URL defaults to `https://opencode.ai/zen/v1`, and it refreshes
  the free model list from `/models`. Models with zero declared cost, a
  `-free` ID, or the `big-pickle` ID are included. A built-in fallback list is
  used before the first fetch or after a failed refresh; the last good catalog
  is kept on refresh failure. Catalog refresh defaults to every 60 minutes.
- **`kilo-free`** registers one keyless route, model `kilo-auto/free`, against
  the default base URL `https://api.kilo.ai/api/gateway`.
- Both routes stream OpenAI-compatible chat completions through the local
  dsh-zen gateway. The adapter translates SSE text, reasoning deltas, tool
  calls, usage, finish/abort/error chunks, and provider errors such as
  `FREE_USAGE_LIMIT`. Input supports text, tool calls, and file-name markers;
  image blocks are not sent.
- Both providers are enabled by default. Disable either with
  `opencodeZenEnabled: false` or `kiloFreeEnabled: false`.
- No API key is required for the anonymous free routes. Do not send secrets.
- **Wire identity deviation:** managed requests send OpenCode-shaped headers
  (`x-opencode-client: opencode`, OpenCode-shaped session/affinity headers, and
  `user-agent: opencode/unknown/2.3.0/opencode` from `wireVersion()`) instead
  of DSH's generic attribution headers. The source comments call this a
  deliberate deviation because `opencode.ai`'s free gateway can reject generic
  or older User-Agents with `FreeUsageLimitError`. Kilo Free also gets
  `HTTP-Referer: https://opencode.ai/` and `X-Title: opencode`. This is a real
  provider terms and identity concern, not a neutral transport detail.

## Egress modes and scoping

Routes are matched by hostname before DNS resolution. The gateway binds only
`127.0.0.1` on an ephemeral port with a random per-start bearer token, and dials
the current egress per request so rotation does not require restarting DSH.

Managed provider boundary: only calls from the `dsh-zen-llm` adapter enter the
loopback gateway (model streams, catalog refresh, and adapter probes). Managed
providers are specified to hold at most one concurrent request at a time; the
current adapter and gateway do not yet enforce an explicit concurrency cap, so
this remains a contract to verify (see [Known gaps](#known-gaps)).

| Mode | Managed provider traffic |
| --- | --- |
| `direct` (default) | Uses the normal DSH connection. No tunnel. Ambient proxy environment may apply. |
| `warp` | External managed traffic uses the app-owned WARP HTTP CONNECT proxy. Loopback and private/LAN hosts stay direct. Ambient `NO_PROXY` entries do not bypass WARP. Other DSH traffic and other applications are unaffected. |
| `tor` | Only `opencode.ai` and `*.opencode.ai` use the app-owned Tor HTTP bridge. Kilo Free and other hosts go direct under Tor mode. Loopback and private/LAN hosts stay direct. Other DSH traffic and other applications are unaffected. |

Fail-closed behavior: when WARP or Tor is selected but not ready, unhealthy, or
missing its proxy endpoint, the route decision returns a typed
`EgressNotReadyError` before dispatch. The gateway returns HTTP 503 with the
error code and does not silently fall back to direct. An invalid target or a
plain HTTP URL under WARP also fails closed.

WARP and Tor details:

- **WARP:** app-owned userspace tunnel via `usque` (MASQUE, default) or
  `wireproxy` + `wgcf` (WireGuard, optional). There is no silent protocol
  fallback. Default endpoints are built in and `warpEndpoints` or
  `DSH_ZEN_WARP_ENDPOINTS` can override them. Registration has a lock and rate
  limit backoff; the last-good profile is restored on rotation failure.
  `warpUpstreamProxy` is used only for registration, not tunnel traffic.
  Verification uses the Cloudflare trace (`warp=on|plus` plus exit IP) and
  rejects the exit if a direct probe shows another system WARP/VPN or the same
  exit IP.
- **Tor:** app-owned Tor daemon with random loopback Socks/control ports,
  cookie authentication, `ClientOnly 1`, `AvoidDiskWrites 1`, and a `0600`
  config. Bridges (`obfs4`, `snowflake`, `meek_lite`, `webtunnel`, `conjure`)
  resolve `lyrebird` or `conjure-client` and run `tor --verify-config` before
  start. Warm state is not reused across mode switches in the current service;
  switching modes stops the previous manager.
- **Helper dependencies:** versions are pinned in
  `packages/zen-egress/src/manifest.ts` (`wireproxy` 1.1.3, `wgcf` 2.3.1,
  `usque` 5.0.0, Tor Expert Bundle 16.0.1, `curl-impersonate` 2.3.2), are
  downloaded over HTTP(S), verified by SHA-256, extracted safely, and stored
  under the dsh-zen data directory without admin rights. Existing binaries can
  be overridden with `DSH_ZEN_WIREPROXY_BIN`, `DSH_ZEN_WGCF_BIN`,
  `DSH_ZEN_USQUE_BIN`, `DSH_ZEN_TOR_BIN`, `DSH_ZEN_CURL_IMPERSONATE`,
  `DSH_ZEN_LYREBIRD_BIN`, or `DSH_ZEN_CONJURE_CLIENT_BIN`. Download mirrors can
  be set with `DSH_ZEN_DEPS_MIRROR_URLS`. `curl-impersonate` is pinned in the
  manifest but not invoked by the current provider transport.
- Tunnel children are supervised and reaped with DSH; their environment is
  stripped of `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and `NO_PROXY`
  spellings. System proxy settings and TUN devices are not changed.

## Configuration

Configuration is the flat `zen-egress` row config. All fields are `volatile`
in the schema. The native settings page (`dsh-zen` section from
`dsh-zen-client`) edits these fields live through the host `zen-egress`
namespace; profile YAML is the declarative alternative.

| Field | Default | Meaning |
| --- | --- | --- |
| `mode` | `direct` | `direct`, `warp`, or `tor` |
| `warpProtocol` | `masque` | `masque` (`usque`) or `wireguard` (`wireproxy` + `wgcf`); no fallback |
| `warpEndpoints` | `[]` | Optional WARP endpoint pool override (`host:port`); empty uses built-ins |
| `warpUpstreamProxy` | `""` | Optional HTTP(S) proxy used only during WARP registration |
| `torBridges` | `[]` | Optional Tor bridge lines; supported transports: `obfs4`, `snowflake`, `meek_lite`, `webtunnel`, `conjure` |
| `autoReset` | `true` | Reset local usage counters as part of a recovery wave |
| `autoRotate` | `true` | Rotate the active WARP/Tor exit during recovery |
| `autoContinue` | `true` | Send a synthetic hidden `continue` when rotation does not succeed |
| `maxRotationsPerHour` | `30` | Shared rolling-hour cap for manual and automatic rotations, persisted across restarts (1–1000) |
| `maxAttemptsPerWave` | `5` | Rotation attempts per recovery wave (1–20) |
| `retryDelayMs` | `1000` | Delay between rotation attempts (0–60,000) |
| `identityRotation` | `false` | Reseed OpenCode-shaped session/affinity/cache identifiers after rotation |
| `fingerprintRotation` | `false` | Advance fingerprint epoch after rotation; reseeds identity headers, while transport still uses Node `fetch` headers |
| `streamFirstByteMs` | `90000` | Gateway/provider first-byte timeout; also used as gateway forward timeout |
| `streamIdleMs` | `120000` | Provider SSE idle timeout |
| `toolWaitMs` | `120000` | Reserved tool-wait timeout setting; currently exposed but not enforced |
| `opencodeZenEnabled` | `true` | Register and allow the `opencode-zen` route |
| `kiloFreeEnabled` | `true` | Register and allow the `kilo-free` route |
| `opencodeZenBaseUrl` | `https://opencode.ai/zen/v1` | OpenCode Zen base URL |
| `kiloFreeBaseUrl` | `https://api.kilo.ai/api/gateway` | Kilo Free base URL |
| `catalogRefreshMinutes` | `60` | Zen catalog refresh interval (1–1440) |

Numeric ranges are enforced by the schema: `maxRotationsPerHour` 1–1000,
`maxAttemptsPerWave` 1–20, `retryDelayMs` 0–60,000, and
`streamFirstByteMs`, `streamIdleMs`, `toolWaitMs` 1,000–600,000.
`catalogRefreshMinutes` is 1–1440.

Changing `mode`, WARP settings, or Tor bridges triggers a tunnel manager
restart. Providers are re-registered when `opencodeZenEnabled` or
`kiloFreeEnabled` changes.

## Rotation, recovery, and persistence

- **Limit detector:** only HTTP 429 or 403 from `opencode.ai` or
  `*.opencode.ai` with a body naming `FreeUsageLimitError` triggers recovery.
  `BudgetLimit` and `GoUsageLimitError` are ignored as account-scoped. Requests
  from Direct mode are ignored by the recovery hook.
- **Wave behavior:** after a limit, the recovery engine resets local usage
  counters, burns the current exit identity, and rotates when `autoRotate` is
  enabled in a ready WARP/Tor mode. Rotation attempts are bounded by
  `maxAttemptsPerWave` and `retryDelayMs`. If rotation does not succeed and
  `autoContinue` is enabled, a synthetic `continue` user message tagged with
  source `zen-recovery` is queued. If `autoReset` is false, recovery waves are
  skipped. One wave runs at a time with dedupe per failed request, a 5 second
  cooldown, 120 waves per 10 minute window, 32 participants, and a parent-depth
  cap of 16.
- **Rotation outcomes:** rotation only counts as successful when the exit IP
  is verified to change. Outcomes distinguish `rotated`, `same_ip`,
  `unverified`, `failed`, and `cancelled`. Manual and automatic rotations share
  the same hourly cap; the current implementation does not bypass the cap for
  manual rotation.
- **Persistence:** state lives under `$DSH_HOME/data/zen/egress` (via DSH's
  data path helper). `history.json` stores the last 100 rotations, up to 200
  burned identities, and up to 200 per-IP usage records; `rotations.json` stores
  the rolling-hour cap timestamps. Writes are locked and atomic with `0600`
  files and `0700` directories. Burned IPv4 identities expire after 24 hours;
  IPv6 identities are canonicalized to `/64` and expire at the next UTC
  midnight plus 65 minutes. Managed helper binaries and tunnel state also live
  under this data directory.

## Commands

The egress service registers these DSH slash commands:

- `/mode <direct|warp|tor>` — switch egress mode.
- `/status` — show mode, phase, exit IP, and readiness checklist.
- `/route <url>` — preview the selected route without sending a request.
- `/probe <url>` — probe an HTTP(S) URL through the active route.
- `/rotateip` (alias `/rotate`) — rotate the active WARP/Tor exit.
- `/resetusage` — clear local per-IP usage counters.
- `/burn [ip]` — burn the current exit IP or a specific IP.
- `/history` — show recent rotations, burned IPs, and usage.
- `/diagnostics` — print a redacted diagnostics report.
- `/larp` — returns success with `Opening dsh-zen settings.`; the
  `dsh-zen-client` listener opens the native `dsh-zen` settings section via
  `settingsNavigation`. The settings UI writes the `zen-egress` host namespace
  fields.

Diagnostics redact proxy credentials, bearer tokens, API-key-looking strings,
and token fields. They do not include prompts, request bodies, or API keys by
default.

## Known gaps

- Packages are not published to a registry yet. The workspace dependency graph
  resolves locally, but a registry install of `dsh-zen` requires publishing
  `dsh-zen-egress`, `dsh-zen-llm`, and `dsh-zen-client` first.
- No live real WARP or Tor validation is recorded in CI or tests.
  `packages/zen-egress/tests` has unit tests for routing, gateway, transport,
  verification, detection, identity, persistence, readiness, recovery, and
  diagnostics. `packages/llm-zen/tests` covers wire shaping, identity, error
  classification, streaming, catalog filtering, and caching. There are no real
  DSH composition integration tests.
- The recovery hook checks provider, base URL host, failure status/body, and
  mode through `shouldHandleLimit`; automatic recovery only applies in ready
  WARP/Tor modes. DSH's `RequestFinishPayload` carries no probe/purpose field;
  auxiliary `ctx.llm.stream()` calls bypass the agent request-finish hook.
- Tor verification uses `check.torproject.org` first, but falls back to the
  Cloudflare trace IP if that check fails; the fallback confirms an exit IP but
  not `IsTor: true`.
- `curl-impersonate` is pinned in the dependency manifest but not used by the
  current provider transport, which uses Node `fetch` through the loopback
  gateway.
- `toolWaitMs` is exposed in config and provider settings but not enforced.
  Per-IP token accounting exists in the egress service (`noteTokens`) and the
  provider adapter calls it once after every successful stream, using the parsed
  token total or 0 when usage is absent; gateway request counts are recorded
  separately.
- The provider adapter sends text, reasoning, tool calls, and file-name
  markers, but does not send image inputs.
- WARP and Tor are not available on Windows arm64 with the pinned assets. WARP
  rejects plain HTTP targets.
- The at-most-one-concurrent-request rule for dsh-zen-managed providers is
  documented contract, not enforced by an explicit queue or semaphore in the
  current adapter/gateway. Verify before relying on it for rate-limit safety.

## Development and references

```sh
pnpm --filter dsh-zen-egress typecheck
pnpm --filter dsh-zen-llm typecheck
pnpm --filter dsh-zen-client typecheck
pnpm exec vitest run packages/zen-egress/tests
```

- DeepSeek Harness: <https://github.com/deepseek-ai/deepseek-harness>
- LarpCode network routes: <https://github.com/Tazmyan/LarpCode/blob/main/docs/network.md>
- Arcode IP rotation: <https://github.com/e2sy/arcode-opensource/blob/main/docs/IP-ROTATION.md>
- OpenCode Zen: <https://opencode.ai/docs/zen/>
- Project plan: [docs/project.md](docs/project.md)
- Implementation mapping: [docs/mapping.md](docs/mapping.md)
- Swarm and model ledger: [docs/ledger.md](docs/ledger.md)
- Third-party notices: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
