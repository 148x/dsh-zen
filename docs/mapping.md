# dsh-zen implementation mapping

Living map of DSH seams and LarpCode references for the workstreams in
[project.md](project.md). Update this file as mapping passes complete.

## Status

| Pass | Scope | State |
| --- | --- | --- |
| M1 | DSH LLM provider, catalog, plugin composition | Mapped; implemented in `packages/llm-zen` |
| M2 | DSH settings, Web UI, CLI, profiles, data dirs, packaging | Mapped; bundle/config/commands and native settings client implemented |
| M3 | DSH retry, failures, streaming, recovery/injection | Mapped; recovery hook implemented with provider/mode/host filter |
| M4 | Tunnel lifecycle, WARP/Tor helpers, dependencies, supervisor | Mapped; implemented in `packages/zen-egress`, live checks pending |
| M5 | Rotation/state/persistence contract | Mapped; implemented in `packages/zen-egress`, live checks pending |

## Implementation snapshot (2027-01-02)

- `packages/llm-zen` (`dsh-zen-llm`) implements `opencode-zen` and `kilo-free`
  on `ctx.llm`, with OAuth credential loading, free-catalog filtering, fallback
  record list, observed OpenCode CLI wire parity (UA, headers, session id
  minting, compact body key order, `<env>`/`Working directory:` prompt block),
  SSE translation, reasoning, tool calls, usage, cancellation, and typed
  failures. Images are not supported. Its 2 spec files cover wire shaping,
  identity, credentials, error classification, streaming, catalog filtering,
  and caching.
- `packages/zen-egress` (`dsh-zen-egress`) implements the `zenEgress` service,
  loopback gateway, router, Direct/WARP/Tor managers, pinned dependency install
  (including Bun sidecar with `curl-impersonate` fallback), exact-shape pool
  probe verdicts, shared-pool persistent-limit detection with retry hints,
  latest tagged Tor session exit probing, per-session Tor circuit
  isolation/rotation, cyclic fallback chain, rotation/recovery engine,
  persistence, redacted diagnostics, and slash commands. Its 17 spec files
  cover the implemented modules; no live WARP/Tor check is recorded in CI. `zenEgress.noteTokens` is called once per successful
  stream with parsed token usage or 0. `shouldHandleLimit` filters provider,
  mode, and host in the service recovery hook.
- `packages/dsh-zen` (`dsh-zen`) is the bundle package with
  `dsh.bundle.patch: ./cordis.patch.yml`. Its patch inserts `zen-egress`,
  `llm-zen`, and `zen-client` rows with all 26 `zen-egress` defaults.
- `packages/zen-client` (`dsh-zen-client`) ships the native settings section
  id `dsh-zen`, bound to config namespace `zen-egress`; `/larp` opens it
  through `command/executed` and `settingsNavigation`. `lib/client.js` renders
  all 26 fields plus exit health/fallback status; locale metadata files live in
  `locale/`.
- Current config is the flat 26-field schema in
  `packages/zen-egress/src/config.ts`, with default OpenCode base URL
  `https://opencode.ai/inference/openai/v1`, `fallbackAfterLimits: 5`, and
  cyclic `fallbackChain: [warp, tor]`. Persistence uses
  `$DSH_HOME/data/zen/egress`; history caps are 100 rotations, 200 burned
  identities, and 200 usage entries.
- Gaps recorded in the root README: `toolWaitMs` is not enforced; per-session
  fresh exits apply to Tor only; status shows only the latest verified exit;
  alternative egress ideas are researched in [alternatives.md](alternatives.md)
  and are not native lanes.
- Verification: GitHub Actions verifies typecheck, build, tests, and packed
  artifacts for the current commit. A manual DSH `0.4.1-alpha.1` smoke check
  loaded the CI `dsh-zen-packages` artifact and verified profile composition,
  the native `dsh-zen` settings section, `/larp`, and the `OpenCode Zen Free`
  and `Kilo Free` model selector entries. Live deployment results are recorded
  in `context.md`.

## M1: DSH LLM provider and plugin composition

### Core seam

- `LlmRuntime`, service key `ctx.llm`:
  `deepseek-harness/packages/llm/llm/src/index.ts`.
- `LlmAdapter` base class: `packages/llm/llm/src/index.ts:198`.
- Required method: `stream(options: GenerateOptions): AsyncIterable<StreamChunk>`
  at `index.ts:292`.
