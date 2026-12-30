# Reference

The authoritative description of what `dsh-automated-instructions` does. The
[README](../README.md) is the tour; this file is the contract.

## 1. The pipeline

```text
committed Session event  ─┐
wall clock               ─┴→ trigger (pure, deterministic)
                                → occurrence id
                                → preparer (template | command | prefix | detached | pre-compaction | spawn | fork)
                                → body
                                → action (guide | steer | stand | compact | observe | deny | ask | block)
                                → delivery
```

Three invariants:

1. **The trigger never calls a model.** Most triggers observe committed events.
   Clock, manual requests and child lifecycle notifications also use live inputs.
2. **The preparer may call a model.** It is not asked whether the trigger fired,
   only what text to deliver, and it is bounded by a timeout.
3. **No model decides delivery.** A firing is delivered by the rule's action, and
   the guards in §5, never by a judgement call.

A preparer that returns nothing delivers nothing. That is a normal outcome, not
a failure, and it consumes the occurrence: the same occurrence is never retried.
Use two rules if a retry policy matters.

## 2. Config

```ts
interface Config {
  rules?: Rule[]                 // default: the two shipped rules
  maxAutoTurns?: number          // default 3; 0 disables the wake budget
  logFirings?: boolean           // default false; log every firing at info
  agentTool?: boolean            // default true; exposes automated_settings tool
}
```

Rules are validated at load. A malformed rule (unknown trigger kind, missing
template, a hard start paired with a soft injection, a duplicate id, or a value
outside safety limits) fails the plugin load with a field path. The plugin does
not start in a half-configured state.

Guardrail bounds (`CONFIG_LIMITS` in `lib/core.js`, sized only to block clearly
broken values): `rules` ≤ 1,000, `maxAutoTurns` 0–10,000 (`0` = unlimited),
`coalesce.everySteps` 1–100,000 (ignored for hard gates `deny`/`ask`/`block`),
`turn-stopping.maxPerTurn` 1–100, `clock.everyMinutes` 0.5–43,200 (30s–30d),
`active.everyMs` 1s–30d, `prepare.timeoutMs` 1s–1h (per-preparer defaults:
30s on tool seams, 45s for `detached`/`prefix`, 60s for `pre-compaction`,
120s for `command`/`spawn`/`fork`), `template`/`prompt`/`run` ≤ 256,000 chars,
`wrapper` ≤ 16,000 chars, and `match` ≤ 4,096 chars.

```ts
interface Rule {
  id: string                     // stable, unique
  name?: string                  // default: id
  enabled?: boolean              // default true
  trigger: Trigger
  prepare: TemplatePreparer | CommandPreparer | ModelPreparer
  trial?: boolean                // default false; record instead of acting (§5)
  action?: 'guide' | 'steer' | 'stand' | 'compact' | 'observe' | 'deny' | 'ask' | 'block' | ActionSwitches   // default 'guide'
  coalesce?: { everySteps?: number }                      // default 1 (immediate)
  wrapper?: string              // default: the built-in system-reminder wrapper
  requires?: string[]           // documentation only
}

interface ActionSwitches {
  start: 'soft' | 'hard'
  text: 'soft' | 'hard'
  injection: 'soft' | 'hard'
}
```

`wrapper` replaces the default wrapper. `wrapper: ''` sends the body bare.
A body that already begins with `<system-reminder>` is never wrapped twice.

## 3. Triggers

A trigger is evaluated against every committed event after the event is folded
into session state. A firing is identified by its **occurrence id**; an
occurrence fires once per session.

| kind | fields | fires when | occurrence |
| --- | --- | --- | --- |
| `steps` | `every` (default 1) | a step ends and the admitted-step count is a multiple | `step:<n>` |
| `turns` | `every` (default 1) | a turn ends and the turn count is a multiple | `turn:<n>` |
| `turn-reasons` | `reasons: [...]` | a turn ends for one of the kinds | `turn:<n>:<kind>` |
| `turn-stop` | `minPercent` (default 60), `minSteps` (default 4), `maxAgeMinutes` (default 5) | a turn finishes cleanly (`completed`, `stop`) at `≥ minPercent`% of compaction threshold after `≥ minSteps` steps (compaction skips if KV cache age exceeds `maxAgeMinutes`) | `turn-stop:<n>` |
| `turn-stopping` | `maxPerTurn` (default 1), `minSteps` (default 0), `afterEdits?` | awaited on `agent/turn-stopping` right before a turn closes; steering here continues the same turn (fail-open) | `turn-stopping:<turn>:<count>` |
| `active` | `everyMs` | active time crosses a multiple (sampled at step and turn boundaries) | `active:<n>` |
| `clock` | `everyMinutes` or `at: 'HH:MM'` | the wall clock reaches the deadline | `wall:<iso>` |
| `idle` | `afterMinutes` (default 4), `maxPings` (default 3), `minTokens` (default 50000), `providers?` | while idle after a clean `turn/end` with a valid prefix above `minTokens` (resets on new turn, compaction, prune, or model switch) | `idle:<turn>:<ping>` |
| `compaction` | — | a compaction ends cleanly after writing a summary | `compaction:<id>` |
| `pre-compaction` | `percent` (default 90) | step-end context crosses `percent`% of DSH’s actual compaction threshold (rising edge, below 100% when auto-compaction is on) | `pre-compaction:<count>:<percent>:<step>` |
| `post-compaction` | `afterSteps` (default 10), `maxAgeMinutes` (default 5) | `afterSteps` steps after a clean compaction, within `maxAgeMinutes` of the last pre-compaction LLM call | `post-compaction:<id>:<afterSteps>` |
| `prune` | — | a compaction prune is committed | `prune:<seq>` |
| `tokens` | `field`, `every` | cumulative usage crosses a multiple | `tokens:<field>:<n>` |
| `prompt` | `over` | the prompt size rises past `over` (rising edge) | `prompt:<over>:<n>` |
| `tools` | `every` | the tool-call count crosses a multiple | `tool:<n>` |
| `tool` | `name` | that tool is called (directly or inside `run_code` via `tool/ptc-dispatch-start`) | `tool:<name>:<callId>` |
| `tool-pre` | `name?`, `match?` | synchronous `tools/pre-execute` waterfall before tool dispatch (supports `deny`, `ask`, `observe`, or notes; fail-open) | `tool-pre:<name>:<callId>` |
| `tool-post` | `name?`, `match?`, `onlyErrors?` | synchronous `tools/post-execute` waterfall after tool dispatch (`guide` attaches `additionalContexts`, `block` turns result into error feedback; fail-open) | `tool-post:<name>:<callId>` |
| `tool-result` | `outcome` (default `failed`), `name?` | a finished call had that outcome, read on DSH's observe-only `tools/result` event | `tool-result:<outcome>:<callId>` |
| `step-tools` | `atLeast` or `atMost` | either configured threshold matches | `step:<n>:tools` |
| `silent-tools` | `every` (default 5) | consecutive tool-calling steps with no visible text hit a multiple | `silent-tools:<step>` |
| `single-tools` | `every` (default 5) | consecutive steps with exactly one tool call hit a multiple | `single-tools:<step>` |
| `file` | `prefix?`, `first?` | a file tool writes a path under `prefix`; with `first`, only the first such save of each turn | `file:<callId>` |
| `approval` | `on: 'asked' \| 'denied'` | the approval event happens | `approval:<seq>` |
| `retry` | — | an `llm/retry` is committed | `retry:<seq>` |
| `model` | — | the model selection changes | `model:<seq>` |
| `goal` | — | a goal change is committed | `goal:<seq>` |
| `subagent` | `phase?: 'start' \| 'end'` | live Cordis notification for a direct child; child-generating preparers excluded | `subagent:<id>:<phase>` |
| `workflow` | — | `tool-workflow/run-start` or `tool-workflow/run-end` | `workflow:<seq>` |
| `plan` | — | plan mode changes | `plan:<seq>` |
| `always` | — | no event: the text is in context from the first request on (`stand` with a `template` only) | `always` |
| `manual` | — | only `/automated run <id>` | `manual:<uuid>` |

