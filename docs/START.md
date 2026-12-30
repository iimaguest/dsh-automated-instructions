# Automated instructions · 0.6.5

Open **Plugins → Automated instructions**, then click **Automated instructions** under **Components**. Choose a pack, preview its instruction, then **Add to draft**. Scroll to **Default rules**, adjust the cadence if needed and **Save**. These are profile defaults. The composer dock and `/automated` commands affect just the open conversation. A session override wins until `/automated reset`.

Only the built-in compaction reminder starts enabled. It restores bounded user text, not the contents of attachments. The optional correlator compares summaries against user messages and recent tool results. Enable it only if a forked reviewer may process that material.

## Choose a small set

All 32 packs are grouped below by failure mode and cost (**Free** = template or standing rule with no extra model call; **Paid** = additional model call or subagent). Pick one per failure mode rather than stacking overlapping bundles and standalones. For cross-family detached reviews on DSH 0.4+, set a different provider/model under **Plugins → Automated instructions → Models → Detached checks**.

### Compaction & long sessions

*`Long-Session Autopilot` shares the exact rules of `Proactive Compaction` and `Post-Compaction Drift Check` (so adding both never double-fires), and overlaps with `Pre-Compaction Prep` (85% vs 90%).*

| Pack | Cost | When it asks for attention |
| --- | --- | --- |
| Memory Guardian | Free | After summarization, check for lost decisions |
| Pre-Compaction Prep | Free | Rising-edge reminder at 90% of DSH’s compaction threshold |
| Post-Compaction Drift Check | Paid | Warm-cache pre-compaction prefix check 10 steps after compaction (included in `Long-Session Autopilot`) |
| Proactive Compaction | Paid | Detached check after a clean stop turn (≥60% threshold, ≥4 steps) triggering idle compaction (included in `Long-Session Autopilot`) |
| Cache Keep-Warm | Paid (`observe`) | Opt-in, provider-neutral KV-cache keep-warm while idle (≥50K tokens, max 3 exact-prefix pings every 4 min, exact same model/tools/system, never the auxiliary model). Self-verifies `cacheReadTokens`, auto-pauses on miss/compaction/model-switch, and shows a visible **Warm-up on** badge in the composer dock |
| Long-Session Autopilot | Paid | 4 coordinated lifecycle rules: 85% `pre-compaction` prep, `Proactive Compaction`, `Post-Compaction Drift Check`, and `max-tokens` continuation |
| Token Saver | Free | On crossing 64,000 reported prompt tokens |

### Verification & catching mistakes

*Pick by budget and timing — `Verified Delivery Loop` overlaps with `Code Quality` on file-save reminders (every 8 vs 10 steps).*

| Pack | Cost | When it asks for attention |
| --- | --- | --- |
| Code Quality | Free | After file edits, at most every 10 steps: run what changed instead of re-reading it |
| First Bearings | Free | The first file a turn saves: name the assumption behind the edit and how it will be checked |
| Partial View | Free | DSH reports that output was cut short, or a `grep`/`glob` matched nothing: neither proves something is absent |
| Leave the Rest Alone | Free | The `write` tool replaced a whole existing file: confirm that only the requested parts changed |
| Verified Delivery Loop | Paid | 3 coordinated rules: a note when a call or command fails, batched edit verification, and a `turn-stopping` read-only `fork` verifier (`tools: readonly`) before closing multi-step turns |
| Fresh Eyes | Paid | Before a turn that saved files closes, a new subagent runs the result without having seen the agent's reasoning |
| Diff-Only Sabotage Auditor | Paid | Before a turn that saved files closes, a detached call compares user messages, this session's own `{{changedDiffs}}` (from DSH session events, isolated from other agents and spilled via DSH), and `{{lastReply}}` without seeing agent reasoning; uses DSH's `Detached checks` auxiliary-model slot (supports cross-family models) and preserves main-thread Prefix KV Cache |
| Independent Reviewer | Paid | Every 24 steps, send user and recent tool excerpts to a separate model request |
| Final Auditor | Free (manual) | Run manually from the dock before handoff |