- Optional methods: `providerInfo`, `providerRetryPolicy`,
  `imageRequestPricing`, `imageRequestTarget`, `listModels`, `resolveModel`,
  `prepareCall`.
- Registration: `ctx.llm.registerAdapter(providers, adapter)` at
  `index.ts:391`. Registration is effect-scoped and duplicate routes throw;
  multi-route registration is all-or-nothing.
- Request routing: `options.provider` selects the adapter route;
  `options.model` is the provider model ID.
- Stream interception: `llm/stream` waterfall at `index.ts:79` wraps every
  model call.
- Discovery: `listModels(provider)` at `index.ts:708`;
  `resolveModelInfo` at `index.ts:763`.

### Adapter contract

Source: `packages/llm/llm/src/types.ts` and
`docs/cookbook/adding-an-llm-adapter.md`.

- `StreamChunk` union: `types.ts:506`.
- `GenerateOptions`: `types.ts:581`; `FinishReason`: `types.ts:182`;
  `TokenUsage`: `types.ts:192`; `LlmModelInfo`: `types.ts:379`;
  `LlmResolvedModelInfo`: `types.ts:464`; `LlmFailure`: `types.ts:52`.
- Emit `usage` before `finish`; nothing after `finish`. Buffer terminal
  chunks until end-of-stream to preserve protocol order.
- Stream tool calls with raw JSON `argumentsDelta`; allocate block `index` in
  first-seen order.
- Errors either throw `LlmError` with a stable code or end with
  `finish {kind:'error'|'aborted'}`. Unsupported request fields throw
  `UNSUPPORTED_OPTION`.
- Honor `options.signal`.
- Native follow-up state belongs in `finish.replayState`; the runtime exposes
  it only to the same adapter instance.
- Implement `resolveModel()` for context/reasoning metadata and ordered opaque
  reasoning effort IDs.

Minimal plugin:

```ts
class MyAdapter extends LlmAdapter {
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> { /* ... */ }
}

export const name = 'llm-myprovider'
export const inject = ['llm']
export const Config: z<Config> = z.object({ /* fields */ })
export function apply(ctx: Context, config: Config) {
  ctx.llm.registerAdapter(['my-provider'], new MyAdapter(/* ... */))
}
```

### Existing adapters

- `dsh-llm-deepseek`: direct HTTP/SSE adapter with `eventsource-parser`;
  adapter at `packages/llm/llm-deepseek/src/adapter.ts:28`.
- `dsh-llm-deepseek-api-key`: route `deepseek-official`, `inject =
  ['llm','deepseekAuth']`; `packages/llm/llm-deepseek-api-key/src/index.ts`.
- `dsh-llm-pi-ai`: multi-provider adapter at
  `packages/llm/llm-pi-ai/src/index.ts`; provider row plugin at
  `packages/llm/llm-pi-ai/src/provider-row.ts`; header waterfall
  `llm-pi-ai/request-headers` at `index.ts:69`; adapter `streamSimple` at
  `src/adapter.ts:487`. Provider config has `baseURL`, `api`, `headers`,
  `models`, `modelOverrides`, `compat`, `retryPolicy`.
- pi-ai catalog already contains `opencode` and `opencode-go` IDs, but no
  `opencode.ai` endpoint or Kilo Free entry; DSH has no built-in OpenCode Zen
  or Kilo provider.

### DSH proxy and transport context

- `@deepseek-ai/dsh-http-proxy` owns global env proxy installation:
  `packages/util/http-proxy/src/install.ts` — `proxyRouteFor` line 80,
  `installProxyFromEnvironment` line 319, `createRouteDispatcher`,
  `proxyEnvironmentForChild`, `clearedProxyEnv`.
- Existing adapters use `fetch` or SDKs over global `fetch`. A dedicated
  adapter can use a custom dispatcher or loopback gateway without altering
  other providers.

### Plugin/package composition

- Manifest types: `packages/util/package-manifest/src/types.ts`
  (`DshPackageManifest` line 8, `dsh.bundle` line 36, `dsh.profile` line 38,
  bundle `patch` line 71, profile `bundles` line 81).
- Profile loading/composition: `packages/boot/app-boot/src/profile.ts` —
  `bundlePatchFiles` line 44, `loadProfileDirectory` line 786,
  `loadProfile` line 837, `composeEntries` line 866. Profile directory is
  `$DSH_HOME/profiles/<name>/` with `package.json` + `cordis.patch.yml`.
