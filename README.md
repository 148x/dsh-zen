<div align="center">

# dsh-zen

**Free AI models and app-scoped egress, natively inside DeepSeek Harness.**
DSH plugin bundle for OpenCode Zen free models and Kilo Free, with Direct, WARP, and Tor routing, exit rotation, and bounded free-limit recovery.

[![CI](https://img.shields.io/github/actions/workflow/status/148x/dsh-zen/ci.yml?branch=main&style=flat-square&label=ci)](https://github.com/148x/dsh-zen/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-2EA44F?style=flat-square)](./LICENSE)
[![DeepSeek Harness](https://img.shields.io/badge/DeepSeek%20Harness-%3E%3D0.4.1--alpha.1-1F2328?style=flat-square)](https://github.com/deepseek-ai/deepseek-harness)
[![Node](https://img.shields.io/badge/node-24.22%2B%20%7C%2026.13%2B-339933?style=flat-square&logo=node.js&logoColor=white)](#-download)
[![Providers](https://img.shields.io/badge/providers-OpenCode%20Zen%20%7C%20Kilo%20Free-0078D4?style=flat-square)](#-first-launch)

[📥 Download](#-download) · [🧰 Features](#-features) · [💻 Command line](#-command-line) · [🔨 Build from source](#-build-from-source) · [💬 Community](#-community)

</div>

dsh-zen is an open-source [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
(DSH) plugin bundle inspired by
[LarpCode](https://github.com/Tazmyan/LarpCode). It adds managed free-model
routes and app-scoped network routing without replacing DSH. Existing DSH
providers, sessions, tools, MCP servers, plugins, profiles, and entry modes
stay in place. Only traffic from the managed `opencode-zen` and `kilo-free`
providers enters the dsh-zen gateway.

There is no paid edition or activation key. dsh-zen does **not** claim
unlimited access: provider quotas, model availability, and free catalogs can
change at any time. Read [Provider terms and risks](#-legal-notice-and-disclaimer)
before enabling WARP, Tor, or automatic rotation.

> [!NOTE]
> 🔒 **Local by default.** DSH and dsh-zen run on your own machine. Prompts and
> files stay local, except for requests you send to a selected AI provider.
> The dsh-zen gateway binds only to `127.0.0.1` with a random per-start bearer
> token. Other DSH traffic and other applications are unaffected by dsh-zen
> routing.

## 📥 Download

dsh-zen ships as a **DSH plugin bundle**, not a standalone desktop app or CLI.
The four workspace packages are not yet published to a package registry.
Install the tarballs produced by GitHub Actions for a verified `main` commit.

| Platform | Direct | WARP | Tor | How to install |
| --- | :---: | :---: | :---: | --- |
| 🐧 Linux x64 / ARM64 | ✅ | ✅ | ✅ | DSH bundle from CI artifact |
| 🍎 macOS x64 / ARM64 | ✅ | ✅ | ✅ | DSH bundle from CI artifact |
| 🪟 Windows x64 | ✅ | ✅ | ✅ | DSH bundle from CI artifact |
| 🪟 Windows ARM64 | ✅ | — | — | Direct only with pinned assets |

- **Direct** uses the normal DSH connection.
- **WARP and Tor** download pinned helper binaries on demand, verify SHA-256
  checksums, and store them under the dsh-zen data directory without admin
  rights.
- **Windows ARM64** has no `usque`, `wireproxy`, `wgcf`, or Tor Expert Bundle
  asset in the current manifest. Use Direct there.

### 💻 Install from GitHub Actions artifacts

Requirements:

- DeepSeek Harness CLI `0.4.1-alpha.1` or a compatible peer range. DSH
  `0.4.1-alpha.1` requires Node.js `^24.22.3 || >=26.13.1`; CI builds on Node
  24.
- pnpm `10.15.0` on `PATH` for `dsh plugin`.
- A successful `CI` run whose `dsh-zen-packages` artifact contains the four
  tarballs.

The workflow packs each workspace package from its own directory and uploads
`dsh-zen-0.1.0.tgz`, `dsh-zen-egress-0.1.0.tgz`, `dsh-zen-llm-0.1.0.tgz`, and
`dsh-zen-client-0.1.0.tgz`. Download the artifact, for example with GitHub CLI:

```bash
ARTIFACTS="$HOME/.local/share/dsh-zen/packages"
RUN_ID=$(gh run list --repo 148x/dsh-zen --workflow ci.yml --status success --limit 1 --json databaseId --jq '.[0].databaseId')
gh run download "$RUN_ID" --repo 148x/dsh-zen --name dsh-zen-packages --dir "$ARTIFACTS"
ls "$ARTIFACTS"
```

Initialize a `zen` profile from the stock `web` template. Run this only on the
first install: `--from-default-profile` replaces an existing profile.

```bash
dsh --profile zen --from-default-profile web --dump-config >/dev/null
```

The packed bundle depends on exact `0.1.0` versions of the three unpublished
workspace packages. Point `pnpm.overrides` in the profile at the matching
artifact tarballs before adding the bundle. If `DSH_HOME` is set, use
`$DSH_HOME/profiles/zen` instead of `$HOME/.dsh/profiles/zen`.

```bash
PROFILE="$HOME/.dsh/profiles/zen"
node --input-type=commonjs - "$PROFILE/package.json" "$ARTIFACTS" <<'NODE'
const fs = require('node:fs')
const path = require('node:path')
const [file, artifacts] = process.argv.slice(2)
const pkg = JSON.parse(fs.readFileSync(file, 'utf8'))
pkg.pnpm = {
  ...pkg.pnpm,
  overrides: {
    ...pkg.pnpm?.overrides,
    'dsh-zen-client': `file:${path.resolve(artifacts, 'dsh-zen-client-0.1.0.tgz')}`,
    'dsh-zen-egress': `file:${path.resolve(artifacts, 'dsh-zen-egress-0.1.0.tgz')}`,
    'dsh-zen-llm': `file:${path.resolve(artifacts, 'dsh-zen-llm-0.1.0.tgz')}`,
  },
}
fs.writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`)
NODE

dsh plugin --profile zen add "$ARTIFACTS/dsh-zen-0.1.0.tgz"
```

Check the composed profile and launch DSH:

```bash
dsh --profile zen --dump-config | grep -E 'id: (zen-egress|llm-zen|zen-client)'
dsh --profile zen
```

The bundle inserts three rows:

| Row id | Package | Purpose |
| --- | --- | --- |
| `zen-egress` | `dsh-zen-egress` | Loopback gateway, Direct/WARP/Tor routing, tunnels, rotation, recovery, persistence, commands |
| `llm-zen` | `dsh-zen-llm` | `opencode-zen` and `kilo-free` adapters on `ctx.llm` |
| `zen-client` | `dsh-zen-client` | Native DSH settings section `dsh-zen` bound to the `zen-egress` config namespace |

DSH bundle patches are applied in order: bundle patches in profile order, the
profile's `cordis.patch.yml`, `$DSH_HOME/cordis.patch.yml`, then `--patch`
overlays. A later patch replaces a row's whole `config`; it does not deep
merge. When overriding `zen-egress`, restate every field you depend on. For
example:

```yaml
# $DSH_HOME/profiles/zen/cordis.patch.yml
- id: zen-egress
  config:
    mode: warp
    warpProtocol: masque
    opencodeZenEnabled: true
    kiloFreeEnabled: true
```

> [!WARNING]
> dsh-zen is not yet published to a registry. After `pnpm pack`, the `dsh-zen`
> bundle depends on `dsh-zen-egress`, `dsh-zen-llm`, and `dsh-zen-client` at
> exact `0.1.0` versions, so `dsh plugin add` fails with
> `ERR_PNPM_FETCH_404 GET https://registry.npmjs.org/dsh-zen-client` unless
> the profile `pnpm.overrides` entries point at the artifact tarballs. Install
> artifacts only from this repository's trusted CI workflow. Helper downloads
> are pinned and SHA-256 verified, but the plugin tarballs are not code-signed.

> [!TIP]
> 🏹 **Standalone packages:** use the `dsh-zen` bundle for normal installs.
> The standalone packages do not declare `dsh.bundle`, so `dsh plugin add`
> does not add a layer for them by themselves. Mount matching rows manually in
> a custom profile and keep their peer packages aligned with the host DSH.

## 🔄 Updates

- **CI artifact update** — download a newer `dsh-zen-packages` artifact. If the
  artifact directory stays the same, reinstall the bundle; if the path
  changes, rerun the profile `pnpm.overrides` update first:

  ```bash
  ARTIFACTS="$HOME/.local/share/dsh-zen/packages"
  dsh plugin --profile zen add "$ARTIFACTS/dsh-zen-0.1.0.tgz"
  ```

  Restart DSH after updating. Rotation history, burned IPs, usage records, and
  helper binaries under `$DSH_HOME/data/zen/egress` are kept.

- **Workspace development** — build and test from source with `pnpm install`,
  `pnpm typecheck`, `pnpm build`, and `pnpm test`. CI runs the same checks and
  produces the installable artifact. Do not add a workspace checkout path
  directly with `dsh plugin add`; the packed bundle references unpublished
  registry versions.

- **No release feed yet** — there is no built-in updater or published release
  channel. GitHub Actions verifies the repository on pushes and pull requests.

- **Provider catalogs** — the OpenCode Zen free catalog refreshes lazily and
  is cached for `catalogRefreshMinutes` (default 60). A failed refresh keeps
  the last good catalog and falls back to the built-in list. Kilo Free uses the
  fixed `kilo-auto/free` model route.

## 🚀 First launch

dsh-zen registers two managed free-model providers in DSH. Open **DSH
Settings**, select the **dsh-zen Egress & Free Models** section, or run
`/larp` in a DSH session.

- **OpenCode Zen Free (`opencode-zen`)** — uses
  `https://opencode.ai/inference/openai/v1` by default. It loads the active
  OpenCode OAuth credential read-only from the local OpenCode database
  (`~/.local/share/opencode/opencode.db`, or `DSH_ZEN_OPENCODE_DB`); dsh-zen
  never stores the token. Requests send the OAuth bearer,
  `x-opencode-org-id`, a 40-hex `x-opencode-project`, the OpenCode CLI
  User-Agent and session headers, plus the required `<env>` /
  `Working directory:` block in the leading system prompt. Models with zero
  declared cost, a `-free` ID, or the `big-pickle` ID appear in the normal DSH
  model catalog.
- **Kilo Free (`kilo-free`)** — exposes one keyless route, model
  `kilo-auto/free`, against `https://api.kilo.ai/api/gateway` by default.
- **Other DSH providers** — existing providers, API keys, tools, MCP servers,
  sessions, and profiles continue to work normally. Only managed dsh-zen
  requests pass through the loopback gateway.

Both managed providers are enabled by default. Disable either with
`opencodeZenEnabled: false` or `kiloFreeEnabled: false`.

> [!WARNING]
> Prompts sent to free pools leave your machine. OpenCode Zen and Kilo may log
> prompts or use them to improve their services. Avoid production or sensitive
> data. Check [OpenCode Zen](https://opencode.ai/docs/zen/),
> [Kilo terms](https://kilo.ai/terms), and
> [Kilo privacy](https://kilo.ai/privacy) before use.

## 🌐 Network routes

dsh-zen can route its own managed provider HTTP(S) traffic through an
app-scoped tunnel. The tunnel belongs to dsh-zen, not your system: it never
changes system network settings or routes, and other apps (browsers, games,
shells) keep using your normal connection. Choose the route in **Settings →
dsh-zen** or with `/mode direct|warp|tor`.

| Route | What dsh-zen sends through it |
| --- | --- |
| **Direct** | Nothing. Uses the normal DSH connection. Ambient proxy environment may apply. This is the default. |
| **WARP** | All managed dsh-zen provider requests use the app-owned WARP proxy, except loopback and private/LAN hosts. Ambient `NO_PROXY` entries never bypass WARP. Other DSH traffic and other applications are unaffected. |
| **Tor** | Only `opencode.ai` and `*.opencode.ai` managed requests use the app-owned Tor bridge. Kilo Free and other managed hosts go direct under Tor mode. Loopback and private/LAN hosts stay direct. Other DSH traffic and other applications are unaffected. |

Routes are matched by hostname before DNS resolution. The gateway dials the
current route per request, so rotation does not require restarting DSH. When
WARP or Tor is selected but not ready, unhealthy, or missing its proxy
endpoint, route selection returns `EgressNotReadyError` before dispatch and
the gateway returns HTTP 503. dsh-zen never silently falls back to direct or
to another WARP protocol. Plain HTTP destinations under WARP fail closed.

- **WARP** runs an app-owned userspace tunnel through `usque` (MASQUE,
  default) or `wireproxy` + `wgcf` (WireGuard, optional). Default endpoints are
  built in; `warpEndpoints` or `DSH_ZEN_WARP_ENDPOINTS` can override them.
  WARP registration uses a lock, rate-limit backoff, and a last-good profile
  cache; a failed rotation restores the last good profile. `warpUpstreamProxy`
  is used only for registration, not tunnel traffic. Readiness requires a
  Cloudflare trace reporting `warp=on` or `warp=plus` with an exit IP, and
  rejects the exit when a direct probe detects another system WARP/VPN or the
  same exit IP. A 15-second health watchdog fails closed if the tunnel stops
  answering. The tunnel stops when DSH closes.

- **Tor** runs an app-owned Tor daemon with random loopback Socks/control
  ports, cookie authentication, `ClientOnly 1`, `AvoidDiskWrites 1`, and a
  `0600` config. Bridges (`obfs4`, `snowflake`, `meek_lite`, `webtunnel`,
  `conjure`) resolve `lyrebird` or `conjure-client` and run `tor
  --verify-config` before start. Switching modes stops the previous manager;
  warm tunnel state is not reused. Tor stops when DSH closes.

- **Rotation and recovery:** with WARP or Tor selected, `/rotateip` (alias
  `/rotate`) rotates the exit identity and verifies the IP change. Outcomes
  distinguish `rotated`, `same_ip`, `unverified`, `failed`, and `cancelled`.
  On Tor, each DSH session or spawned agent gets an isolated circuit via
  SOCKS authentication, so parallel sessions can use different exit IPs.
  Per-session recovery rotation advances only that session's circuit epoch and
  probes with the same session tag; global rotation uses `SIGNAL NEWNYM`.
  Watchdog, manual `/probe`, and wrong-route Tor checks reuse the latest tagged
  session circuit, and untagged probes do not overwrite the reported session
  exit. WARP shares one tunnel exit across sessions.
- **Limit handling:** when `opencode.ai` returns HTTP 429 or 403 naming
  `FreeUsageLimitError`, the recovery hook resets local usage counters, burns
  the current exit, rotates the tunnel, and optionally queues a hidden
  synthetic `continue` message. The rotation pool probe uses the exact
  accepted inference shape and OAuth identity. Verdicts are `pass`, `limited`,
  `auth`, `shape`, `rate-limit`, and `error`: only `pass` verifies an exit, and
  only `limited` burns or rotates one. Non-exit verdicts stop recovery without
  spending rotation budget or queuing another `continue`.
  Retry hints are read from `retry-after-ms`, `retry-after` seconds or HTTP
  date, JSON/SSE retry/reset fields, and duration phrases such as
  `Resets in 1h 15m`. Two distinct exits refusing with matching reset hints
  within 5 seconds, or two distinct exits refusing within 5 minutes, confirm a
  provider-wide shared-pool limit. While that window is active the service
  stops rotation, exit burning, and fallback switching, reports `step:
  pool-limit` with `retryAfterMs` and `poolLimitResetAt`, and resumes after
  reset expiry or a successful pass/request. `BudgetLimit` and
  `GoUsageLimitError` are treated as account-scoped and
  ignored. Recovery waves are capped at 5 attempts per wave by default, run
  one at a time, and share the persisted rolling-hour rotation cap of 30 per
  hour. After `fallbackAfterLimits` consecutive limits for a session (default
  5), the service tries the next usable lane in `fallbackChain` (default
  `[warp, tor]`, cyclic; `direct` only when explicitly listed). In Direct
  mode, when `autoReset: true` and `autoSwitch: true` (both default), a
  free-limit response tries WARP then Tor, persists only the working mode, and
  retries the request once; if both fail, it restores Direct and surfaces the
  limit. In WARP or Tor mode, recovery rotates the active tunnel and applies
  `autoRotate` and `autoContinue` (both default `true`).

- **Identity and fingerprint options:** `identityRotation` (default `true`)
  mints fresh OpenCode-shaped session, affinity, and cache identifiers per
  exit epoch. `fingerprintRotation` (default `true`) advances a fingerprint
  epoch that reseeds identity and fallback transport profiles. A stable
  identity carries a burned free-pool bucket across otherwise fresh exits, so
  these stay on unless the gateway rejects rotated identifiers.

- **Managed TLS transport:** managed `opencode.ai` requests use the pinned Bun
  v1.4.4 sidecar where available (the TLS fingerprint stock OpenCode and
  working forks use), with pinned `curl-impersonate` v2.3.2 as fallback.
  `impersonateTls` (default `true`) controls this path; without either binary,
  requests keep the plain Node `fetch` TLS. Direct mode uses Node `fetch`.
  Both managed helpers are SHA-256 verified.

- **Pool check on rotate:** `rotatePoolCheck` (default `true`) tests each new
  exit against the free-pool gate with one bounded streaming probe. A verified
  `pass` completes rotation; a `limited` verdict burns that exit and rotates
  again (up to 3 attempts per rotate call), unless a shared-pool window is
  already active or confirmed across distinct exits, in which case rotation
  stops without burning the confirming exit. `shape`, `auth`, `rate-limit`, and
  `error` verdicts stop with a non-retryable outcome instead of burning exits.

- **Resilience and diagnostics:** dependency installs are lock-protected and
  download from optional mirrors configured through
  `DSH_ZEN_DEPS_MIRROR_URLS`; every download is verified by SHA-256 and
  extracted safely. Managed helper versions are pinned: `usque` 5.0.0,
  `wireproxy` 1.1.3, `wgcf` 2.3.1, Tor Expert Bundle 16.0.1, Bun 1.4.4,
  `curl-impersonate` 2.3.2, and Tor pluggable transports. Existing binaries
  can be supplied with `DSH_ZEN_USQUE_BIN`, `DSH_ZEN_WIREPROXY_BIN`,
  `DSH_ZEN_WGCF_BIN`, `DSH_ZEN_TOR_BIN`, `DSH_ZEN_BUN_BIN`,
  `DSH_ZEN_CURL_IMPERSONATE`, `DSH_ZEN_LYREBIRD_BIN`, or
  `DSH_ZEN_CONJURE_CLIENT_BIN`. Tunnel children are supervised, reaped with
  DSH, and stripped of `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and
  `NO_PROXY` spellings. First-byte and stream-idle timeouts are enforced from
  settings; `toolWaitMs` is exposed but not yet enforced.

- **Status:** `/status`, `/route <url>`, `/probe [url]`, `/history`, and
  `/diagnostics` report the active route, phase, step, active technique, exit
  IP, exit health, fallback chain, auto-switch state, shared-pool status
  (`retryAfterMs`, `poolLimitResetAt`), readiness checklist, rotation history
  with probe verdicts, burned IPs, per-IP usage, and redacted debug data. `/probe` with no argument verifies the current exit; with a URL
  it probes that target through the active route. Diagnostics redact proxy
  credentials, bearer tokens, API-key-shaped strings, and token fields. They
  do not include prompts, request bodies, or API keys by default. The native
  settings page edits all 26 flat `zen-egress` fields live through DSH's config
  form model and shows a live status panel backed by owner-authenticated
  `GET /api/zen/status` and `POST /api/zen/action` routes. Status payloads
  omit WARP/Tor proxy endpoints and credentials.

- **Managed request identity:** managed OpenCode requests deliberately send
  the observed stock OpenCode CLI wire identity: `user-agent:
  opencode/prod/2.3.0/cli`, `x-opencode-client: cli`, OAuth bearer,
  `x-opencode-org-id`, valid 40-hex `x-opencode-project`, and four identical
  session headers (`x-opencode-session`, `x-opencode-session-id`,
  `x-session-affinity`, `x-session-id`) carrying a freshly minted `ses_` id.
  Bodies are compact JSON in observed key order (`model`, `messages`, `tools`,
  `stream`, `stream_options`, `max_completion_tokens`, `reasoning_effort`),
  without `prompt_cache_key` or `tool_choice`, and default to 32,000 max
  completion tokens. The adapter injects an `<env>` block containing
  `Working directory:` into the leading system message because the free
  gateway rejects prompts without it. Kilo Free also receives `HTTP-Referer:
  https://opencode.ai/` and `X-Title: opencode`. This is a provider-terms and
  identity risk, not a neutral transport detail; `/probe` and rotation use the
  same accepted shape.

### Known gaps and verification status

- **No live WARP or Tor validation is recorded in CI or tests.** Unit tests
  cover routing, gateway behavior, transport, verification, detection,
  identity, credentials, probe classification, Tor per-session circuits,
  persistence, readiness, recovery, diagnostics, and the `llm-zen`
  wire/catalog layer. There are no automated real DSH composition integration
  tests.
- **Manual DSH smoke check:** DSH `0.4.1-alpha.1` with the `zen` profile
  loaded a CI artifact and composed `zen-egress`, `llm-zen`, and
  `zen-client`. The native settings section renders all 26 fields, `/larp`
  opens that section, and the model selector lists `OpenCode Zen Free` and
  `Kilo Free`. Live provider completion and live WARP/Tor exits are recorded
  separately when verified in a deployment; CI does not perform them.
- **OpenCode OAuth requirement:** `opencode-zen` needs an active OpenCode OAuth
  credential with an organization id in the local OpenCode database. If it is
  missing or expired, the adapter returns a typed credential error; dsh-zen
  does not create or refresh that credential.
- **Tor verification fallback:** Tor readiness checks `check.torproject.org`
  first but falls back to a Cloudflare trace IP if that check fails. The
  fallback confirms an exit IP, not `IsTor: true`.
- **Per-session exits apply to Tor only.** WARP uses one shared tunnel exit.
  `direct` shares the machine's network exit. The service status snapshot
  shows the most recently verified exit IP, not a per-session exit table.
- **Alternative egress ideas are not implemented.** Psiphon, i2pd/I2P,
  proxy pools, residential/mobile proxies, SSH/VPS SOCKS, AWS, and edge relays
  are researched in [docs/alternatives.md](docs/alternatives.md); none is a
  native runtime lane. Only `direct`, `warp`, and `tor` are native.
- **`toolWaitMs` is exposed but not enforced.**
- **Image inputs are not supported.** The adapter sends text, reasoning, tool
  calls, and file-name markers; image blocks are not sent.
- **At-most-one-concurrent-request is a documented contract, not enforced.**
  The adapter and gateway do not currently provide an explicit concurrency
  queue or semaphore.
- **Unpublished registry packages:** install the CI-produced tarballs with the
  profile `pnpm.overrides` flow above until `dsh-zen-egress`, `dsh-zen-llm`,
  `dsh-zen-client`, and `dsh-zen` are published.
- **Windows ARM64:** no pinned WARP or Tor helper assets; Direct only.
- **No "unlimited" claim:** free pools enforce provider quotas and terms, and
  rotation may not overcome account-, session-, or fingerprint-bound limits.
  Provider-wide shared-pool refusals pause rotation and fail with
  `pool-limit` until reset; recovery does not burn exits against them.

## 💻 Command line

dsh-zen adds native DSH slash commands. Use them inside a DSH session or
through DSH's normal headless and web entry points. `/larp` opens the native
**dsh-zen** settings section, not a custom configuration dialog.

Useful commands:

| Command | What it does |
| --- | --- |
| `/larp` | Open the native **dsh-zen** settings section in DSH |
| `/mode <direct\|warp\|tor>` | Switch the managed-provider egress mode and persist the working mode |
| `/direct` | Switch to Direct mode |
| `/warp` | Switch to WARP mode |
| `/tor` | Switch to Tor mode |
| `/autoswitch [on\|off]` | Show or set Direct free-limit auto-switch to WARP/Tor |
| `/status` | Show mode, phase, active technique, exit IP, exit health, fallback chain, auto-switch, and readiness checklist |
| `/route <url>` | Preview the selected route for a URL without sending a request |
| `/probe [url]` | Verify the current exit, or probe an HTTP(S) URL through the active route |
| `/rotateip` (alias `/rotate`) | Rotate the active WARP or Tor exit and verify the IP change plus pool verdict |
| `/resetusage` | Clear local per-IP usage counters |
| `/burn [ip]` | Burn the current exit IP or a specific IP |
| `/history` | Show recent rotations, burned IPs, and usage records |
| `/diagnostics` | Print a redacted diagnostics report |

`/larp` returns a successful command result and the client listens for
`command/executed` to open the `dsh-zen` settings section through
`settingsNavigation`. The settings client registers its browser module through
`dsh.client` and exposes switches, segmented controls, and staged text, numeric,
and list fields for all 26 configuration fields. Its live status panel polls
`/api/zen/status` every 2 seconds, shows mode, phase, active technique, exit
IP, exit health, fallback chain, readiness, fixes, and errors, and sends
whitelisted actions to `/api/zen/action`.

### Configuration fields

The host settings namespace is the row id `zen-egress`. All fields are
`volatile` in the schema. Default values mirror
`packages/zen-egress/src/config.ts`:

| Field | Default | Meaning |
| --- | --- | --- |
| `mode` | `direct` | `direct`, `warp`, or `tor` |
| `warpProtocol` | `masque` | `masque` (`usque`) or `wireguard` (`wireproxy` + `wgcf`); no fallback |
| `warpEndpoints` | `[]` | Optional WARP endpoint pool override (`host:port`); empty uses built-ins |
| `warpUpstreamProxy` | `""` | Optional HTTP(S) proxy used only during WARP registration |
| `torBridges` | `[]` | Optional Tor bridge lines (`obfs4`, `snowflake`, `meek_lite`, `webtunnel`, `conjure`) |
| `autoReset` | `true` | Reset local usage counters as part of a recovery wave |
| `autoSwitch` | `true` | On an OpenCode free limit in Direct mode, try WARP then Tor and persist the working mode |
| `autoRotate` | `true` | Rotate the active WARP/Tor exit during recovery |
| `autoContinue` | `true` | Queue a hidden synthetic `continue` when rotation does not succeed |
| `maxRotationsPerHour` | `30` | Shared rolling-hour cap for manual and automatic rotations (1–1000) |
| `maxAttemptsPerWave` | `5` | Rotation attempts per recovery wave (1–20) |
| `retryDelayMs` | `1000` | Delay between rotation attempts (0–60,000) |
| `fallbackAfterLimits` | `5` | Consecutive free-limit failures per session before trying the next fallback lane (1–100) |
| `fallbackChain` | `[warp, tor]` | Ordered native failover lanes; cycles after the current lane. `direct` only when explicitly listed |
| `identityRotation` | `true` | Mint fresh OpenCode-shaped session/affinity/cache identifiers after rotation |
| `fingerprintRotation` | `true` | Advance fingerprint epoch after rotation; reseeds identity and fallback transport profiles |
| `rotatePoolCheck` | `true` | Probe each rotated exit with the exact accepted request; burn only `limited` exits and stop on non-exit verdicts |
| `impersonateTls` | `true` | Route managed opencode.ai requests through pinned Bun sidecar with curl-impersonate fallback |
| `streamFirstByteMs` | `90000` | Gateway/provider first-byte timeout (1,000–600,000) |
| `streamIdleMs` | `120000` | Provider SSE idle timeout (1,000–600,000) |
| `toolWaitMs` | `120000` | Reserved tool-wait timeout; exposed but not enforced |
| `opencodeZenEnabled` | `true` | Register and allow the `opencode-zen` route |
| `kiloFreeEnabled` | `true` | Register and allow the `kilo-free` route |
| `opencodeZenBaseUrl` | `https://opencode.ai/inference/openai/v1` | OpenCode Zen inference base URL |
| `kiloFreeBaseUrl` | `https://api.kilo.ai/api/gateway` | Kilo Free base URL |
| `catalogRefreshMinutes` | `60` | Zen catalog refresh interval (1–1440) |

Persistence lives under `$DSH_HOME/data/zen/egress`. `history.json` stores the
last 100 rotations, up to 200 burned identities, and up to 200 per-IP usage
records; `rotations.json` stores the rolling-hour cap timestamps. Writes are
locked and atomic with `0600` files and `0700` directories. Burned IPv4
identities expire after 24 hours. IPv6 identities are canonicalized to `/64`
and expire at the next UTC midnight plus 65 minutes. Managed helper binaries
and tunnel state also live under this data directory.

## 🧰 Features

|     | Feature | What you get |
| :-: | --- | --- |
| 🔑 | **Managed free providers** | OpenCode Zen Free (active local OpenCode OAuth credential) and Kilo Free (keyless) register as normal DSH LLM providers on `ctx.llm`. Not claimed as unlimited. |
| 🧩 | **Native DSH integration** | A real DSH bundle with `cordis.patch.yml`, native config schema, slash commands, and recovery hooks. Existing DSH providers, tools, MCP, plugins, and profiles stay intact. |
| ⚙️ | **Native settings page** | The `dsh-zen` settings section edits all 26 fields with switches, segmented controls, and staged form fields. `/larp` opens it through DSH navigation. A live status panel polls `/api/zen/status` every 2 seconds and offers mode, rotate, probe, retry, auto-switch, and reset actions through `/api/zen/action`. |
| 🌐 | **App-scoped routes** | Direct, WARP, and Tor managed-traffic routing without changing system network settings or other apps' connections. WARP excludes loopback/private LAN and ignores ambient `NO_PROXY`; Tor covers only `opencode.ai` and `*.opencode.ai`. Tor isolates per-session circuits. |
| 🔒 | **Fail-closed gateway** | Loopback-only gateway on an ephemeral port with a random per-start bearer token. Selected tunnel failures return a typed error or HTTP 503 instead of falling back to direct. |
| 🔄 | **Bounded recovery** | Free-limit detection, exact-shape pool probe verdicts, exit burning only on real limits, rotation with IP-change verification, capped waves, optional synthetic continuation, per-session limit streaks, cyclic fallback chain, and per-request dedupe. Direct mode can auto-switch to WARP then Tor (`autoSwitch`) and retry once. |
| 📊 | **Persistent state** | Rotation history with probe verdicts, burned IPv4/IPv6 identities, per-IP usage, rolling-hour rotation cap, and last-good WARP profiles survive restarts. |
| 🧅 | **Pinned tunnel helpers** | On-demand `usque`, `wireproxy`, `wgcf`, Tor Expert Bundle, pluggable transports, bridge support, Bun sidecar, and curl-impersonate with SHA-256 verification, lock-protected installs, mirrors, and binary overrides. |
| 🩺 | **Diagnostics and live status** | Live 2-second status panel with mode, technique, exit IP, exit health, fallback chain, readiness, and quick actions; redacted diagnostics, route preview, active-route probe, wrong-route detection, health watchdog, readiness checklist, and slash commands. |
| 🪟 | **Native DSH client module** | Browser plugin registers locale dictionaries and its settings section through the standard DSH client module loader. |

## 🔨 Build from source

You need Node.js `^24.22.3 || >=26.13.1` for DSH `0.4.1-alpha.1` (CI builds
on Node 24) and pnpm `10.15.0`.

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm test
```

The workspace packages compile with TypeScript and test with Vitest:

```bash
pnpm --filter dsh-zen-egress typecheck
pnpm --filter dsh-zen-llm typecheck
pnpm --filter dsh-zen-client typecheck
pnpm exec vitest run packages/zen-egress/tests
pnpm exec vitest run packages/llm-zen/tests
```

GitHub Actions runs `pnpm install --no-frozen-lockfile`, `pnpm typecheck`,
`pnpm build`, and `pnpm test` on Node 24 with pnpm 10.15.0 for pushes, pull
requests, and manual runs (`.github/workflows/ci.yml`). It then packs each
package from its own directory and uploads the four tarballs as the
`dsh-zen-packages` artifact. See the CI badge or Actions page for the latest
result.

The four packages are:

| Path | Package | Purpose |
| --- | --- | --- |
| `packages/dsh-zen` | `dsh-zen` | DSH bundle manifest, `cordis.patch.yml`, and inert entry point |
| `packages/zen-egress` | `dsh-zen-egress` | `zenEgress` service: loopback gateway, routing, tunnels, rotation, recovery, persistence, commands, watchdog |
| `packages/llm-zen` | `dsh-zen-llm` | `opencode-zen` and `kilo-free` adapters, SSE translation, error classification, catalog cache |
| `packages/zen-client` | `dsh-zen-client` | Browser client for the native `dsh-zen` settings section, locale files, and `/larp` navigation |

The `dsh-zen` bundle entry point is inert; the package's substance is
`cordis.patch.yml`. The bundle's `dsh.bundle.patch` points at that YAML, which
inserts the `zen-egress`, `llm-zen`, and `zen-client` rows with defaults
mirroring `packages/zen-egress/src/config.ts`.

Project references:

- [docs/project.md](docs/project.md) — plan, implementation status, and gaps
- [docs/mapping.md](docs/mapping.md) — DSH seam mapping and resolved decisions
- [docs/ledger.md](docs/ledger.md) — work ledger and verification notes
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) — third-party notices

## 💬 Community

Questions, bug reports, and feature requests are welcome through the
repository issue tracker.

[![Issues](https://img.shields.io/github/issues/148x/dsh-zen?style=for-the-badge&color=2EA44F&label=issues)](https://github.com/148x/dsh-zen/issues)

## ⚖️ Legal notice and disclaimer

dsh-zen is an independent community project. It is **not affiliated with,
endorsed by, or sponsored by** DeepSeek, DeepSeek Harness, OpenCode, Anomaly,
LarpCode, Kilo, Cloudflare, the Tor Project, or any AI model provider. All
product names, logos, and trademarks belong to their respective owners.

dsh-zen is provided **"as is"**, without warranty of any kind, express or
implied, including merchantability, fitness for a particular purpose, and
non-infringement. You use dsh-zen at your own risk. To the maximum extent
permitted by applicable law, the maintainers and contributors are not liable
for any direct, indirect, incidental, special, consequential, or punitive
damages, including data loss, lost profits, account suspension, service
termination, or any other harm arising from the use of or inability to use
dsh-zen.

By downloading or using dsh-zen, you agree to this notice. If you do not
agree, do not use dsh-zen.

You are responsible for how you use dsh-zen. That includes following the terms
of service of any AI provider or other service you connect, respecting
copyright and other rights, and complying with the laws that apply to you.
dsh-zen does not include or grant access to any AI account, API key, or paid
service. The managed providers send prompts to third-party free gateways:

- **OpenCode Zen** — <https://opencode.ai/docs/zen/>; also check OpenCode's
  current terms and privacy policy.
- **Kilo Free** — <https://kilo.ai/terms> and <https://kilo.ai/privacy>;
  gateway docs at <https://kilocode.ai/docs/gateway>.

Free pools may log prompts or use them to improve services. Availability,
limits, and model catalogs are controlled by the providers, not dsh-zen.
Rotating exit IPs to reset free-tier quotas can violate a provider's terms.
You accept that risk. dsh-zen does not provide credential sharing or
paid-account bypasses, and it does not guarantee unrestricted access.
Third-party software and service notices are listed in
[THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).

Nothing in this notice excludes or limits liability that cannot be excluded or
limited under applicable law. If you are a consumer in the EU/EEA, your
mandatory statutory rights are not affected.

The source code in this repository is available under the MIT License; see
[LICENSE](./LICENSE).

### Takedown and removal policy

We respect the rights of other projects and rights holders. If a rights
holder, DeepSeek, or GitHub asks us to remove material, or to remove or
disable a feature, we will do so promptly. If you believe something in this
repository infringes your rights, please contact us through the repository's
issue tracker.

## 🙏 Credits

dsh-zen is modeled on **LarpCode**, which is itself a community fork of
**OpenCode**. Credit for the original egress, rotation, and free-provider
behavior and ideas goes to the LarpCode and OpenCode authors.

- DeepSeek Harness: <https://github.com/deepseek-ai/deepseek-harness>
- LarpCode: <https://github.com/Tazmyan/LarpCode>
- OpenCode: <https://github.com/anomalyco/opencode>
- Arcode IP-rotation reference: <https://github.com/e2sy/arcode-opensource/blob/main/docs/IP-ROTATION.md>

Third-party components and service notices are listed in
[THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).

---

<div align="center">

**dsh-zen** · DeepSeek Harness plugin bundle 🔌 · Direct/WARP/Tor 🌐 · MIT licensed

[📥 Install](#-download) · [🐛 Issues](https://github.com/148x/dsh-zen/issues) · [💻 DSH](https://github.com/deepseek-ai/deepseek-harness)

</div>
