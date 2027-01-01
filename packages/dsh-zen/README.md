# dsh-zen bundle

DeepSeek Harness bundle package for the dsh-zen workspace.

The package is intentionally inert: `src/index.ts` compiles to `lib/index.js`
and exports nothing. Its `cordis.patch.yml` inserts the dsh-zen plugins into a
DSH profile:

| Row ID | Package | Config |
| --- | --- | --- |
| `zen-egress` | `dsh-zen-egress` | full `Config` defaults (`mode: direct`, timeouts, rotation, provider URLs/flags) |
| `llm-zen` | `dsh-zen-llm` | none |
| `zen-client` | `dsh-zen-client` | none |

The `zen-egress` row id is the host settings namespace read by the client via
`ctx.configForms.get('zen-egress')`. The client exposes the native `dsh-zen`
settings section; `/larp` returns success and the client listener opens that
section via `settingsNavigation`. Settings UI edits write the flat `zen-egress` host
namespace fields.

The `dsh-zen` package manifest declares `dsh.bundle.patch`. Dependencies use
the pnpm `workspace:*` protocol for workspace development; `pnpm pack` and
`pnpm publish` rewrite workspace ranges to publishable versions. All three
dependency packages exist in this workspace, so the local dependency graph
resolves. The packages are not published to a registry yet; installing the
bundle from a registry requires publishing `dsh-zen-egress`, `dsh-zen-llm`,
and `dsh-zen-client` first.

## Usage

Install the four tarballs from the `dsh-zen-packages` GitHub Actions artifact
with the profile `pnpm.overrides` steps in the repository
[README](../../README.md#-download). A workspace checkout cannot be added
directly with `dsh plugin add` because the packed bundle references
unpublished package versions.

```sh
ARTIFACTS="$HOME/.local/share/dsh-zen/packages"
dsh plugin --profile zen add "$ARTIFACTS/dsh-zen-0.1.0.tgz"
dsh --profile zen --dump-config
dsh --profile zen
```

See the repository [README](../../README.md) for setup, configuration, egress
semantics, provider warnings, and known implementation gaps.