- Patch format: `vendor/include/src/patch.ts` (`insert`, patch by ID,
  overrides). Entry options: `vendor/loader/src/config/entry.ts:10` (`id`,
  `name`, `config`, `group`, `disabled`, `inject`).
- Examples: `apps/web/tests/fixtures/plugins/demo-composer-shortcuts/`
  (`package.json`, `cordis.patch.yml`), `fixture-bundle`.
- Plugin author docs: `docs/user/develop/practice/llm-adapter.md`,
  `docs/user/develop/basic/publish.md`, `docs/user/develop/basic/config.md`,
  `docs/cordis-tutorial/01-first-plugin.md`.

### Tooling

- Root `package.json`: pnpm `11.28.5`; Node engines
  `^24.22.3 || >=26.13.1`; tests `vitest run` under `tests/*.spec.ts`;
  package manager workspace globs `packages/*/*`.
- Existing environment currently has Node `v22.24.0` and no pnpm/corepack;
  toolchain setup is required before running repository gates.

## M2: DSH settings, Web UI, CLI, profiles, data dirs, packaging

### Package, profile, bundle

- Package conventions: `docs/cookbook/adding-a-package.md`,
  `packages/AGENTS.md`. Private workspace package, root version, ESM, `main:
  lib/index.js`, `types: lib/types/index.d.ts`, `@deepseek-ai/cordis` peer +
  dev, schemastery dependency, exact `files` list, add tsconfig reference in
  `tsconfig.host.json` or `tsconfig.client.json`, run
  `pnpm run gen-tsconfig-paths`.
- Function plugin exports `name`, `inject`, `Config`, `apply` (no default
  export). Service packages default-export service class. All registration
  through `ctx.effect()`/`ctx.on()`. Minimal adapter example:
  `packages/experimental/llm-mock/src/index.ts`.
- Display metadata `locale/en.json` (`meta.title/description/detail`), first
  party locales required (`ja/es/fr/de/ru/pt`, optional `zh`), icon optional;
  verify with `pnpm run verify-package-meta`.
- Bundle manifest `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`;
  patch inserts package rows; dependencies in bundle package. Examples:
  `packages/bundle/base/package.json`,
  `packages/bundle/web-app/package.json`,
  `packages/experimental/badge-skill-bundle/cordis.patch.yml`.
- Profile lives at `$DSH_HOME/profiles/<name>/package.json` with
  `dsh.profile.bundles` plus `cordis.patch.yml`. Layer order: bundle patches,
  profile patch, `$DSH_HOME/cordis.patch.yml`, `--patch` overlays; later row
  config replaces earlier whole config (no deep merge). Local source overlay
  example `packages/experimental/inspector/cordis.source.patch.yml`.
- Install external/local plugin: `dsh plugin --profile <name> add ./pkg`.
  Manifest types: `packages/util/package-manifest/src/types.ts`.
  `resolveProfileDir` at `packages/boot/app-boot/src/profile.ts:183`,
  `ctx.profileContext` at `packages/boot/app-boot/src/profile-context.ts:15`.

### Settings and Web UI

- Host plugin `Config` fields marked `.volatile()` get a settings namespace;
  namespace is profile entry `id`. Secret fields use
  `.role('secret')`/`.role('credential-ref')`. Cookbook:
  `docs/cookbook/adding-a-settings-card.md`.
- `SettingsForms` service at `packages/settings/settings/src/index.ts`
  (`describe`, `update`, `replace`, `mutate`, conflict code
  `SETTINGS_CONFLICT`, event `settings/document-updated`). Wire types in
  `packages/settings/settings/src/types.ts`. Remote namespace
  `ctx.remote.settings` from `packages/api/settings-controller/src/index.ts`;
  remote reads force secret redaction.
- Client base package `packages/client/ui-settings`: injects
  `['remote','remote:settings']`, provides `ctx.configForms` and
  `ctx.settingsSchema`, watches `settings/document-updated`, and exposes
  `ConfigForm` (`getSnapshot`, `subscribe`, `mutate`, `set`, `unset`,
  `whileServed`).
