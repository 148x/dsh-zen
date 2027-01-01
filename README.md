<div align="center">

# dsh-zen

**Free AI models and app-scoped egress, natively inside DeepSeek Harness.**
DSH plugin bundle for OpenCode Zen free models and Kilo Free, with Direct, WARP, and Tor routing, exit rotation, and bounded free-limit recovery.

[![CI](https://img.shields.io/github/actions/workflow/status/148x/dsh-zen/ci.yml?branch=main&style=flat-square&label=ci)](https://github.com/148x/dsh-zen/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-2EA44F?style=flat-square)](./LICENSE)
[![DeepSeek Harness](https://img.shields.io/badge/DeepSeek%20Harness-%3E%3D0.4.1--alpha.1-1F2328?style=flat-square)](https://github.com/deepseek-ai/deepseek-harness)
[![Node](https://img.shields.io/badge/node-%3E%3D22.18.0-339933?style=flat-square&logo=node.js&logoColor=white)](#-build-from-source)
[![Providers](https://img.shields.io/badge/providers-OpenCode%20Zen%20%7C%20Kilo%20Free-0078D4?style=flat-square)](#-first-launch)

[📥 Download](#-download) · [🧰 Features](#-features) · [💻 Command line](#-command-line) · [🔨 Build from source](#-build-from-source) · [💬 Community](#-community)

</div>

dsh-zen is an open-source [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
(DSH) plugin bundle inspired by
[LarpCode](https://github.com/Tazmyan/LarpCode). It adds keyless free model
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
It is currently installed from a workspace checkout; the four workspace
packages are not yet published to a package registry.

| Platform | Direct | WARP | Tor | How to install |
| --- | :---: | :---: | :---: | --- |
| 🐧 Linux x64 / ARM64 | ✅ | ✅ | ✅ | DSH bundle from checkout |
| 🍎 macOS x64 / ARM64 | ✅ | ✅ | ✅ | DSH bundle from checkout |
| 🪟 Windows x64 | ✅ | ✅ | ✅ | DSH bundle from checkout |
| 🪟 Windows ARM64 | ✅ | — | — | Direct only with pinned assets |

- **Direct** uses the normal DSH connection.
- **WARP and Tor** download pinned helper binaries on demand, verify SHA-256
  checksums, and store them under the dsh-zen data directory without admin
  rights.
- **Windows ARM64** has no `usque`, `wireproxy`, `wgcf`, or Tor Expert Bundle
  asset in the current manifest. Use Direct there.

### 💻 Install from a checkout

Requirements:

- Node.js `>=22.18.0` (CI runs on Node 24).
- pnpm `10.15.0`.
- A DSH installation matching the workspace peer ranges (DSH
  `0.4.1-alpha.1` contracts in the current manifests).

Build the workspace and add the bundle to a DSH profile:

```bash
git clone https://github.com/148x/dsh-zen.git
cd dsh-zen
pnpm install
pnpm typecheck
pnpm build
dsh plugin --profile zen add ./packages/dsh-zen
dsh --profile zen
```

Check the composed profile before launching:

```bash
dsh --profile zen --dump-config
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
> dsh-zen is not yet published to a registry. The `dsh-zen` bundle depends on
> `dsh-zen-egress`, `dsh-zen-llm`, and `dsh-zen-client` through `workspace:*`
> ranges. A registry install will require publishing those packages first.
> Run the commands above only from a trusted checkout. Helper downloads are
> pinned and SHA-256 verified, but the workspace build is not code-signed.

> [!TIP]
> 🏹 **Standalone packages:** use the `dsh-zen` bundle for normal installs.
> The standalone packages do not declare `dsh.bundle`, so `dsh plugin add`
> does not add a layer for them by themselves. Mount matching rows manually in
> a custom profile and keep their peer packages aligned with the host DSH.

## 🔄 Updates

- **Workspace install** — update the checkout, rebuild, and restart DSH:

  ```bash
  git pull
  pnpm install
  pnpm build
  ```

  Reinstall the bundle with `dsh plugin --profile zen add ./packages/dsh-zen`
  after dependency or manifest changes. Rotation history, burned IPs, usage
  records, and helper binaries under `$DSH_HOME/data/zen/egress` are kept.

- **No release feed yet** — there is no built-in updater or published release
  channel. GitHub Actions verifies the repository on pushes and pull requests.

- **Provider catalogs** — the OpenCode Zen free catalog refreshes lazily and
  is cached for `catalogRefreshMinutes` (default 60). A failed refresh keeps
  the last good catalog and falls back to the built-in list. Kilo Free uses the
  fixed `kilo-auto/free` model route.

## 🚀 First launch

dsh-zen registers two keyless providers in DSH. Open **DSH Settings**, select
the **dsh-zen Egress & Free Models** section, or run `/larp` in a DSH session.
No API key is required for the anonymous free routes.

- **OpenCode Zen Free (`opencode-zen`)** — uses
  `https://opencode.ai/zen/v1` by default. Models with zero declared cost, a
  `-free` ID, or the `big-pickle` ID appear in the normal DSH model catalog.
- **Kilo Free (`kilo-free`)** — exposes one route, model `kilo-auto/free`,
  against `https://api.kilo.ai/api/gateway` by default.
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
  When `opencode.ai` returns HTTP 429 or 403 with a body naming
  `FreeUsageLimitError`, the recovery hook can reset local usage counters,
  burn the current exit, rotate the tunnel, and optionally queue a hidden
  synthetic `continue` message. `BudgetLimit` and `GoUsageLimitError` are
  treated as account-scoped and ignored. Recovery waves are capped at 5
  attempts per wave by default, run one at a time, and share the persisted
  rolling-hour rotation cap of 30 per hour. `autoReset: true`, `autoRotate:
  true`, and `autoContinue: true` are the current schema defaults; recovery
  only runs in ready WARP or Tor modes, never in Direct. Set `autoReset:
  false`, `autoRotate: false`, or `autoContinue: false` in the native settings
  page or profile YAML to disable those parts. Manual and automatic rotations
  share the same cap.

- **Identity and fingerprint options:** `identityRotation` (default `false`)
  reseeds OpenCode-shaped session, affinity, and cache identifiers after
  rotation. `fingerprintRotation` (default `false`) advances a fingerprint
  epoch that reseeds identity headers; the transport still uses Node `fetch`
  headers. These options do not guarantee that provider-bound limits reset.

- **Resilience and diagnostics:** dependency installs are lock-protected and
  download from optional mirrors configured through
  `DSH_ZEN_DEPS_MIRROR_URLS`; every download is verified by SHA-256 and
  extracted safely. Managed helper versions are pinned: `usque` 5.0.0,
  `wireproxy` 1.1.3, `wgcf` 2.3.1, Tor Expert Bundle 16.0.1, and
  `curl-impersonate` 2.3.2. Existing binaries can be supplied with
  `DSH_ZEN_USQUE_BIN`, `DSH_ZEN_WIREPROXY_BIN`, `DSH_ZEN_WGCF_BIN`,
  `DSH_ZEN_TOR_BIN`, `DSH_ZEN_CURL_IMPERSONATE`, `DSH_ZEN_LYREBIRD_BIN`, or
  `DSH_ZEN_CONJURE_CLIENT_BIN`. Tunnel children are supervised, reaped with
  DSH, and stripped of `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and
  `NO_PROXY` spellings. First-byte and stream-idle timeouts are enforced from
  settings; `toolWaitMs` is exposed but not yet enforced.

- **Status:** `/status`, `/route <url>`, `/probe <url>`, `/history`, and
  `/diagnostics` report the active route, phase, step, exit IP, readiness
  checklist, rotation history, burned IPs, per-IP usage, and redacted debug
  data. Diagnostics redact proxy credentials, bearer tokens, API-key-shaped
  strings, and token fields. They do not include prompts, request bodies, or
  API keys by default. The native settings page edits all 21 flat
  `zen-egress` fields live through DSH's config form model.

- **Managed request identity:** managed requests deliberately send
  OpenCode-shaped wire headers instead of DSH's generic attribution headers:
  `x-opencode-client: opencode`, OpenCode-shaped session and affinity
  headers, and `user-agent: opencode/unknown/2.3.0/opencode`. The source
  documents this as a deliberate deviation because `opencode.ai`'s free
  gateway can reject generic or older User-Agents with
  `FreeUsageLimitError`. Kilo Free also receives `HTTP-Referer:
  https://opencode.ai/` and `X-Title: opencode`. This is a provider-terms and
  identity risk, not a neutral transport detail. There is no request-parity
  harness claiming byte parity with stock DSH or OpenCode.

### Known gaps and verification status

- **No live WARP or Tor validation is recorded in CI or tests.** Unit tests
  cover routing, gateway behavior, transport, verification, detection,
  identity, persistence, readiness, recovery, diagnostics, and the
  `llm-zen` wire/catalog layer. There are no real DSH composition integration
  tests.
- **Tor verification fallback:** Tor readiness checks `check.torproject.org`
  first but falls back to a Cloudflare trace IP if that check fails. The
  fallback confirms an exit IP, not `IsTor: true`.
- **`curl-impersonate` is pinned but not invoked.** The current provider
  transport uses Node `fetch` through the loopback gateway.
- **`toolWaitMs` is exposed but not enforced.**
- **Image inputs are not supported.** The adapter sends text, reasoning, tool
  calls, and file-name markers; image blocks are not sent.
- **At-most-one-concurrent-request is a documented contract, not enforced.**
  The adapter and gateway do not currently provide an explicit concurrency
  queue or semaphore.
- **Unpublished registry packages:** install from a workspace checkout until
  `dsh-zen-egress`, `dsh-zen-llm`, `dsh-zen-client`, and `dsh-zen` are
  published.
- **Windows ARM64:** no pinned WARP or Tor helper assets; Direct only.

## 💻 Command line

dsh-zen adds native DSH slash commands. Use them inside a DSH session or
through DSH's normal headless and web entry points. `/larp` opens the native
**dsh-zen** settings section, not a custom configuration dialog.

Useful commands:

| Command | What it does |
| --- | --- |
| `/larp` | Open the native **dsh-zen** settings section in DSH |
| `/mode <direct\|warp\|tor>` | Switch the managed-provider egress mode |
| `/status` | Show mode, phase, exit IP, and readiness checklist |
| `/route <url>` | Preview the selected route for a URL without sending a request |
| `/probe <url>` | Probe an HTTP(S) URL through the active route |
| `/rotateip` (alias `/rotate`) | Rotate the active WARP or Tor exit and verify the IP change |
| `/resetusage` | Clear local per-IP usage counters |
| `/burn [ip]` | Burn the current exit IP or a specific IP |
| `/history` | Show recent rotations, burned IPs, and usage records |
| `/diagnostics` | Print a redacted diagnostics report |

`/larp` returns a successful command result and the client listens for
`command/executed` to open the `dsh-zen` settings section through
`settingsNavigation`. The settings client registers its browser module through
`dsh.client` and exposes switches, segmented controls, and staged text, numeric,
and list fields for all 21 configuration fields.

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
| `autoRotate` | `true` | Rotate the active WARP/Tor exit during recovery |
| `autoContinue` | `true` | Queue a hidden synthetic `continue` when rotation does not succeed |
| `maxRotationsPerHour` | `30` | Shared rolling-hour cap for manual and automatic rotations (1–1000) |
| `maxAttemptsPerWave` | `5` | Rotation attempts per recovery wave (1–20) |
| `retryDelayMs` | `1000` | Delay between rotation attempts (0–60,000) |
| `identityRotation` | `false` | Reseed OpenCode-shaped session/affinity/cache identifiers after rotation |
| `fingerprintRotation` | `false` | Advance fingerprint epoch after rotation; reseeds identity headers |
| `streamFirstByteMs` | `90000` | Gateway/provider first-byte timeout (1,000–600,000) |
| `streamIdleMs` | `120000` | Provider SSE idle timeout (1,000–600,000) |
| `toolWaitMs` | `120000` | Reserved tool-wait timeout; exposed but not enforced |
| `opencodeZenEnabled` | `true` | Register and allow the `opencode-zen` route |
| `kiloFreeEnabled` | `true` | Register and allow the `kilo-free` route |
| `opencodeZenBaseUrl` | `https://opencode.ai/zen/v1` | OpenCode Zen base URL |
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
| 🔑 | **Keyless free providers** | OpenCode Zen Free and Kilo Free register as normal DSH LLM providers on `ctx.llm`; no API key is required. Not claimed as unlimited. |
| 🧩 | **Native DSH integration** | A real DSH bundle with `cordis.patch.yml`, native config schema, slash commands, and recovery hooks. Existing DSH providers, tools, MCP, plugins, and profiles stay intact. |
| ⚙️ | **Native settings page** | The `dsh-zen` settings section edits all 21 fields with switches, segmented controls, and staged form fields. `/larp` opens it through DSH navigation. |
| 🌐 | **App-scoped routes** | Direct, WARP, and Tor managed-traffic routing without changing system network settings or other apps' connections. WARP excludes loopback/private LAN and ignores ambient `NO_PROXY`; Tor covers only `opencode.ai` and `*.opencode.ai`. |
| 🔒 | **Fail-closed gateway** | Loopback-only gateway on an ephemeral port with a random per-start bearer token. Selected tunnel failures return a typed error or HTTP 503 instead of falling back to direct. |
| 🔄 | **Bounded recovery** | Free-limit detection, exit burning, rotation with IP-change verification, capped waves, optional synthetic continuation, and per-request dedupe. Automatic recovery runs only in ready WARP/Tor modes. |
| 📊 | **Persistent state** | Rotation history, burned IPv4/IPv6 identities, per-IP usage, rolling-hour rotation cap, and last-good WARP profiles survive restarts. |
| 🧅 | **Pinned tunnel helpers** | On-demand `usque`, `wireproxy`, `wgcf`, Tor Expert Bundle, pluggable transports, and bridge support with SHA-256 verification, lock-protected installs, mirrors, and binary overrides. |
| 🩺 | **Diagnostics** | Redacted diagnostics, route preview, active-route probe, wrong-route detection, 15-second health watchdog, readiness checklist, and slash commands. |
| 🪟 | **Native DSH client module** | Browser plugin registers locale dictionaries and its settings section through the standard DSH client module loader. |

## 🔨 Build from source

You need Node.js `>=22.18.0` and pnpm `10.15.0`.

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
requests, and manual runs (`.github/workflows/ci.yml`). The latest verified
CI run passed at commit `4b0e2d8` for the workspace typecheck, build, and
unit tests.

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
