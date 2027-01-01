# Swarm and model ledger

Status: Completed. Second-swarm work has been finalized and merged into the
working tree; CI verifies the final tree.

First-swarm agents used model DeepSeek V4.1 Flash 1214 Free
(`deepseek-v4.1-flash-free`) on the `opencode` provider.

## First swarm (5 agents)

| Agent | Workstream | Model | Outcome | Verification |
| --- | --- | --- | --- | --- |
| 1 | Egress test fixes | DeepSeek V4.1 Flash 1214 Free (`deepseek-v4.1-flash-free`) on `opencode` | Completed; committed as `224fa8a` (`fix(zen-egress): resolve seven egress test failures`) | CI green: run `53127409080` at commit `224fa8a` |
| 2 | `llm-zen` audit | DeepSeek V4.1 Flash 1214 Free (`deepseek-v4.1-flash-free`) on `opencode` | Cancelled by user before completion; partial wire edits later superseded/finalized by second swarm | Superseded; current-tree verification pending |
| 3 | `zen-client` | DeepSeek V4.1 Flash 1214 Free (`deepseek-v4.1-flash-free`) on `opencode` | Cancelled after package scaffold; completion taken over by second swarm | Package scaffold only from first swarm; completion/CI pending |
| 4 | Bundle and docs | DeepSeek V4.1 Flash 1214 Free (`deepseek-v4.1-flash-free`) on `opencode` | Completed bundle and docs edits; docs later updated in second swarm | Current-tree CI pending |
| 5 | Egress runtime review | DeepSeek V4.1 Flash 1214 Free (`deepseek-v4.1-flash-free`) on `opencode` | Cancelled before report; no result | None |

## Second swarm (7 agents)

| Agent | Workstream | Model | Outcome | Verification |
| --- | --- | --- | --- | --- |
| 1 | `llm-zen` completion and tests | DeepSeek V4.1 Flash 1214 Free (`deepseek-v4.1-flash-free`) on `opencode` | Completed wire fixes and unit tests | Final-tree CI |
| 2 | `zen-client` package | DeepSeek V4.1 Flash 1214 Free (`deepseek-v4.1-flash-free`) on `opencode` | Completed browser client, locale, and manifest | Final-tree CI |
| 3 | Bundle validation | DeepSeek V4.1 Flash 1214 Free (`deepseek-v4.1-flash-free`) on `opencode` | Completed bundle/patch validation | Final-tree CI |
| 4 | README | DeepSeek V4.1 Flash 1214 Free (`deepseek-v4.1-flash-free`) on `opencode` | Completed README updates | Final-tree CI |
| 5 | Docs, ledger, and notices | DeepSeek V4.1 Flash 1214 Free (`deepseek-v4.1-flash-free`) on `opencode` | Completed docs, ledger, and notices | Final-tree CI |
| 6 | Egress service recovery filter | DeepSeek V4.1 Flash 1214 Free (`deepseek-v4.1-flash-free`) on `opencode` | Completed `shouldHandleLimit` wiring and `/larp` | Final-tree CI |
| 7 | Egress read-only audit | DeepSeek V4.1 Flash 1214 Free (`deepseek-v4.1-flash-free`) on `opencode` | Cancelled; no report | None |

## Notes

- Known baseline: CI run `53127409080` passed at commit `224fa8a` for the
  egress test fixes. Each later push is verified by the same GitHub Actions
  workflow, including packing and uploading the `dsh-zen-packages` artifact.
- The shared workspace shows concurrent edits from second-swarm agents. This
  ledger records workstream status only and does not claim concurrent edits as
  completed by the docs subagent.
- Manual DSH `0.4.1-alpha.1` smoke check loaded the CI artifact and verified
  profile composition, the native settings section, `/larp`, and provider
  entries in the model selector. Live provider completions, automated DSH
  integration tests, and live WARP/Tor network behavior remain unverified. See
  [project.md](project.md) and [mapping.md](mapping.md) for the implementation
  snapshot and remaining gaps.