- Settings slots in
  `packages/client/ui-settings/src/client/contract/slots.ts`:
  `settings.section`, `settings.section.view`, `settings.section.icon`,
  `settings.general.*`. `ui-settings-general` owns shell; plugin manager
  renders matching section rows.
- Simple full plugin example: `packages/client/ui-settings-shell` (inert Host
  `src/index.ts`, `package.json` `dsh.client` manifest, browser
  `src/client/index.ts`, localized strings, `plugins.item` slot). Client
  bundles built through `packages/client/tsdown.client.ts`; web bundle rows in
  `packages/bundle/web-app/cordis.patch.yml` and dependencies in
  `packages/bundle/web-app/package.json`. Client UI copy must be localized;
  `verify-client-ui-i18n` rejects hardcoded copy.

### Data directories, locks, atomic writes

- Home helpers `packages/util/home-paths/src/index.ts`:
  `resolveDshHome` (`$DSH_HOME` or `~/.dsh`), `dshHomePath`,
  `dshPath(category, ...segments)` with categories
  `config|data|state|cache|backup` → `$DSH_HOME/<category>/<owner>/...` (owner
  is package dir name without `@deepseek-ai/dsh-`), `dshCachePath`.
  app-boot provides `ctx.dshHomePath` and `ctx.dshPath` at
  `packages/boot/app-boot/src/index.ts:1378-1379`.
- Profile directory via `resolveProfileDir`/`ctx.profileContext`.
- Credentials store `packages/credentials/credentials-local/src/index.ts`:
  `$DSH_HOME/.credentials.yaml`, mode `0600`, `withFileLock`, refs/records;
  service `ctx.credentials` (`set/unset/describe`, record operations).
- Locks and atomic writes: `packages/util/atomic-write/src/index.ts` —
  `writeFileAtomic(filename, content, {mode})`, `withFileLock(filename, op,
  {waitMs, signal})`, `<filename>.lock`, exit takeover,
  `FILE_LOCK_TIMEOUT`. Use these instead of custom lock files.

### CLI and slash commands

- Slash commands via `ctx.commands.register({ name, description, input?,
  recordInput?, handler })` in
  `packages/interaction/commands/src/index.ts`; returns disposer; result
  `{kind:'success', text?, sourceEventSeq?}` or `{kind:'error', text}`;
  commands append `command/run`/`command/done`, never create a model message.
  Examples `packages/feedback/command-feedback/src/index.ts`,
  `packages/compaction/command-compact/src/index.ts`.
- CLI arguments use `ctx.cmdlineArgs` + `parseCmdline` from
  `@deepseek-ai/dsh-cmdline`; examples in `packages/bundle/*/src/startup.ts`.
  Only `dsh` profiles launch apps; do not add a package bin/executable.
  Diagnostics/status should use a mounted plugin CLI/flag or slash command.

### Background host service and process lifecycle

- Host service: default-export class extending `Service` (or
  `TypertRemoteService`), `super(ctx, 'name')`, `static inject`, `static
  Config`, `[Service.init]()` async readiness, resources/registrations in
  `ctx.effect()`, await quiescence on disposal; use fiber getters
  `isLive`/`isReady`/`isDisposed`; no module-global mutable state.
- `WebServer` (`packages/host/webserver/src/index.ts`) registers routes
  through `ctx.webServer.register(route)` (effect-scoped; auth default
  `'required'`); host route example `packages/host/open-in-app/src/index.ts`.
- Subprocess seam `packages/subprocess/subprocess/src/{index.ts,types.ts}`:
  `ctx.subprocess.resolveExecutable`, `spawn(spec)`, `spawnTerminal(spec)`,
  `SubprocessHandle { stdin, stdout, stderr, control, collected, done,
  terminate(), waitForExit() }`. Explicit env merges after
  `scrubbedParentEnv()` strips secrets and `DSH_*`; pass `undefined` to remove
  ambient keys. Local runtime tracks managed processes and terminates on
  disposal/parent exit. Examples: `packages/experimental/worktree/src/process.ts`,
  `packages/experimental/exec-host-local/src/index.ts`,
  `packages/lsp/lsp-stdio/src/index.ts`.
- Long-running work must cancel and await quiescence in `ctx.effect`
  disposers; startup failures clean up before rejecting.

### Tooling and tests