Notes:

- `tool-result` reads facts, never wording. Each outcome comes from the tool's
  structured result or DSH's error flag; the output text is not searched, so a
  log that mentions an error is not a failed command:

  | outcome | what DSH reported |
  | --- | --- |
  | `failed` | an error result; a `bash` or `pwsh` command with a non-zero exit code, a kill signal or a timeout; an `apply_patch` that stopped partway; a `job_output` call on a background job that failed or exited non-zero |
  | `partial` | the model's copy lacks some of what the tool returned, as when DSH saved a long result or a capped search to a file; `bash`/`pwsh` truncated a stream; `web_fetch` cut the page; `grep` or `glob` could not read every path; `read` stopped before the end of the file without being asked for that many lines |
  | `empty` | `grep` or `glob` returned no match |
  | `overwrote` | `write` replaced an existing file |

  Any other tool only ever counts as `failed` (its error flag) or `partial` (its
  output was shortened). Two cases DSH does not report as facts are left out:
  `web_search` flags nearly every page of results, and the optional persistent
  shell returns plain text without an exit code. A non-zero exit is a fact, not a
  verdict: `grep` in a shell exits 1 when nothing matches, so word the note
  accordingly. A command that somebody stopped did not fail.
- A `tool-result` rule fires after DSH has settled what the model receives, so it
  also sees calls that DSH's timeout policy ended. It cannot change the result;
  use `tool-post` for that. Calls you stopped are ignored. So are calls a
  `run_code` program makes, whose results go to the program, except that a file
  one replaces counts as `overwrote`. Within its cooldown a firing is dropped, not
  delivered later, because the remark is about that one call.
- `file` counts what file tools save, also from inside a program. DSH does not
  report files that a shell command changes, so those are not seen.
- `tool-post` with `onlyErrors` uses the same definition of a failed call, but
  runs earlier: a capped search does not yet name its saved file, and an
  oversized result is not yet shortened.
- `active`, `tokens`, and `tools` are edge-triggered on milestone crossings
  (the counter must actually cross a multiple of `every` / `everyMs` on that
  event), and their occurrence ids carry the crossed milestone value so adding
  or editing an interval mid-session neither fires immediately nor collides with
  earlier intervals.
- `silent-tools` counts consecutive steps in a turn that invoke at least one
  tool without emitting any non-empty visible `text` block (private `reasoning`
  does not count; parallel tool calls in one step count as one step). Visible
  assistant text, a step with no tool calls, or a new turn resets the streak.
- `single-tools` resets on a step with several calls or none, and on a new turn.
  A `run_code` call does not count, because the program makes its own calls. A
  remark still waiting when the streak breaks is discarded, as with
  `silent-tools`.
- `turn-stopping` with `afterEdits` fires only when a file tool saved something
  since the rule last ran in this turn, so an unchanged failure is not repeated.
- `always` puts its text in DSH's runtime context. DSH sends that context again
  after a compaction, and nothing is repeated while it is unchanged. The first
  request waits for the session's rules to load.
- `turn-stop` fires on `turn/end` (`completed`) when the final assistant reply
  ended with `stop`, context is at least `minPercent`% of DSH's compaction
  threshold (and `< 100%` when auto-compaction is on), and at least `minSteps`
  steps have passed since session start or the last compaction.
- `turn-reasons` accepts `completed`, `aborted`, `blocked`, `error`,
  `max-tokens`, `interrupted`, `forked`.
- `tokens.field` is `input`, `output`, `cacheRead`, or `cacheWrite`. `input` is
  uncached input, matching the token meter.
- `prompt` is edge-triggered and derived from the last reported prompt size
  (uncached input plus cache reads and writes, excluding output). It re-arms at
  or below `over`. Both token thresholds default to 100,000. A retry-started
  event separates billed attempts. Missing samples cannot fire a threshold.
- `compaction` requires `compaction/summary` for the same id **and** a
  `compaction/end` with no error. A prune does not satisfy it.
- `pre-compaction` mirrors DSH `dsh-compaction-basic`'s `resolveCompactSpec`
  threshold calculation — on DSH 0.4+,
  `Math.floor(Math.min(contextWindow * thresholdRatio, contextWindow - headroomTokens))`
  (defaults `0.9` / `32768`, without deducting the request output cap), and on
  DSH 0.3 (detected via `compactionRetries`), deducting `reservedCompletionTokens`
  with defaults `0.8` / `65536` — against `tokenMeter.measure()` (falling back
  to reported `promptTokens`), firing on a rising edge and re-arming after
  compaction or if context drops below `percent`%.