### Scope, completion & reporting discipline

*For scope boundaries, prefer `Hands Off` (always in context) over periodic `Stay on Track` unless you specifically want periodic reminders.*

| Pack | Cost | When it asks for attention |
| --- | --- | --- |
| Hands Off | Free (standing) | Always in context: no unrelated refactoring, files or dependencies |
| Stay on Track | Free | Every 12 steps, restate the limits of the task |
| Strict Execution | Free | Plan mode changes: check explicit boundaries before acting |
| Honest Exit | Free (standing) | Always in context: stopping at a real blocker is acceptable, and what the report must contain |
| Straight Report | Free (standing) | Always in context: the final message opens with what failed or was not checked, then unrequested choices |
| Finish What You Started | Free | Every 19 steps, check deliverables |
| Keep Going | Paid | Before a turn closes, a small model call checks whether the agent stopped right after announcing an action |
| Alignment Check | Free (manual) | Manual verdict and one paragraph of guidance, checked against all of your own messages |

### Execution flow, progress & specialized workflows

| Pack | Cost | When it asks for attention |
| --- | --- | --- |
| Anti-Loop | Free | Every 12 tool calls, check for repeated failures |
| Explain Tool Steps | Free | After 5 consecutive silent tool steps, remind the model to narrate progress alongside its next tool call |
| Batch the Calls | Free | Five steps in a row with one tool call each: send independent calls together |
| Autonomous Developer | Free | Every 15 steps, verify an increment |
| Project Manager | Free | Goal changes: reconcile remaining milestones |
| Long-Running Research | Free | Every 17 steps, check sources and counterevidence |

### Guardrails & off-surface telemetry

| Pack | Cost | When it asks for attention |
| --- | --- | --- |
| Safety Guardrails | Free (hard gates) | Asks before `rm -rf`, `sudo ` and `git reset --hard`, and blocks private keys in tool output. Matches exactly these spellings, so it catches slips, not a determined agent; `rm -fr` passes. Use the DSH sandbox for protection |
| Silent Audit Trail | Paid (`observe`) | 3 `observe`-only rules logging tool errors, compaction fidelity, and pre-close turn compliance off-surface with zero context cost |

Each pack installs one or more editable rules. Applying twice does not overwrite your edits. Removing a pack keeps modified rules; remove those individually. Prompt-based packs are advisory, while `tool-pre` (`deny`/`ask`) and `tool-post` (`block`) packs act as synchronous fail-open gates in DSH's tool waterfalls. Usage triggers need provider reporting.

Every pack is off until you add it. Apart from Safety Guardrails, no pack searches a tool's output for wording. They act on what DSH reports: exit codes, truncation flags, match counts and saved files.

An update never rewrites a rule you already have. To get a pack's new wording, remove the rule and add the pack again.

## Try a pack first

**Add on trial** installs a pack that records when it would have acted, and does nothing else. `/automated trials` then says how often that was, across sessions. Clear **On trial** in the rule's *More options* to let it act. A pack that calls a model still makes the call while on trial, because its answer decides whether it would have acted.

## Run your own check

A rule can run a command and speak only when it fails. The agent gets the exit code and the end of the real output; exit code 0 is silent.

1. Add a rule. **When**: *Before a turn closes*, at most 3 times per turn, with *Only if files were saved since the last time*. The agent's fix is then checked again.
2. **Then**: *Steer at next step*.
3. **More options → Who writes the message**: *A command*. Type the command, for example `npm test`.

With *Before a tool executes* (tool `bash`, args contain `git push`) and *Deny tool call*, the same command becomes a gate: the push is refused while the tests fail. Without those two filters it would run before every tool call. The command runs in the session's folder under the session's sandbox. It is your command, not the agent's: the agent cannot create, change or enable one, and it does not pass through approvals. A rule in the profile runs in every project, so for one project add it from the composer dock instead.