- Unit specs under `<pkg>/tests/**/*.spec.ts`; Vitest via tsconfig paths
  resolves workspace sources. Real-composition Loader tests required for
  product-visible plugins. Coverage gate 100% per-file over package `src/`
  (exclusions apply); focused command:
  `pnpm exec vitest run <spec> --coverage --coverage.include='packages/<group>/<pkg>/src/**/*.ts'`.
- Test support packages: `dsh-loader-smoke`, `dsh-agent-loop-testkit`,
  `dsh-llm-replay`, `dsh-client-test-runtime`, `dsh-remote-mock`.
- Relevant root gates: `typecheck`, `lint`, `test:docs`, `hygiene`,
  `verify-package-meta`, `verify-cordis-config`, `verify-client-ui-i18n`,
  `verify-plugin-entry-exports`, `verify-application-entrypoints`,
  `verify-export-jsdoc`, `verify-no-unknown-casts`, `gen-tsconfig-paths`.

## M3: DSH retry, failure, streaming, and recovery

### `dsh-llm-retry`

- Plugin `packages/llm/llm-retry/src/index.ts:22-44`: `name='llm-retry'`,
  `inject=['agents','sessionProjections']`, `apply(ctx, config, internals)`
  with `internals.random` for deterministic jitter.
- Listener `ctx.on('agent/request-finish', ...)` at `index.ts:235-238`
  returns `RequestFinishAction`.
- Agent loop `packages/core/agent-loop/src/agent.ts:436-613`: failed attempt
  settles `assistant/attempt`, runs `agent/request-finish` (`:496-510`), then
  on `{kind:'retry'}` awaits `beforeResend` (`:555-565`) and retries same
  fixed `selection` (`provider/model/reasoningEffort`). `agent/request` cannot
  change provider/model/effort (`agent.ts:617-643`).
- Retry decision `index.ts:182-233`: only `reason.kind === 'error'|'aborted'`;
  requires `payload.retryPolicy`; `normal` checks `retryableCodes` and
  `maxRetries`; `always` delegates `next()` then retries without cap. Retry
  state is durable session projection keyed by `[provider, policyKey]`; resets
  on `step/start` or `turn/end`.
- Durable events `llm/retry` (`index.ts:152-179`) include retry context;
  `llm/retry-started` appended after delay. Delay respects
  `providerRetryAfterMs` when under `maxDelayMs`, else local backoff.
- Policy schema `packages/llm/llm/src/retry-policy.ts`: default 5 retries,
  500ms initial, 10s max, jitter 0.1; default retryable codes
  `EMPTY_RESPONSE`, `INVALID_TOOL_ARGUMENTS`, `RATE_LIMIT`, `SERVER`,
  `TIMEOUT`, `TRANSPORT`. `retryableCodes` accepts any non-empty provider code.
  Adapter exposes `providerRetryPolicy(provider)` and runtime captures it at
  registration (`packages/llm/llm/src/index.ts:208-215,440-441`).

### Failure classification and raw body loss

- `LlmFailure` fields: `packages/llm/llm/src/types.ts:51-72` — `message`,
  `code`, optional `status`, `providerRetryAfterMs`, `requestId`, `traceId`,
  `offloadImages`; no raw body, response headers, provider error type/code, or
  `cause`.
- Built-in codes `packages/llm/llm/src/error.ts`: `QUOTA`, `RATE_LIMIT`,
  `SERVER`, `TIMEOUT`, `TRANSPORT`, `STREAM_CLOSED`, `EMPTY_RESPONSE`,
  `INVALID_TOOL_ARGUMENTS`, etc.; unknown HTTP status -> `HTTP_<status>`.
  `isQuotaExceededError` does not match camelCase `FreeUsageLimitError`.
- Adapter boundary `packages/llm/llm/src/index.ts:1066-1171,1201-1210` converts
  adapter throws to terminal `StreamChunk`; aborts -> `{kind:'aborted'}`, other
  -> `{kind:'error'}` with normalized `failure`.
- Normalization `packages/llm/llm/src/adapter-failure.ts:17-29,63-95` keeps
  only validated `failure` fields; drops `cause`/extra fields/raw body.
- DeepSeek adapter `packages/llm/llm-deepseek/src/adapter.ts:178-192` parses
  error JSON and keeps full body only on `LlmError.cause`; that cause is
  dropped before `agent/request-finish`. `providerError` in
  `packages/llm/llm-deepseek/src/transport.ts:60-80` classifies 401/403 ->
  `AUTH`, quota regex or 402 -> `QUOTA`, 429 -> `RATE_LIMIT`, context,
  400/413 -> `INVALID_REQUEST`, 5xx -> `SERVER`, else `HTTP_<status>`.
