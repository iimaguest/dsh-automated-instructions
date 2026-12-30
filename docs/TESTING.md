# Testing & Verification

## Automated unit and harness tests

```bash
npm test
```

Runs `node sync-packs.mjs --check` (ensuring `client.js` is in sync with `lib/packs.js`, `lib/core.js`, and `lib/view.js`) followed by `node --test test/*.test.mjs`.

| Suite | Coverage |
| --- | --- |
| `test/core.test.mjs` | Rule normalization, `CONFIG_LIMITS`, event fold, every trigger family (`steps`, `turns`, `turn-reasons`, `turn-stop`, `turn-stopping`, `active`, `clock`, `compaction`, `pre-compaction`, `post-compaction`, `prune`, `tokens`, `prompt`, `tools`, `tool`, `tool-pre`, `tool-post`, `tool-result`, `step-tools`, `silent-tools`, `single-tools`, `file`, `approval`, `retry`, `model`, `goal`, `subagent`, `workflow`, `plan`, `always`, `manual`), user-message truncation/cap, coalescing, staleness annotation, reminder tag neutralization, command grammar, and session decisions |
| `test/host.test.mjs` | Full host lifecycle, outbox batching & compaction-first priority, FIFO compaction queue, `turn-stopping`, `tools/pre-execute` (`deny`/`ask`/`observe`/advisory precedence and abort handling), `tools/post-execute` (`additionalContexts`, `block`, `onlyErrors`, structured outputs), `tools/result` (outcomes, withheld-output detection, cooldown), gates inside subagents, `command`/`prefix`/`detached`/`pre-compaction`/`spawn`/`fork` preparers, rules on trial, scoped child toolset restrictions, `spillStore` placeholder bounding, session restart recovery, volatile settings updates, and service remounts (`tools`, `commands`) |
| `test/client.test.mjs` | Composer dock, SettingsPage (drafting, optimistic revision handling, conflict resolution, revert/unset micro-windows, read-only degradation), shared `RuleEditor`, PackBrowser, session switch isolation, and locale lifecycle |
| `test/tool.test.mjs` | `automated_settings` planning, execution, `session` vs `profile` scopes, dock-override reporting, operator-only `agentTool` gate, and model-only guardrails (operator non-disturbance, deadlock/loop refusals, live-seam readonly defaults) |
| `test/projection.test.mjs` | `automatedInstructions` projection unit, state folding (`command/done`, `tool/result`, `tool/ptc-dispatch`, deliveries, wakes), and multi-session view memoization |
| `test/packs.test.mjs` | Pack catalog schema validity, composition, idempotency, edit protection, and headless overlay adaptation (`headless.mjs`) |

## Live DSH runtime smoke test

```bash
# Requires an installed DSH runtime:
# DSH_INSTALL_DIR=<path-to-dsh> DSH_NODE_EXECUTABLE=<path-to-node> npm run test:runtime
npm run test:runtime

# With the Desktop app, whose files only its own runtime can read:
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" test/runtime-smoke.mjs
```

Runs `test/runtime-smoke.mjs` in a disposable temporary `DSH_HOME` with a local synthetic `llm/stream` fixture (no external network calls or API keys required):

1. **Core loop & prefix review pass** — verifies installed DSH tool projection modes and `createToolResultMessage`, runs a real headless turn with file writes, prompt pressure, standing runtime context (`stand`), `prefix` review (`no_action`/`intervene`), and stop-only `conversationWithTools`, asserting the main request prefix remains intact.
2. **Tier 2 seams & Prefix KV Cache pass** — exercises `observe`, `tool-pre` `deny`, `tool-post` `additionalContexts`, `turn-stopping` (continuing in the same turn), and a `readonly` `fork` reviewer, asserting byte-for-byte system/tools/toolHistory/message prefix preservation across steps and validating the persisted `.v4.jsonl.zstd` session log with `@deepseek-ai/dsh-session-persistence`.
3. **Outcomes & subagent gates pass** — runs real commands, searches, writes and a background job, asserting that each outcome is noted once from DSH's own facts and that output merely mentioning one is not. A subagent then attempts one command a fixed gate refuses and one that a reviewer refuses.
4. **Packs pass** — standing text in the first request and again after a real compaction, a check command that fails once and then passes, a Fresh Eyes reviewer that starts without the agent's reasoning, and the Keep Going check.
5. **In-flight `automated_settings` pass** — exercises live session-scoped `apply_pack('safety-guardrails')` inside a turn, verifying control-plane immunity (the tool never self-blocks on `PRIVATE KEY-----` in its own response), operator-only `ask` skipping, a reset that may not bring back a disabled command rule, live activation of `tool-post` `block` on subsequent tool calls, and Prefix KV Cache preservation.
6. **Default Agent Mode (`run_code` / PTC) pass (DSH ≥ 0.4.1-alpha.1)** — runs `dsh headless` with no native override, verifying `tool` trigger (including `{{toolCallId}}`) via `tool/ptc-dispatch-start`, `file` trigger and `conversationWithTools` via `tool/ptc-dispatch`, `tool-pre` `deny` and `tool-post` `additionalContexts` inside `run_code`, `prepare.tools: 'readonly'` enforcement on a forked PTC reviewer, and `automated_settings` folding from nested PTC dispatches.