- `post-compaction` fires once per clean compaction on the `afterSteps`-th
  `step/end` after `compaction/end`, provided elapsed time since the last
  pre-compaction LLM call is within `maxAgeMinutes`.
- `file` matches a literal prefix on the result's `meta.path`, `meta.file_path`
  or any `meta.diffs[].path`. Unfiltered rules also see successful add-only
  patches without a diff. Shell edits are not file-tool events. A rejected
  operation is ignored unless a patch reports applied changes.
- `clock` and `idle` are driven by a timer (checked every 30 seconds for loaded
  sessions). `clock` defaults to 30 minutes (or daily `at`). `idle` arms only
  after a clean `turn/end` (`completed` or `max-tokens`) when a valid prefix
  request exists, fires up to `maxPings` times spaced `afterMinutes` apart while
  the session stays idle above `minTokens` (and matches optional literal
  `providers`), and immediately resets on `turn/start`, `compaction/start`,
  `compaction/prune`, `image/offload`, `model/selection`, or an aborted turn.
  Active-time rules default to five minutes and sample elapsed turn time at step
  boundaries as well as turn end, so long turns reach them promptly. A headless
  run exits at quiescence, so treat `clock` and `idle` as Web/Desktop triggers.

## 4. Preparers

### `template`

```yaml
prepare:
  kind: template
  template: |
    <system-reminder>
    {{userMessages}}
    </system-reminder>
```

Fields: `{{userMessages}}`, `{{compactionSummary}}`, `{{extracts}}`,
`{{shortConversation}}`, `{{conversationWithTools}}`, `{{conversationWithProgress}}`,
`{{activeShortConversation}}`, `{{activeConversationWithTools}}`, `{{activeConversationWithProgress}}`,
`{{compactionPercent}}`, `{{compactionTokens}}`, `{{compactionThreshold}}`, `{{contextWindow}}`,
`{{step}}`, `{{turn}}`, `{{silentToolSteps}}`, `{{singleToolSteps}}`, `{{lastReply}}`, `{{changedFiles}}`, `{{changedDiffs}}`, `{{toolName}}`, `{{toolCallId}}`, `{{toolArgs}}`, `{{toolOutput}}`, `{{toolIsError}}`, `{{occurrence}}`, `{{ruleId}}`,
`{{ruleName}}`, `{{now}}`. Unknown placeholders stay visible in the output so a typo is not a
silent blank.

The three `active*` conversation placeholders mirror `shortConversation`,
`conversationWithTools`, and `conversationWithProgress`, filtered to messages
still on the active session surface (excluding messages compacted away).

`{{userMessages}}` renders the compaction list from §7. `{{compactionSummary}}`
is the summary payload of the most recent compaction. `{{extracts}}` is the
combined extract text described under `fork`.