- pi-ai classification `packages/llm/llm-pi-ai/src/stream.ts:76-100,144-161`;
  maps stop reason to `failure.message` using provider error text, no raw body.
- Consequence: custom free-provider adapter must detect `FreeUsageLimitError`
  from the upstream body itself and preserve it in `failure.code` and/or
  `failure.message`, then either handle rotation inside the adapter/stream or
  return a retryable code/hook that the rotation engine can intercept. Never
  rely on DSH core to preserve raw provider bodies.

### Recovery seams and limitations

- `agent/request-finish` contract `packages/core/agent/src/runtime-types.ts:152-184,440-459`;
  action `{kind:'retry', beforeResend?}`. `beforeResend` can append durable
  session events before next request, useful for rotation metadata/state, but
  cannot change the fixed step selection.
- `agent/pre-step` `runtime-types.ts:416`; `agent/request` deprecated
  `:417-439`. Agent APIs `send/followup/steer/inject/wake` `:275-314`.
- Durable inbox messages admitted at pre-step are not re-claimed on retry.
- No durable hidden user-message mechanism: `UserMessage`
  `packages/llm/llm/src/message.ts:128-189` has only `id`, `content`,
  `source`, `role`. Sources like `runtime-context` are durable and visibly
  presented as context; process-group `visibility: hidden` is UI-only.
- No DSH probe-session API. Auxiliary calls are ordinary one-shot
  `ctx.llm.stream()` calls with `purpose`; side conversations are forked with
  `origin:'side'`. Limit detector should ignore auxiliary/probe `purpose`
  where appropriate and never trigger recovery on provider probes.
- Subagent/session lineage: `SessionHeaderMeta` fields `parentSession`,
  `origin:'subagent'|'side'|'rewind'`, `delegationDepth`
  (`packages/core/session/src/types.ts:98-171`); child composition
  `packages/subagent/subagent/src/child-agent.ts`; continuation sources
  `agent-message`/`subagent-settled` in `continuation-messages.ts`.
- Compaction plugins show the correct `agent/request-finish` recovery
  patterns: `packages/compaction/compaction-basic/src/index.ts:245-300` returns
  retry with `beforeResend`; `compaction-image-offload/src/index.ts:25-43`
  records durable decision then retries.
- `llm/stream` waterfall at `packages/llm/llm/src/index.ts:1184-1198` wraps
  every stream; suitable for observing/routing/recovering failures without
  changing agent-loop internals. Loop requests are deep-frozen, so adapters
  must not mutate them.

### Adapter transport/config details

- DeepSeek adapter config `packages/llm/llm-deepseek/src/config.ts:19-62`;
  `baseURL` resolved at `:335-339`; registration in `src/host.ts:46-94`;
  direct `fetch` at `src/adapter.ts:107-206`; SSE parser and idle watchdog;
  no fetch injection. A loopback `baseURL` works with mock servers serving
  `/v1/messages`.
- pi-ai config `packages/llm/llm-pi-ai/src/config.ts:102-210`: `baseURL`,
  `apiKeyEnv`, `headers`, `models`, `modelOverrides`, `compat`,
  `retryPolicy`, `transport`, timeouts. Header waterfall
  `llm-pi-ai/request-headers` at `src/index.ts:54-70,221`; adapter request
  headers `src/adapter.ts:234-260`; snapshot/transport `:407-528`; loopback
  `baseURL` works with SSE mocks.

### Test fixtures

- Shared mock streaming server:
  `packages/test-support/llm-mock-server/src/index.ts` —
  `MOCK_LLM_BEHAVIORS`, `startMockLlmServer`, `MockLlmServer`, request records
  (path/headers/body/chunks/outcome); only `POST */v1/messages`.
- Agent-loop testkit `packages/test-support/agent-loop-testkit/src/index.ts`:
  `mountAgentLoopTestDependencies`, `mountAgentLoopTestHarness`,
  `createTestAgent`, live session fixtures.
- Replay `packages/test-support/llm-replay/src/index.ts`: `installLlmReplay`,
  scripted chunks/throw/hang entries, provider retry policy, session binding.