## Conversation views

Add **Alignment Check** to the draft and save, then use **Run now** or `/automated run pack-alignment-check`. The rule queues a Guide for the next main step; when idle, send a prompt to consume it. It requests ON TRACK, OFF TRACK or UNCLEAR plus one paragraph. No separate review call is made.

Use one placeholder in a template or reviewer prompt. Each reads all retained original entries in session order, including compacted history (use the `active*` variants to read only the current uncompacted surface). Oversized placeholder values are bounded to DSH's inline tool-result budget (12,500 tokens by default) and spilled via `spillStore` when available, though replaying long histories still uses substantial context. Views exclude injected reminders, summaries, private reasoning, raw argument lists and tool results. Attachments are represented by type.

- `{{shortConversation}}`: user text and final assistant text with finish reason `stop`.
- `{{conversationWithTools}}`: also tool names and, for Bash or PowerShell, a short description when supplied.
- `{{conversationWithProgress}}`: also visible assistant updates accompanying tool calls.

## Cost and frequency

**Extra input is not a cache reset.** Template rules use no reviewer call. Guide and Steer queue a next-step message. Keep in context contributes to DSH’s runtime snapshot: changed snapshots append after existing messages, and identical snapshots are not repeated. A note can extend a running turn even without waking an idle agent.

**Tool availability is not a cache flush.** DSH records tool changes and projects them according to the route. In-history routes can keep removed declarations and append updates. Addition-only routes defer normal additions but rebuild on removals or the first addition to an empty set. Routes without update support receive the active set. Changing an existing schema can restart the declaration series. Actual reuse depends on the serialized request and provider, not on the switch alone.

**Potentially costly:** compaction and pruning replace history, limiting prefix reuse from the first changed token. Rules observing those events do not cause the rewrite. Prefix reviews reuse the previous request’s messages plus a question. Both prefix and detached reviews offer only `no_action(reason)` and `intervene(text)`, not the main tools or tool history. This may reduce cache reuse for the review. Reviewers default to `no_action(reason)` and leave the session untouched (the reason is logged only); `intervene(text)` or a clean plain-text `stop` reply is forwarded to the main conversation, and returning a result does not start another call. Fork and spawn are separate agent modes and can involve multiple calls. Additional calls consume usage even if the reviewer chooses `no_action` (or `NONE` for subagents).

Steer may wake an idle agent. The shipped limit is three idle wake requests per session; **zero means unlimited**. Only `Long-Session Autopilot`'s `max-tokens` rule requests an idle wake (bounded by `maxAutoTurns`); `Verified Delivery Loop` steers inside `agent/turn-stopping` before the turn closes, continuing the same turn without spending an idle wake.

**Observe & in-seam tool rules:** `observe` keeps notes in rule status and writes them to `~/.dsh/logs/automated-instructions.log` without writing to model context, the prompt prefix, or the session log. `tool-pre` (`deny`/`ask`) and `tool-post` (`guide` via `additionalContexts`, `block`) run synchronously in DSH's tool waterfalls, fail open on errors, and keep all prompt additions append-only at the tail. `prepare.tools` on `spawn`/`fork` applies scoped `tools.restrict()` + `tools.guard()`, which DSH carries through `toolHistory` so forked children preserve the parent's prefix KV cache.

Cooldowns apply before paid checks, including silent checks. While waiting, the latest occurrence replaces earlier ones. Reminders ready together are merged. Start with one pack; avoid stacking similar review cadences.

## Model and headless controls

Ask the agent to list packs or use `automated_settings` with `packs`, `apply_pack` or `remove_pack` and the pack id. Inside a live session, rule writes default to `scope: "session"` (this conversation only); pass `scope: "profile"` to update profile defaults. Only the operator can enable interactive `ask` prompts or switch `automated_settings` off. Headless users can generate an isolated overlay with `node headless.mjs --list` and the commands in the README. Do not insert the same plugin twice.
