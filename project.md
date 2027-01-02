# dsh-zen project rules

Engineering contract for this repository. It complements the design notes in
[docs/project.md](docs/project.md) and the seam map in
[docs/mapping.md](docs/mapping.md).

## Scope and constraints

- Keep the four workspace package names unchanged: `dsh-zen`,
  `dsh-zen-egress`, `dsh-zen-llm`, and `dsh-zen-client`. Do not rename or
  restructure packages as part of a fix.
- Keep DSH-native extension seams. Do not fork DSH or edit unrelated DSH
  packages.
- Never claim "unlimited" access. Free pools have provider-controlled quotas,
  model catalogs, terms, and privacy policies. Document these limits and risks
  honestly.
- Fail closed. Selected WARP or Tor failures must never silently fall back to
  direct or to another WARP protocol. Only the explicit, configured
  `fallbackChain` behavior can move between lanes.
- Pin managed helper binaries and verify SHA-256 checksums. Never substitute an
  unpinned download.
- Convert LarpCode parity discoveries into tests and documentation. The live
  provider request is ground truth, not stale source history.

## Provider and request parity

- OpenCode Zen free models require the active OpenCode OAuth credential loaded
  read-only from the local OpenCode database (`DSH_ZEN_OPENCODE_DB` may
  override the path). Never log, print, paste, or commit access or refresh
  tokens.
- Keep the observed OpenCode CLI wire shape: `opencode/prod/2.3.0/cli`
  User-Agent, `x-opencode-client: cli`, OAuth bearer, `x-opencode-org-id`,
  40-hex `x-opencode-project`, four equal session headers with a freshly minted
  `ses_` id, compact JSON, and the exact body key order.
- The free-pool prompt gate requires an `<env>` block containing
  `Working directory:` in the leading system prompt. Keep it in actual wire
  messages, not only metadata.
- Rotation checks must classify real responses into `pass`, `limited`,
  `auth`, `shape`, `rate-limit`, and `error`. Only `pass` verifies an exit and
  only `limited` burns or rotates an exit. Never burn exits on shape, auth,
  rate-limit, or network errors.

## Egress behavior

- WARP routes managed provider traffic except loopback and private/LAN hosts.
  Ambient `NO_PROXY` never bypasses WARP. Other DSH traffic and other
  applications stay unaffected.
- Tor routes only `opencode.ai` and `*.opencode.ai`. Under Tor mode, other
  managed hosts go direct. Loopback and private/LAN hosts stay direct.
- Tor uses per-session/per-agent circuits so each session gets its own fresh
  exit. Per-session rotation changes only that session's circuit epoch and
  probes with the same session tag. Global rotation uses `SIGNAL NEWNYM`.
- After `fallbackAfterLimits` consecutive free-limit failures for a session
  (default 5), try the next lane in `fallbackChain` (default
  `[warp, tor]`; it wraps from the last lane back to earlier lanes). Include
  `direct` only when explicitly configured.
- Keep rotation verification tied to actual usability. Do not spend rotation
  budget on persistent, non-exit limits.

## Build, test, and release process

- Build, typecheck, test, and pack only through GitHub Actions on Node 24 and
  pnpm 10.15.0. Do not treat local ad-hoc builds as release verification.
- Install only GitHub Actions tarballs from this repository's trusted
  workflows, using the profile `pnpm.overrides` flow documented in the
  README.
- Before every release, recheck the current codebase: read the changed files,
  refresh tests and docs, and confirm config defaults match
  `packages/zen-egress/src/config.ts` and `cordis.patch.yml`.
- Clean temporary files, captures, test scripts, and storage before
  committing or releasing. Never leave sensitive captures or tokens in the
  workspace, temp directories, or git history.
- Record every new discovery, verification result, and deployment status in
  `context.md` immediately. Preserve unrelated notes in that file, and keep
  secrets redacted.

## Documentation and UX

- Keep `README.md`, `docs/project.md`, `docs/mapping.md`,
  `packages/dsh-zen/README.md`, and `docs/alternatives.md` aligned with the
  implemented 26-field flat config schema and current defaults.
- Expose the native `/larp`, `/warp`, `/tor`, `/direct`, `/rotate`,
  `/autoswitch`, `/status`, and `/probe` commands. `/larp` opens the native
  settings UI.
- Document alternative egress ideas honestly, including feasibility, provider
  terms, and privacy risk. State clearly which are not native lanes.