- Retry tests `packages/llm/llm-retry/tests/retry.spec.ts`,
  `transport-recovery.spec.ts`, `invalid-tool-arguments.spec.ts`,
  `loader-composition.spec.ts`; adapter mock fixtures under
  `packages/llm/llm-deepseek/tests` and `packages/llm/llm-pi-ai/tests`.

## M4/M5: LarpCode reference map

Source: `/home/akash/Projects/LarpCode` (baseline `8b1f3a5`).

### Router and egress state

- `packages/util/src/larpcode-egress-router.ts`:
  - `isOpencodeHost` line 52, `normalizeHost`, `matchesNoProxy` line 142.
  - `decideRoute(mode, target, snapshot, {noProxy})` lines 159-185.
  - `routeFetch` line 271, `routeCertifiedFetch` line 334,
    `installGlobalEgressFetch` line 387, `seedEgressSnapshot` line 425.
- `packages/util/src/larpcode-egress-state.ts`: `EgressMode` line 13,
  `EgressSnapshot` lines 108-131, `PublicEgressState` line 133,
  `EgressNotReadyError` line 159, snapshot getters/setters, history/burn
  helpers, diagnostics and redaction.
- `packages/util/src/larpcode-egress-history.ts`: history file
  `<data>/egress/history.json`; caps 100 rotations, 200 burned, 200 usage;
  IPv4 TTL 24h, IPv6 `/64` expires at next UTC midnight + 65 minutes.
- `packages/util/src/larpcode-rotation-limit.ts`: rolling-hour cap (default
  30), `rotations.json` + `.lock`, lock polling; manual bypasses cap.

### Service and lifecycle

- `packages/core/src/larpcode-egress-service.ts`: serialized operation queue,
  preemption tokens, `applyEgressMode`, `setupEgress`, `stopEgress`,
  `testEgress`, `rotateEgress`, `startEgressWatchdog` (15s), wrong-route
  checks, history and readiness APIs.
- `packages/util/src/larpcode-egress-supervisor.ts`: `SupervisorSpec`,
  encoded supervisor child, parent-death cleanup, stale PID handling,
  supervised child reaping.
- `packages/util/src/larpcode-egress-manifest.ts`: pinned versions for
  `wireproxy`, `wgcf`, `usque`, `tor`, `curl-impersonate`, Tor PT assets,
  release URLs, SHA-256 maps, env overrides, licenses.
- `packages/util/src/larpcode-deps-install.ts`: locked, mirrored,
  SHA-verified download/extract into managed user data directory.
- `packages/util/src/larpcode-egress-env.ts`: strips proxy env from tunnel
  children; optional upstream proxy environment for registration only.

### WARP and Tor

- `packages/util/src/larpcode-warp.ts`: `parseTrace`, `probeWarpTrace`,
  `waitForWarpTrace`, `setupWarp`, `stopWarp`, `rotateWarp` (endpoint
  retries, profile restore, identity rejection), WireGuard key rotation.
- `packages/util/src/larpcode-masque.ts`: `setupMasque`, `stopMasque`,
  `rotateMasque`, usque config/device key rotation, endpoint rewriting.
- `packages/util/src/larpcode-warp-pool.ts`: endpoint pool, registration lock
  (`register.lock`), backoff, rate-limit/failure classification.
- `packages/util/src/larpcode-egress-route.ts`: Cloudflare trace probe,
  interface detection, `detectWarpRouteProblem`, `checkWarpRoute`.
- `packages/core/src/larpcode-tor.ts`: `renderTorrc`, cookie auth, ephemeral
  ports, `setupTor`, `stopTor`, `probeTorExit`, `rotateTor`,
  `signalNewNym`, bridge/PT resolution and `verifyTorConfig`.

### Providers, detection, recovery

- `packages/core/src/plugin/provider/opencode.ts`: client identity
  (`opencode-cli`, wire UA shape); `packages/core/src/plugin/provider/larpcode.ts`:
  keyless `larpcode` route to Kilo Free `kilo-auto/free`; `kilo.ts` headers.
- `packages/core/src/plugin/larpcode-auto-rotate.ts`: limit trigger on
  `http.response` for `opencode.ai`/`*.opencode.ai` 429/403 and
  `FreeUsageLimitError`; reset/rotate wave constants; probe rotation loop;
  recovery retry/continue behavior.