Any placeholder value larger than DSH's tool-result inline budget
(`@deepseek-ai/dsh-spill-policy`'s `maxInlineTokens`, defaulting to `12500`) is
bounded to its head and tail and saved through `ctx.spillStore` with the same
spill notice DSH attaches to oversized tool results (falling back to an
omitted-bytes notice when `spillStore` is absent). Interpolated placeholder
values and model outputs also have `<system-reminder>` / `</system-reminder>`
tags neutralized before rendering; only the rule's own template decides whether
an envelope is already wrapped.

`{{lastReply}}` is the visible text of the agent's latest message.
`{{changedFiles}}` lists the paths file tools saved in the current turn.
`{{changedDiffs}}` renders the before/after diffs from this session's own file-tool saves in the current turn directly from DSH's session log (`meta.diffs` on `edit` / `write` / `apply_patch` plus lazily parsed creation and `str_replace_editor` arguments, covering both native tool results and PTC `tool/ptc-dispatch`). Because it reads only this session's events, it works when git is not initialized and never mixes edits from other concurrent agents or earlier turns. Individual large file diffs and huge multi-file turns are bounded per entry (so one large generated file cannot drown out smaller edits) and capped before spilling through `ctx.spillStore`.

### `command`

```yaml
prepare:
  kind: command
  run: npm test
  timeoutMs: 120000   # default 120s, 30s on tool-pre and tool-post; DSH caps it at its shell limit
```

Runs one command through DSH's shell service (`ctx.shell`), in the session's
working directory and under the session's sandbox policy. The exit status is the
verdict. Exit code 0 delivers nothing. A non-zero exit code, a kill signal or a
timeout delivers that fact and the last 4,000 bytes of each output stream, with
the path of the whole stream when that is longer. With `stand`, a run that passes
takes the text of the last failure out of context.

The command runs exactly as written. Placeholders are not filled, because text
from the conversation would then run as code. It is not one of the agent's tool
calls, so approvals and `tool-pre` rules do not apply to it; for that reason the
`automated_settings` tool cannot create, change or enable such a rule. With
`tool-pre` and `deny`, a failing command refuses the call and its output is the
reason. A session whose commands run on another host is not checked, because the
command would run on this one.

### `prefix`

```yaml
prepare:
  kind: prefix
  prompt: |
    Check whether the next step still matches the user's requirements.
  timeoutMs: 120000
```

The plugin captures the most recent main-loop `llm/stream` call for this session
(provider, model, reasoning effort, messages and generation controls) and
issues a copy with one extra user message holding the prompt. The RC.1 loop
marker distinguishes main requests from auxiliary calls, including reviews.
The snapshot is the prior request's input; it does not contain later output.
Prefix and detached reviews offer only two return-channel tools, `no_action(reason)`
and `intervene(text)`, with no inherited tool history. `no_action` leaves the inbox
and standing context untouched and logs its reason internally only. `intervene(text)`
forwards the correction (multiple `intervene` calls are deduplicated and merged into
one message). If the model finishes with `stop` and no tool call, its plain-text reply
is forwarded verbatim (ignoring empty replies or literal `NONE` / `no_action`).
Conflicting `no_action` + `intervene` calls, malformed JSON/schema, unexpected tool
names and incomplete finishes never deliver or start a follow-up review. Replacing
declarations may reduce review prefix reuse.

If no main call has been captured yet, the rule fails and delivers nothing.

Compaction start, pruning, image offload, model selection and an aborted turn
clear the captured request and abort pending model work. A partial or failed
stream is never delivered as a completed review.

### `detached`

A fresh review call with a single user message. On DSH 0.4+, uses the bound
auxiliary-model slot (`@deepseek-ai/dsh-auxiliary-model`, wired via
`dsh-automated-instructions/auxiliary-slot` so the bundle stays zero-dependency)
when available; otherwise uses the session's current model selection via
`llm.stream`. Use it when the check needs no conversation context.

### `pre-compaction`

```yaml
prepare:
  kind: pre-compaction
  prompt: |
    A post-compaction continuation proceeded as follows:
    {{activeConversationWithProgress}}
    What would you advise differently? Reply NONE if on track.
  maxAgeMinutes: 5    # optional override; defaults to trigger.maxAgeMinutes or 5
  maxTokens: 2048     # output cap for the side call
  timeoutMs: 60000
```

Snapshots the last main-loop `llm/stream` request right before `compaction/start`
(including `system`, `tools`, `toolHistory`, and `messages`) and confirms it when
`compaction/end` succeeds cleanly. When fired, it verifies:

1. Elapsed time since the pre-compaction call is within `maxAgeMinutes` (so the
   provider's KV cache is still warm — e.g. 5 minutes by default, or 60 minutes
   for providers with 1-hour prompt caching).
2. `preCompactionPromptTokens + reviewPromptTokens + maxTokens + safetyMargin <= contextWindow`
   so the side call fits comfortably inside the model's physical context window.

It calls `ctx.llm.stream()` directly with `purpose: 'automated-instructions:pre-compaction-review'`,
which bypasses `agent/pre-step` and **cannot trigger auto-compaction**, and keeps
the exact pre-compaction `tools`, `toolHistory`, `system`, and `messages` prefix
intact to maximize KV-cache reuse. Any accidental tool call or non-`stop` finish
is dropped without execution; literal `NONE` / `no_action` stays silent; plain-text
advice is delivered into the live compacted session.

### `warmup`

```yaml
prepare:
  kind: warmup
  prompt: Cache keep-alive. Reply OK and nothing else.
  maxTokens: 16
  timeoutMs: 30000
```

Provider-neutral exact-prefix KV-cache warm-up (zero third-party plugin
dependencies; requires `action: observe`). Replays the session's last captured
main-loop request (`provider`, `model`, `reasoningEffort`, `system`, `tools`,
`toolHistory`, `messages`, `sessionId`) verbatim with
`purpose: 'automated-instructions:cache-warmup'` and capped output (`maxTokens`,
default `16`). Never routes through the auxiliary-model slot and never warms a
stale/switched model (re-verifies active model and reasoning effort before
sending). Checks DSH's canonical `TokenUsage` returned by the warm-up stream
itself: refreshes the prefix timestamp on a cache hit (`cacheReadTokens >= 50%`
of prompt) and immediately halts remaining pings on a cache miss so quota is
never wasted on expired or stateless routes. Always shows a visible **Warm-up on**
badge in the composer dock while armed.

### `spawn` / `fork`

```yaml
prepare:
  kind: fork
  name: compact-check
  provider: fork            # default: fork for fork, spawn for spawn
  prompt: |
    {{extracts}}
  extracts: [compactionSummary, userMessages, toolResults]
  timeoutMs: 120000
```

Calls `subagents.startActivation` with `delivery: 'caller'`. The reviewer takes
one of DSH's active-subagent slots; when none is free it cannot start, and the
rule fails open. A fork seeds from the source session; a spawn starts empty.
The activation result is read from the child's final output blocks. Both
`spawn` and `fork` also accept an optional `tools` policy
(`'inherit' | 'none' | 'readonly' | { allow?, deny? }`), enforced via DSH's
scoped `ctx.tools.restrict()` + monotonic `ctx.tools.guard()` on the child's
scope; DSH preserves baseline tool declarations via `toolHistory` and appends
developer updates, keeping Prefix KV Cache intact on forked children.

### The output contract

`prefix` and `detached` reviewers expose two return-channel tools (never executed):

- `no_action({ reason })` — default; leaves the inbox and standing context untouched (even if preamble text was emitted) and records `reason` internally for status/logs only.
- `intervene({ text })` — forwards `text` as a single reminder (multiple `intervene` calls are deduplicated and joined into one message; preamble text is ignored).
- Clean `stop` with no tool call — forwards the model's plain-text reply verbatim (unless empty or literal `NONE` / `no_action`).

Conflicting `no_action` + `intervene` calls, malformed JSON/schema, unexpected tool names, and non-`stop` incomplete finishes never deliver.

`spawn` and `fork` subagents return text blocks (or structured `{ text }` if present) in one of two shapes:

```text
TEXT: <the text to deliver>
```

```text
NONE
```

Anything else delivers nothing. This keeps a model reply from being pasted in
as instructions by accident. A body that survives is wrapped by the rule wrapper
unless it already is a system reminder.

## 5. Actions and guards

Every rule uses one of eight canonical action names:

| action | delivery | notes |
| --- | --- | --- |
| `guide` | `agent.inject` (or `additionalContexts` on `tool-post`) | durable `user/message` with this plugin's source (§8); never wakes an idle agent |
| `steer` | `agent.steer` (or continues the turn on `turn-stopping`) | durable `user/message` that may wake an idle agent, subject to the wake guards below |
| `stand` | `systemPrompt.context` contribution | DSH appends a user-role runtime snapshot when context changes without editing the system prefix; an empty result clears the contribution; older snapshots remain until replaced or pruned |
| `compact` | harness compaction | runs `compactIfNeeded` at next `agent/pre-step` if running, or `compactNow` when `idle` (no chat message injected; uses native compaction card) |
| `observe` | record only | records the note in rule status, `/automated dump` (last 50), and `~/.dsh/logs/automated-instructions.log` without messaging the agent, touching prompt context, or writing custom session events |
| `deny` | in-seam `tool-pre` | returns `{ kind: 'deny', reason }` in `tools/pre-execute` (valid only with `tool-pre`) |
| `ask` | in-seam `tool-pre` | returns `{ kind: 'ask', reason }` in `tools/pre-execute` (valid only with `tool-pre`) |
| `block` | in-seam `tool-post` | returns `{ kind: 'block', feedback }` in `tools/post-execute` (valid only with `tool-post`) |

When a `guide` or `steer` message is delivered after the step that generated it,
the plugin appends the coalescing staleness line from §6.

### Wake guards

A `steer` action uses the non-waking next-step inbox instead of requesting a wake
when any of these hold:

1. The agent is **idle** and the user stopped the last turn
   (`turn/end` with `aborted` and a `user` cause). The user asked for stillness;
   the reminder waits for the next step instead of opening a turn.
2. A terminal failure, block or abort was recorded and no new turn is running.
3. The agent is **idle** and the session has already woken an agent
   `maxAutoTurns` times. Set `maxAutoTurns: 0` to disable the budget.

Both `steer` and `inject` can extend a running turn. Neither interrupts a tool
or model call. `maxAutoTurns` counts requests made while idle, not all resulting
steps or API calls.

There is no maximum firing count. Coalescing, not a counter, is the rate limit.

### Trial

`trial: true` lets a rule run up to the point where it would act. Instead, the
text goes where an `observe` rule's goes, and nothing reaches the agent: no
message, no standing text, no compaction, and a gate lets the call through.
Putting an active rule on trial also takes back what it had standing, waiting or
running. The cooldown applies as usual. Model calls and commands still run, since
their answer decides whether the rule would have acted. `/automated trials`
counts the results per rule across sessions, from the firing log.

## 6. Coalescing

```yaml
coalesce:
  everySteps: 4
```

- The first firing of a rule is immediate.
- While the rule is inside its window, a firing becomes the **waiting text**,
  replacing any earlier waiting text. Newest wins. Rules about one moment
  (`tool-pre`, `tool-post`, `tool-result`, `turn-stopping`, and the `observe` and
  `compact` actions) drop the firing instead.
- At every step end and turn end, waiting text is delivered if
  `currentStep - lastDeliveredStep >= everySteps`.
- `lastDeliveredStep` is the admitted-step ordinal at delivery, and is
  reconstructed from the log on load.
- Template notes can be prepared before delivery. Model checks and standing
  updates are coalesced **before** preparation. A silent or failed model call
  also starts its cooldown. Window 1 adds no delay. One ready microtask batch
  is merged; separate batches may arrive in one step.

When `text: soft` and delivery is late, the body gains one line:

```text
(Generated after step 12 from step:12; delivered at step 16. Steps between them have already run.)
```

The line is inserted before the closing `</system-reminder>`.

## 7. The compaction reminder

Trigger `compaction`; the shipped template is the `compact-reminder` rule.

Content rules:

- Only `user/message` events whose `source.kind === 'user'` are listed. Injected
  context, notices, other plugins' messages, and the compaction summary are not
  user text.
- Each entry names the step the message entered. A message committed before the
  first `step/start` of a turn belongs to that first step; a message committed
  between steps belongs to the next step; a message that never enters a step is
  labelled `turn N (no step)`.
- Message text is verbatim, joined from its text blocks in order. Images become
  `[image]`, files `[file]`, other block types `[<type>]`.
- A body over 2,000 characters keeps its first 1,000 and last 500 characters,
  separated by `[… N characters omitted …]`.
- The rendered list is capped at 24,000 characters. Over the cap, the first and
  last entries are always kept; middle entries are dropped with
  `[… N user messages omitted …]`.
- `shadowed` marks an entry whose original node is no longer on the session
  surface. That is the case the reminder exists to cover.
- A prune and a failed compaction do not fire.

## 8. Delivery, source, dedupe

Every hard-injection message carries:

```json
{
  "kind": "automated-instruction",
  "form": "notice",
  "summary": "<rule name>: <occurrence>",
  "ruleId": "compact-reminder",
  "ruleName": "Compaction reminder",
  "occurrence": "compaction:k1",
  "preparer": "template",
  "generatedStep": 12,
  "deliveredStep": 12,
  "coalesced": false,
  "delivery": "steer"
}
```

`form: 'notice'` needs a `summary`, so one is always present. The kind is
plugin-owned. `delivery` is the inbox method; `wokeIdle` indicates a wake
request from idle, not proof of a resulting turn. When several waiting
reminders travel in one message, the head stands for the first and
`consumedList` (`[{ ruleId, occurrence, deliveredStep }]`) names the rest; the
message is logged once, at the step it reached, and the fold credits every
listed occurrence (older logs also repeated the head inside `consumedList`, so
the fold de-duplicates by `ruleId` + `occurrence`).

On load, the plugin folds the committed log and also inspects the live inbox
(`nextStep` and `nextTurn`) for its own messages. Occurrences found there are
added to the consumed set and their delivery steps restore the coalescing
windows. A restart therefore neither repeats a committed occurrence nor re-arms
a window. The same pass folds the session's `/automated` command records (§11)
back into decisions, so the rule list a person built from the dock is rebuilt
from the log, never from memory.

Delivery is best effort. In-flight work, waiting text, timer deadlines, active
standing values and silent reviewer cooldowns are not recovered from the log.

## 9. Sessions

- A session starts from the configured rules and keeps a list of **decisions**
  on top of them (enable, disable, edit, add, remove, reset). Effective rules =
  defaults with the decisions applied, in that order: a default that was only
  toggled follows the default's text when the config changes; a default that
  was edited pins its text and survives the default being removed from the
  config; a removed default is skipped; added rules follow. Later config edits
  therefore reach running sessions, except where the session pinned a rule.
- Decisions are recorded as ordinary `/automated` command runs in the session
  log, and only a run that finished (`command/done` with `kind: "success"`)
  counts. The same fold runs at seed time, on a live event, and in the
  projection unit, so a decision applies identically after a restart.
- An ordinary `sessions.fork` child inherits the parent's events and therefore
  its decisions, exactly as a restart would rebuild them.
- A subagent session (`header.origin === 'subagent'` or
  `header.delegationDepth > 0`) gets **no reminders**. Without this, every
  subagent would run the parent's cadence and their reminders would compete
  with the delegation. It does run the **hard gates** (`deny`, `ask`, `block`)
  of the session that delegated to it, session decisions included, or the
  configured defaults once that session is gone. DSH pins subagent approvals to
  `never`, so an `ask` gate denies there, and its reason says so. In such a gate
  the tool placeholders describe the subagent's call and all others describe the
  session that delegated, so a reviewer still reads what the user asked for. A
  reviewer started by a `spawn` or `fork` rule meets every gate except those that
  would start another reviewer, which would never end.
- The fold is per session and rebuilt from the log; there is no cross-session
  state and no plugin-side store.

## 10. Headless

`dsh headless` composes `dsh-base` plus a headless patch. The Host plugin needs
only `agents`; `llm`, `systemPrompt`, `subagents` and `commands` are read with
`ctx.get` and a rule that needs a missing service fails alone.

- Rules are managed in the profile config or a `--patch` file. There is no dock
  and no interactive follow-up.
- The plugin never writes to stdout; headless owns it. Diagnostics use
  `ctx.logger`.
- The process exits at quiescence. A steering cadence rule can keep a run from
  reaching quiescence, so `steps`/`turns` rules should use `guide` with a
  coalescing window.
- A failed turn suppresses wake requests (§5). A completed turn does not.
- `clock` rules depend on a live process and are effectively Web-only.

## 11. Dock and command

The dock is a `conversation.composer.dock` list entry, collapsed to one bar.
Reads and writes take different roads:

- **Reads** come from the session projection `automatedInstructions` (§12),
  through the `useProjection` hook every session-scoped slot entry receives,
  combined in `lib/view.js` (`dockView`) with live profile defaults subscribed
  separately from `configForms`. The host pushes a baseline when the session
  opens and a frame per committed event; the client never asks for the list, so
  opening the dock sends nothing and writes nothing to the transcript. The
  combined view is `{ maxAutoTurns, wakes, rules: [{ id, name, enabled, rule,
  lastDeliveredStep, deliveries }] }` — the full `rule` object is what the
  editor loads. Rule ids in `/automated` commands are JSON-quoted so ids with
  spaces or quotes stay intact.
- **Writes** go through the Host command service (`remote.commands.execute`,
  stock DSH): `/automated disable|enable|run|remove|add|edit|reset`. The client
  declares the channel in a Cordis fork —
  `ctx.inject(['slots', 'remote', 'remote:commands'], (scope) => { … })` on
  DSH 0.4+ (falling back to `'remote.commands'` on DSH 0.3) — because Cordis
  refuses access to an undeclared service property. On a page without the
  channel the fork never runs, so the dock is simply not mounted.

The bar's root carries `anchor-name`; opening it renders the panel through
`require('react-dom').createPortal` onto `document.body` as
`<div role="dialog" style="position-anchor: …">`, positioned with
`position: fixed; top: max(12px, frame overlay); bottom: calc(anchor(top) +
8px); align-self: end` and `position-try-fallbacks` for the opposite side and
the viewport. That is the pattern of the host's own statistics dialog: the
panel is never clipped by the composer's layout box, stays inside the window
at any width, and uses the menu surface tokens (`--dsw-specific-menu`,
`--dsw-menu-backdrop-filter`, `--dsw-elevation-prominent`). Escape and a
capture-phase click outside close it. The client never runs `/automated dump`.

| command | effect |
| --- | --- |
| *(no verb)* / `status` / `list` | one line per rule: on/off and status |
| `trials` | how often each rule on trial would have acted, across sessions |
| `dump` | the rule list as JSON; for the CLI, scripts and debugging (the dock no longer uses it) |
| `enable <id>` | enable for this session |
| `disable <id>` | disable and clear waiting text |
| `run <id>` | fire once now |
| `remove <id>` | remove from this session |
| `add <json>` | validate and add one rule |
| `edit <id> <json>` | validate and replace one rule for this session (`normalizeManualRule({...raw, id})` → `applyRuleChange`; recorded as an `edit` decision) |
| `reset` | restore the configured list |

`parseCommand` in `lib/core.js` is the one grammar for both the handler and the
fold. Every answer is a sentence (*Compaction reminder switched off for this
session.*, *There is no rule called "x" in this session.*), and `add`/`edit`
are a wire format only: the editor builds the object and the dock sends it;
nobody types JSON.

The command is registered with input recording (DSH's default), so each run is
a `command/run` record (`{ commandId, name: 'automated', args, source: { kind:
'user' } }`) paired with `command/done` (`{ commandId, kind, text }`). Those
records are the decisions' durable form: `foldSessionState` pairs them and
applies a decision only when `kind` is `success`. A status read is a harmless
record too — which is why the dock does not use commands for reading: every
`/automated` run would otherwise appear in the transcript as work the person
never asked for.

### The rule editor (shared by the dock and the settings page)

`RuleEditor` renders one rule as four boxes plus a collapsed *More options*,
and is used verbatim by the settings page's rule cards and by the dock:

| box | controls | rule keys |
| --- | --- | --- |
| Name | text; blank → first six words of the message | `name` |
| When | grouped menu of the 31 trigger kinds (*Only when I run it*, *Progress*, *Conversation events*, *Tools and files*, *Agents*), including live seams (`turn-stopping`, `tool-pre`, `tool-post`), showing only the inputs that kind needs (`TRIGGERS[].params`: number, minutes, text with tool suggestions, select, boolean, checkboxes) | `trigger` |
| Then | radio cards: Leave a note (`guide`), Steer at next step (`steer`), Keep in context (`stand`), Compact at safe boundary (`compact`), Record note only (`observe`), plus in-seam Deny tool call (`deny`) / Ask approval (`ask`) on `tool-pre` and Block tool result (`block`) on `tool-post` | `action` |
| Message | textarea; insert buttons for the variables; *Mark it as an automatic reminder* | `prepare.template` / `prepare.prompt`, `wrapper` |
| More options | cadence; who writes the message (template / command / prefix / detached / pre-compaction / spawn / fork); subagent toolset (`inherit` / `readonly` / `none` / custom) for `spawn` and `fork`; extracts and time limit for model-written rules; on/off; on trial | `coalesce`, `prepare`, `requires`, `enabled`, `trial` |

Each row of the dock reads the rule back as a sentence built from the same
table: `whenLabel(trigger)` → `thenLabel(action)`, plus `at most 1/N steps`
when the cadence is above one.

Trigger parameters equal to the built-in default are omitted from the object
(`trigger.every: 1` is not written), so a saved rule looks like a hand-written
one. An action is shown as one of the three names only when its preset matches
exactly; anything else reads as *Custom action* and is left alone.

**Markers.** `wrapper: ''` requests bare delivery. The legacy `TEXT:` template
marker is stripped; it does not disable wrapping. A literal `<system-reminder>…`
envelope already wraps the template. Model prompts are shown as written.
The stored form is kept byte for byte until the person edits the message or
flips the switch, so opening and saving a rule without touching it never
produces a write. On the host side a `TEXT:` marker is stripped before
delivery (it is a marker, not prose — it used to be delivered literally) and an
explicit envelope is left alone.

**Validation before save** (`ruleProblem`): a message is required; `tool`
needs a name; `step-tools` needs at least one bound. A new rule is `manual`,
so it fires nothing until a *when* is chosen. `finalizeRule` trims the message
and derives a missing name from it.

**Reconciliation with defaults** (`reconcileRules`): a default edited in this
session keeps the edit; if that default later disappears from the config, the
edited rule stays as a session-added rule.

## 11.5. Settings and the configuration document

DSH separates two kinds of Config fields:

- **volatile** fields are projected into settings views, editable while the
  plugin stays mounted. The settings service turns them into live value holders;
  a consumer reads `field.get()` and refreshes on `loader/volatile-update`.
- **ordinary** fields are excluded from forms by design. They live in the
  profile patch document and take effect when the plugin is remounted.

This bundle declares `maxAutoTurns`, `logFirings`, `agentTool`, and `rules`
volatile and reads all four through `liveValue()`, so a settings write is
picked up in place. `Config['~standard'].validate` also runs `readSettings`
(`normalizeConfig`), so a config that passes the Schemastery shape check but
violates rule validation (for example a blank tool name or incompatible
trigger/action) is refused before saving instead of failing at the next start.

### The settings page

The browser half registers a `plugins.row.config` entry
(`key: dsh-automated-instructions#automated-instructions`) through
`configForms.whileServed()`, so a deployment whose Host does not serve the
namespace shows no trace of the page. The summary view renders the counts the
list shows; the page view renders the editor.

Rendering is dedicated for the keys this plugin owns and generated for the rest:

| key | control |
| --- | --- |
| `maxAutoTurns` | number field, explained in place (`0` = unlimited) |
| `logFirings` | checkbox with its effect stated |
| `agentTool` | the operator switch for the `automated_settings` tool below |
| `rules` | cards: name, "when → then" chips, cadence, message; opening one loads the shared rule editor (§11) |
| anything else | generated from the schema node — number, boolean, string, enum select, or a JSON editor |

Each rule also carries `coalesce.everySteps`: the first firing delivers at
once, then the rule waits N steps and delivers the newest text produced in the
meantime (ignored for synchronous hard gates `deny`/`ask`/`block`).

The shipped rule list is the **schema default**, so the effective value is always
present: the page can show the rules the plugin will actually run, "clear every
rule" is an explicit empty list, and Revert (unset the user layer) restores the
shipped list. Writes go through `form.mutate([{ op: 'set' | 'unset', path, value }])`
with only the changed paths; `settingsSchema.validate()` runs first so an invalid
rule never reaches the Host, and the Host validates again.

Because the rules are edited as one array, saving a change pins the whole list in
the profile patch: later changes to the shipped defaults no longer reach that
profile. That is the price of a list editor over per-rule keys, and it is the
same trade DSH makes for every array-valued config.

## 11.6. The settings tool

`automated_settings` is one model-facing tool with an `action` parameter, so the
agent can do everything the settings page can do: list, add, update, remove,
enable, disable, move, set, reset, and manage packs (`packs`, `apply_pack`,
`remove_pack`). It is built with DSH's `defineTool`, declares
`host: 'independent'`, validates model arguments before `execute`, and keeps
`error.name`/`error.code` on failures.

**The gate.** `agentTool` is volatile Config that this plugin reads as a live
value. The tool is registered only while it is true, and disposed the moment it
turns off — the model then sees no such tool, so a disabled tool is
`UNKNOWN_TOOL` rather than a refusal it could argue with. The gate is not
writable through the tool by construction: it is absent from the `key` and
`keys` enumerations, and a call that names it anyway fails with
`AUTOMATED_SETTINGS_GATE`.

**One message per step.** Deliveries are collected in a per-session outbox and
flushed in a microtask, so every rule that comes due in the same step leaves as
one merged user message (`source.merged` lists the rule ids,
`source.consumedList` keeps their occurrences for replay). Rates belong to the
rules: `coalesce.everySteps` is the only throttle, and occurrences are keyed per
rule so two rules due on the same step are two firings, not one.

**The writes & scope.** `automated_settings` accepts an optional `scope`
(`'session'` | `'profile'`). Inside a live session, rule actions (`list`, `add`,
`update`, `remove`, `enable`, `disable`, `reset`, `apply_pack`, `remove_pack`)
default to **`scope: 'session'`**: they apply immediately in memory and ride
the tool's own `tool/result` (and `tool/ptc-dispatch`) presentation
`meta.decisions` as stock DSH events folded by `foldSessionState` and the dock
projection — never writing unknown event types and never touching other
sessions, profile defaults, or the LLM prompt prefix. Passing `scope: 'profile'` (required for
`set` and `move`) reads `ctx.settings.describe()`, validates with
`normalizeRule`, and writes via `ctx.settings.mutate(ns, ops, revision)` with
optimistic revision checks (`AUTOMATED_SETTINGS_CONFLICT`), reporting any active
session-level dock overrides that shadow the edited profile rule(s).

**Control-plane immunity & tool-only guardrails.** The human GUI and `/automated`
remain unrestricted, while the model-facing tool adds surgical in-flight
mitigations so an agent cannot trip itself or disturb the operator:
- `automated_settings` is exempt from `tool-pre` and `tool-post` interception
  (preventing self-lockout or self-blocking when echoing patterns such as
  `PRIVATE KEY-----`), and `tool-post` `block` never masks an upstream
  `tool-pre` denial.
- **Operator non-disturbance (`AUTOMATED_SETTINGS_OPERATOR_ONLY`):** the model
  cannot create, enable, widen, or pack-install interactive `ask` rules (or allow
  `ask_user_question` in subagent preparers); `apply_pack` installs non-ask rules
  and notes any skipped `ask` rules for the operator.
- **Operator-only commands (`AUTOMATED_SETTINGS_OPERATOR_ONLY`):** the model
  cannot create, change or enable a rule with a `command` preparer. It may rename,
  disable or remove one. `reset` is refused while it would bring back a command or
  `ask` rule that is changed or switched off now.
- **Provable deadlocks (`AUTOMATED_SETTINGS_STALEMATE`):** refuses unconditional
  static `tool-pre` `deny` / `tool-post` `block`, `post-compaction` + `prefix`,
  static `steps: 1` + `every_steps: 1` + `guide`/`steer`, and `maxAutoTurns: 0`
  combined with an enabled static every-turn `steer` rule.
- **Smart defaults & notes:** live-seam (`tool-pre`, `tool-post`, `turn-stopping`)
  `spawn`/`fork` rules added through the tool default `prepare.tools` to
  `'readonly'` unless explicitly specified, and preflight notes flag mid-turn
  `fork` completed-turn visibility and dynamic `stand` placeholders.

**Boundaries.** Session-scoped writes affect only the calling session; profile
writes apply immediately across live sessions while preserving dock decisions
until `/automated reset`. A subagent cannot call `automated_settings`
(`origin: subagent` or `delegationDepth > 0`).

**Errors** carry stable codes: `AUTOMATED_SETTINGS_DISABLED`, `_SUBAGENT`,
`_GATE`, `_OPERATOR_ONLY`, `_STALEMATE`, `_INVALID_ACTION`, `_INVALID_ARGS`,
`_INVALID_RULE`, `_UNKNOWN_RULE`, `_CONFLICT`, `_READONLY`.

### Hosts & compatibility

The bundle targets `engines.dsh: "^0.3.0-rc.1 || ^0.4.0-alpha.1"` (Node `>=20.3.0`) as one
package with two compositions: `cordis.patch.yml` for the host and `dsh.client`
for the browser client (`plugins.row.config` for Settings and
`conversation.composer.dock` for the composer dock):

- **DeepSeek Harness Desktop (`desktop` profile)** — loads both host and client
  (profile settings, `automated_settings` tool, and composer dock). Use the
  app's own `dsh` CLI (via Manage dsh Command → Install) when installing into
  `--profile desktop` so version checks run against the bundled runtime.
- **`dsh web` (`web` profile)** — loads the same host and web client.
- **`dsh headless` (`headless` profile or `--patch`)** — host only (`dsh.client`
  is `platform: web` and never loads in headless). Rules come from profile
  config or an overlay generated with `node headless.mjs`.

## 12. Internals

```text
index.js           effect layer: lifecycle, live seams, settings tool, command
auxiliary-slot.js  zero-dependency wrapper for DSH 0.4+ auxiliary-model slot (no-op on 0.3)
lib/host/*.js      host runtime modules (config, records, prepare, deliver, review, spill, firing-log, text, dsh)
lib/core.js        pure: validation, fold, decisions, session-state fold, triggers, reminder renderer, coalescing
lib/projection.js  the automatedInstructions projection definition (zod passed in)
lib/view.js        browser-safe dock view combiner (dockView)
lib/tool.js        the automated_settings tool
client.js          dock & settings UI; no Host access except commands, projections, and configForms
cordis.patch.yml
```

The fold (`createState` / `applyEvent` / `foldEvents`) is a single pass over the
committed events. It keeps counters (steps, turns, tool calls, tokens, active
time), the last turn's reason, the last compaction record, and the last event of
each interesting family. Triggers are pure functions over that state plus the
event being committed.

`applyEvent` ignores an event whose `seq` is not greater than the folded `seq`,
so a duplicate emission can never double-count a step.

The Host uses Node built-ins and local modules. It builds user messages with the DSH helper when
`@deepseek-ai/dsh-llm` is resolvable and falls back to an equivalent frozen
message when it is not. It has no npm dependencies and no peer packages.

**The projection unit.** `lib/projection.js` builds a
`ProjectionDefinition` (`key: 'automatedInstructions'`, `stateVersion: 2`)
around `foldSessionState`: `init` returns a fresh session state, `apply` folds
one event and returns the same reference when it ignores it, and
`wire.view(state)` projects `{ decisions, delivered, deliveries, wakes }`. The
client combines that pure session projection with the profile defaults it
subscribes to via `configForms` using `lib/view.js` (`dockView`), so a defaults
edit reaches open docks immediately without needing a session event. The
registry is mounted by `dsh-base`, so the unit runs in Web, TUI and headless
alike; the plugin registers it from `ctx.inject(['sessionProjections'])`. Two
rules of the registry shape the code: the live drive computes the view only when
the state reference changed and publishes only when the **view** reference
changes, so the view is memoized on `{ decisions, delivered, deliveries, wakes }`;
and the session-list summary carries every unit by default, so the unit declares
`summary: false` like `sessionStats` — carrying the whole rule list in every
list row is both wasteful and, as the live check showed, enough to fail
session creation. The state schema needs zod; the plugin loads the copy DSH
itself ships through `loadDshModule('zod')` (dynamic import, falling back to
asynchronous import from a resolved DSH installation anchor), so a `link:`-ed checkout still has
no dependency of its own. When zod cannot be resolved (a bare `node` test
process), registration is skipped and the dock shows its "no live view"
line; every other path keeps working.

**The store is push-only.** The client receives a baseline and projected
updates. A batch may publish one frame, and an unrelated event need not change
the projection. Profile defaults update open docks immediately via `configForms`.

## 13. Known limits

- A decision counts only when its command finished; a `/automated` run that
  failed or was abandoned leaves no trace in the effective rules.
- `prefix` preparers only exist after the session has made at least one main
  model call.
- `prompt` and `tokens` triggers depend on provider usage reporting; a provider
  that reports no usage never fires them.
- A preparer timeout or failure consumes the occurrence and delivers nothing.
- The projection value is not part of the session-list summary (`summary:
  false`); only a dock inside an open session sees it.
- Profile defaults reach open docks immediately via `configForms`; session-specific
  decisions and delivery counts arrive via the push-only `automatedInstructions`
  projection.
- `clock` rules are checked on a 30-second tick, not to the second.