- `packages/core/src/plugin/larpcode-egress-identity.ts`: optional session
  and prompt-cache identifier rewriting per exit epoch; header shape rules.
- `packages/core/src/larpcode-limit-state.ts` and
  `larpcode-usage-reset.ts`: local usage/reset cleanup patterns.
- Tests: `packages/core/test/larpcode-egress-service.test.ts`,
  `larpcode-auto-rotate-reset.test.ts`, `larpcode-auto-rotate-resume.test.ts`,
  `larpcode-auto-rotate.test.ts`, `larpcode-egress-identity.test.ts`,
  `larpcode-tor.test.ts`, `packages/util/test/larpcode-egress-router.test.ts`,
  `larpcode-warp.test.ts`, `larpcode-egress-history.test.ts`,
  `larpcode-rotation-limit.test.ts`.

### Licensing

- LarpCode is MIT (`LICENSE`, `THIRD_PARTY_NOTICES.md`, `VENDOR.md`), with its
  license notice naming `Copyright (c) 2025 opencode`.
- Binary notices: `wireproxy` v1.1.3 (ISC), `wgcf` v2.3.1 (MIT), `usque`
  v5.0.0 (MIT), Tor Expert Bundle v16.0.1 (BSD-3-Clause), Bun v1.4.4 (MIT),
  and `curl-impersonate` v2.3.2 (MIT, lexiforest fork). DSH, cordis, and
  schemastery are MIT. Researched non-native alternatives are documented in
  `docs/alternatives.md` with terms and privacy notes.
- `THIRD_PARTY_NOTICES.md` in this repository records these notices and notes
  that LarpCode is a behavioral/implementation reference with no vendored source
  file. Keep notices current if copied/adapted code or managed binaries change.

## Open mapping decisions

1. Custom dedicated adapter for managed routes vs. pi-ai provider rows:
   resolved: a dedicated adapter in `packages/llm-zen` handles OAuth-backed
   catalog filtering, observed OpenCode CLI request parity, gateway routing,
   and custom failure handling. Live testing showed the free gateway requires
   the active OpenCode OAuth credential and `<env>` prompt block, not anonymous
   `Bearer public`.
2. Host-side egress service mounting and profile-scoped state location need
   M2 results.
   - Resolved: `dsh-zen-egress` provides the host-side `zenEgress` service, and
     persistence uses `$DSH_HOME/data/zen/egress` through DSH data-path helpers.
3. Recovery hook choice (DSH retry vs. hidden continue) needs M3 results.
   - Resolved: the service binds `agent/request-finish`, returns `{kind:'retry'}`
     after rotation, and queues a hidden synthetic `continue` user message with
     source `zen-recovery` when `autoContinue` is enabled and rotation does not
     succeed. `shouldHandleLimit` filters provider, mode, and host in the service
     hook; `RequestFinishPayload` carries no probe/purpose field.
4. Settings/Web UI/CLI surface design needs M2 results.
   - Resolved: slash commands cover status, mode, route, probe, rotation, burn,
     history, usage reset, and diagnostics. `dsh-zen-client` provides the
     native settings section id `dsh-zen` bound to config namespace
     `zen-egress` with all 26 flat fields plus live status; `/larp` opens it
     through `command/executed` and `settingsNavigation`.
5. Free-pool probe and rotation semantics:
   - Resolved: the probe sends the exact accepted OpenCode inference shape and
     OAuth identity; verdicts are `pass`, `limited`, `auth`, `shape`,
     `rate-limit`, and `error`. Only `pass` verifies an exit; only `limited`
     burns/rotates. Non-exit verdicts return non-retryable failure and stop
     recovery without queuing another `continue`.
6. Per-session exits and fallback:
   - Resolved: Tor uses SOCKS-auth circuit isolation (`IsolateSOCKSAuth`) so
     each DSH session/agent gets its own exit; per-session rotation advances
     only that session's circuit epoch and probes with the same tag. WARP uses
     one shared tunnel exit. After `fallbackAfterLimits` consecutive limits,
     the service walks `fallbackChain` cyclically from the current lane.
7. Additional egress lanes (Psiphon, i2pd/I2P, proxy pools, residential/mobile,
   SSH/VPS, AWS, edge relays):
   - Resolved: researched in `docs/alternatives.md`; none implemented as a
     native runtime lane. Native proxy-pool support is deferred.
