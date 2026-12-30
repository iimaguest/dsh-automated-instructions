# dsh-automated-instructions

Deterministic triggers that prepare text and steer it into a DSH session.

The design rule is one sentence: **the trigger is deterministic; the preparer
may call a model; the rule's action delivers the text.** A trigger never calls a
model, and no model decides whether a trigger fired.

```text
trigger (log event, live loop seam, clock, or idle)
  → prepare text (template, command, prefix, detached, pre-compaction, warmup, spawn/fork + optional toolset)
  → action (guide, steer, stand, compact, observe, or in-seam deny / ask / block)
```

This bundle has no dependencies, needs no core change, and works in
`dsh headless` from configuration alone. The Web profile adds an optional
composer dock.

Two things this plugin never does: it never writes a configuration read into
your conversation, and it never keeps session state anywhere but the session's
own log. Switching a rule off from the dock records one readable line
(*automated · Compaction reminder switched off for this session*) and nothing
else; that line is what the rule list is rebuilt from after a restart or a
fork.

**0.6.7 · DSH ^0.3.0-rc.1 || ^0.4.0-alpha.1** — [Pack catalog, costs and quick start](docs/START.md).
Open Plugins → Automated instructions, then click its entry under Components. Choose a pack,
Add to draft, review Default rules, then Save. Ask the agent to list the packs
or call `automated_settings` with `packs`, `apply_pack` or `remove_pack`.
All packs are opt-in, and any of them can run on trial first. Modified copies are protected. `0` means unlimited wakes.
The independent host tool uses `host: 'independent'`; the composer reads the
`automatedInstructions` projection. After editing the catalog, run
`node sync-packs.mjs` and `npm test`.

## Compatibility

One package, three hosts, each getting the part it can show:

| Host | What loads | Verified against |
| --- | --- | --- |
| `dsh web` | host, auxiliary-model slot, and web client | 0.4.1-alpha.1 & 0.4.0-rc.2 live web launches (1200×1000 & 900×640): zero boot/console errors, Plugins → Detached checks model slot, SettingsPage, composer dock via `remote:commands`, toggle/add/reset/reload persistence |
| `dsh headless` | host only | 0.3.0-rc.4, 0.4.0-rc.2 & 0.4.1-alpha.1 live headless passes verifying both default Agent Mode (`run_code` / PTC) and native tool execution, prefix review, observe, turn-stopping, tool-pre/post, readonly fork, and Prefix KV Cache preservation |
| DeepSeek Harness Desktop | profile tool, configuration, auxiliary-model slot (0.4+), and composer | 0.3.0-rc.4, 0.4.0-rc.2 & 0.4.1-alpha.1; reopen the app if the client disappears during hot reload |

Check `dsh --version` separately; the shell may not point to the app's runtime.

## Install

```bash
# Desktop app (use the app's own dsh via Manage dsh Command → Install, so
# the version requirement is checked against the runtime the app loads):
dsh plugin --profile desktop add github:iimaguest/dsh-automated-instructions

# Web profile, with the dock:
dsh plugin --profile web add github:iimaguest/dsh-automated-instructions

# Headless profile (configuration only):
dsh plugin --profile headless add github:iimaguest/dsh-automated-instructions

# Or install from a local checkout:
dsh plugin --profile desktop add /path/to/dsh-automated-instructions

# From a local checkout, for a headless profile WITHOUT installing the package:
node headless.mjs --list
node headless.mjs stay-on-track code-quality > ./run-overlay.yml
# Optional flags: --allow-model (model-backed packs), --allow-tool (session-scoped automated_settings), --log (firing log)
# Headless overlays adapt interactive `ask` rules to `deny` with the rule's reason and auto-enable logging for `observe` packs.
dsh headless --patch ./run-overlay.yml "task"
```

The bundle patch inserts one Host plugin row. Restart the running DSH process
after installing; the dock appears in the composer once the page reloads.

## Quick start

The shipped defaults need no configuration:

| rule | trigger | action | default |
| --- | --- | --- | --- |
| `compact-reminder` | a successful compaction | guide | on |
| `compact-check` | a successful compaction | guide (fork subagent) | off |

After successful compaction, `compact-reminder` queues bounded excerpts of
original user text. Long messages are shortened, entire middle messages may be
omitted, and attachment contents are not replayed. It cannot guarantee recall.

## Configure rules

Rules live in the plugin config. Running sessions follow profile changes except
where a session has made an explicit override in its dock.

```yaml
- id: automated-instructions
  name: dsh-automated-instructions
  config:
    maxAutoTurns: 3
    rules:
      - id: compact-reminder
        name: Compaction reminder
        trigger: { kind: compaction }
        prepare:
          kind: template
          template: |
            <system-reminder>
            Excerpts from earlier user messages (automatic, not a new request).

            {{userMessages}}
            </system-reminder>
        action: guide

      - id: budget-check
        name: Context budget check
        trigger: { kind: prompt, over: 120000 }
        prepare:
          kind: prefix
          prompt: |
            The context is large. Name at most three facts that this task still
            needs and that the conversation may have dropped.
        action: guide
        coalesce: { everySteps: 4 }

      - id: completion-gate
        name: In-turn completion gate
        trigger: { kind: turn-stopping, maxPerTurn: 1, minSteps: 3 }
        prepare:
          kind: detached
          prompt: |
            Check {{activeConversationWithProgress}} against user requirements.
            Call no_action(reason) if done, or intervene(text) for one missing deliverable.
        action: steer

      - id: readonly-fork-check
        name: Read-only fork reviewer
        trigger: { kind: steps, every: 24 }
        prepare:
          kind: fork
          tools: readonly
          prompt: |
            Inspect files with read-only tools and report TEXT: <bug> or NONE.
        action: guide
        coalesce: { everySteps: 24 }

      - id: guard-rm
        name: Confirm destructive rm
        trigger: { kind: tool-pre, name: bash, match: "rm -rf" }
        prepare:
          kind: template
          template: "Destructive bash call: {{toolArgs}}."
        action: ask

      - id: log-tool-errors
        name: Tool error observer
        trigger: { kind: tool-result, outcome: failed }
        prepare:
          kind: template
          template: "Tool {{toolName}} failed at step {{step}}: {{toolOutput}}"
        action: observe
```

Full schema: [docs/DETAIL.md](docs/DETAIL.md).

## Actions

Every rule uses one of eight named actions:

| action | behavior |
| --- | --- |
| `guide` | queues a durable plugin-attributed message at the next step boundary without waking an idle agent (on `tool-post`, attaches via `additionalContexts`) |
| `steer` | delivers as steering at the next step boundary and may wake an idle agent (on `turn-stopping`, continues the same turn) |
| `stand` | contributes to DSH's runtime context; changes append a snapshot without rewriting the system prefix (see [cost and cache behavior](docs/START.md#cost-and-frequency)) |
| `compact` | harness action: queues compaction at the earliest safe boundary (`agent/pre-step` if running, `compactNow` if idle; no chat message) |
| `observe` | record-only: keeps the note in rule status and `/automated dump`, and appends to `~/.dsh/logs/automated-instructions.log` without writing to model context or the session log |
| `deny` | in-seam `tool-pre` hard gate: synchronously denies the matching tool call before dispatch with the prepared text as reason |
| `ask` | in-seam `tool-pre` hard gate: synchronously escalates the matching tool call to user approval with the prepared text as reason |
| `block` | in-seam `tool-post` hard gate: synchronously replaces the matching tool result with an error carrying corrective feedback |

After a stopped or failed turn, or when the idle wake budget is exhausted,
the plugin uses `inject` instead of `steer`. This does not wake an idle agent.
The default budget is three idle wake requests, not a cap on model usage.

## Coalescing

`coalesce.everySteps: N` with N > 1 sets a minimum gap in completed steps.
One means no extra delay. Model checks are throttled before making the request.
The first firing of a rule is immediate; later firings replace the waiting text
(newest wins) and are delivered at the first step boundary where the rule is
eligible again. When a delayed message is delivered after the step that
generated it, the reminder gains one line naming both steps so the model can
tell that the steps between have already run.

There is no max-firing count. Coalescing is the whole rate limit, and it never
drops user steering.

## The compaction reminder

Each item is one message the user typed, with the step it entered:

```text
- step 12: please keep the retry loop as it is
- step 21 [shadowed]: write the migration by hand
```

- Only `source.kind === 'user'` messages are included. Injected context,
  notices, other plugins, and the compaction summary itself are not user text.
- Messages are quoted verbatim. Images and files become `[image]` and `[file]`.
- A message body over 2,000 characters keeps its first 1,000 and last 500
  characters, with `[… N characters omitted …]` between them.
- The list is capped at 24,000 characters. Over the cap, the first and last
  items are always kept and middle items are dropped with a count.
- `shadowed` marks a message whose original is no longer in the model's view.
- A prune or a failed compaction does not fire the rule.

## Delivery, dedupe and restarts

Every delivered message carries its own source:

```json
{ "kind": "automated-instruction", "form": "notice", "summary": "…",
  "ruleId": "compact-reminder", "occurrence": "compaction:k1",
  "generatedStep": 12, "deliveredStep": 12, "coalesced": false,
  "delivery": "steer" }
```

`delivery` records the inbox method, not proof of a completed turn. `wokeIdle`
records whether a wake was requested while idle. A merged message uses
`consumedList` for the other occurrences. `deliveredStep` is the completed-step
count when queued, not confirmation that a provider processed the reminder.

The plugin restores recorded delivery IDs, step windows and successful dock
commands from the log and checks pending inbox entries. In-flight checks,
unsubmitted reminders, silent review cooldowns and active standing text are
in memory only. Delivery across a crash is best effort.

## Where you configure it

Three levels, in order of durability:

| level | what it changes | where |
| --- | --- | --- |
| Settings → Plugins → Automated instructions | the three global knobs (`maxAutoTurns`, `logFirings`, `agentTool`) and the default rule list; written to the profile patch | the Web UI |
| profile patch document | the same values, edited by hand or by `dsh plugin` | `<profile>/cordis.patch.yml` |
| composer dock | this session's rule copy | the composer, any time |

The settings page is a plain-language editor, not a raw config dump. **Profile
packs** previews and stages curated packs into the draft; **General** holds the
wake budget, firing log, and agent tool switch with their explanations;
**Default rules** lists every rule as a card carrying its *when*, its *then*
and its cadence, with the message on a second line. Expanding a card opens the
same rule editor the composer dock uses — nothing is ever typed as JSON:

| box | what it asks | what it writes |
| --- | --- | --- |
| **Name** | a short label; left blank, the first words of the message are used | `name` |
| **When** | one choice from a grouped menu — *Only when I run it*, *Progress*, *Conversation events*, *Tools and files*, *Agents* — with only the inputs that choice needs ("Every [5] steps", "When the [bash] tool is used", "When a turn ends early: Stopped by you ☑") | `trigger.kind` and its parameters |
| **Then** | *Leave a note*, *Steer at next step*, *Keep in context*, *Compact at safe boundary*, *Record note only*, plus in-seam *Deny tool call* / *Ask approval* (`tool-pre`) and *Block tool result* (`tool-post`) | `action` |
| **Message** | the text, with clickable inserts for the 6 conversation views (full and in-context), `{{userMessages}}`, `{{compactionSummary}}`, `{{compactionPercent}}`, `{{compactionTokens}}`, `{{compactionThreshold}}`, `{{step}}`, `{{turn}}`, `{{silentToolSteps}}`, `{{toolName}}`, `{{toolArgs}}`, `{{toolOutput}}` and `{{now}}`, and a switch that marks it as an automatic reminder | `prepare.template` (or `prompt`), `wrapper` |
| **More options** | repeat at most once every N steps; who writes the message (fixed text, prefix, detached, pre-compaction, spawn, fork); subagent toolset (`inherit` / `readonly` / `none` / custom `{allow,deny}` for `spawn`/`fork`); what to hand a model-written rule; its time limit; on/off | `coalesce`, `prepare`, `requires`, `enabled` |

A new rule starts as *Only when I run it*, so nothing fires until you choose a
*when*. A rule cannot be saved without a message, and one that watches a tool
cannot be saved without naming it. Saving writes only what changed, and the
plugin's `Config` schema validation runs `normalizeConfig` before any write is
accepted, so an invalid rule is refused before save instead of breaking the next
plugin start. The heading tells you whether the section is inherited or
customized, and Revert drops the overrides.

Rule edits apply immediately, including to sessions already running and open
composer docks (which subscribe to profile defaults independently of the
session projection). Once you edit the list on this page the list is yours —
later changes to the shipped defaults no longer reach this profile. A session's
own dock edits sit on top of that: a rule changed from the dock keeps that
change even when the defaults move on, until `/automated reset`, and they
survive restarts and forks because they live in the session's log.

Config keys this page does not know still get a generated control, so a future
field never becomes invisible.

## Driving it from chat

The same settings are available to the agent as one tool, `automated_settings`.
Ask in plain language — "remind me every five steps to check the build", "turn
off the compaction correlator", "set the wake budget to 0" — and the model calls
the tool instead of editing files:

| action | what it does |
| --- | --- |
| `list` | rule id, trigger, preparer, action, cadence and text preview, plus the settings |
| `packs`, `apply_pack`, `remove_pack` | preview packs, add missing rules, or remove unchanged pack rules |
| `add` | appends a rule from `name`, `trigger_kind`, `trigger`, `text`, `prepare`, `prepare_tools`, `rule_action`, `every_steps`, or a complete `rule` object |
| `update` | merges the same fields into an existing rule by `id` |
| `remove`, `enable`, `disable`, `move` | delete, switch, or reorder a rule |
| `set` | `maxAutoTurns` or `logFirings` |
| `reset` | drops the overrides, back to the shipped defaults |

Inside a live session, rule edits default to `scope: "session"` — changing only
the current conversation (recorded in its session log and shown live in the
composer dock) without touching profile defaults or other running sessions. Pass
`scope: "profile"` when you explicitly want the agent to update profile-wide
defaults (required for `set` and `move`). Profile writes use the same Host
settings path, schema validation, and revision fence as the settings page, and
report any session-level dock overrides shadowing the edited rule.

The operator's Settings GUI and `/automated` stay unrestricted, while the model
tool enforces a few surgical in-flight safeguards: `automated_settings` can never
deny or block itself, the model cannot create/enable/widen interactive `ask`
rules that disturb the operator (`apply_pack` installs non-ask rules and notes
any skipped `ask` rules), provable self-lockouts and infinite static loops are
refused, and live-seam `spawn`/`fork` rules default `prepare.tools` to
`"readonly"` unless explicitly overridden.

### The operator switch

Whether the tool exists at all is a setting on the settings page — **Agent
tool**:

* **On** — the model can call `automated_settings`.
* **Off** — the tool is not registered, so the model does not see it, cannot
  call it, and cannot argue with it. It is `UNKNOWN_TOOL`, not a refusal.

The switch is the operator's. The tool cannot change it: `agentTool` is absent
from the `key` enumeration, absent from `reset`, and rejected explicitly if a
call names it anyway. Turning it off takes effect at the next step of every
running session, and turning it back on makes the tool reappear the same way.

### Batching and cadence

Reminders ready in one microtask batch share one message (`merged: [ids]`).
Separate events or asynchronous reviews in the same step may create another batch.

How often that happens is a per-rule decision — `coalesce.everySteps`:

| want | rule |
| --- | --- |
| at most one reminder every 10 steps | `trigger: {kind: 'steps', every: 1}` + `coalesce: {everySteps: 10}` |
| no extra step delay | `coalesce: {everySteps: 1}` |
| one per turn | `trigger: {kind: 'turns', every: 1}` |

With `everySteps: 10` the first firing goes out at once, then nothing for nine
steps, then one message carrying the **newest** text — everything the trigger
produced in between is coalesced into that single delivery. From the tool:
`trigger_kind: "steps"`, `trigger: {"every": 1}`, `every_steps: 10`.

There is no per-turn quota. A step-triggered rule that delivers on *every* step
feeds its own next step, so give it `everySteps` of 2 or more, or trigger it on
`turns`.

### What applies when

Changes apply immediately, including to sessions that are already running:

| setting | applies |
| --- | --- |
| `agentTool` | the tool is registered or retired at the next step |
| `logFirings` | the next firing is logged |
| `maxAutoTurns` | the next wake is budgeted against the new value |
| every rule field — add, remove, enable, disable, edit | every live session, immediately |

The one thing that survives an upstream edit is a session's own decision from
the composer dock (`/automated enable`, `disable`, `remove`, `add`): if you
switched a rule off inside a session, a later edit of that rule does not switch
it back on there. `/automated reset` drops those decisions and re-reads the
defaults.

Firings are logged to `$DSH_HOME/logs/automated-instructions.log` (one JSONL
record per firing: rule, occurrence, outcome) when `logFirings` is on, because
the host log level can hide info lines.

### Verified end to end

Both the unit/harness suite (`npm test`) and the live DSH runtime smoke harness
(`npm run test:runtime`) exercise the full pipeline without mocking DSH's core
loop; see [docs/TESTING.md](docs/TESTING.md) for what each pass verifies,
including live Prefix KV Cache preservation across tool-seam rules,
`turn-stopping`, `observe`, readonly `fork` reviewers, and in-flight
`automated_settings` calls.

## The dock

`conversation.composer.dock` gets one bar in the composer footer. Opening it
raises a panel above the bar with this session's rules, each read as a
sentence — *After the conversation is summarized → Leave a note · delivered ·
after step 12*, or *· off* — and buttons to switch it off, run it now, edit it
or remove it. **Add a rule for this session** and **Edit** open the same
plain-language editor the settings page uses; the panel builds the rule and
hands it to the host, so there is no JSON to write by hand anywhere. A footer
line says that these rules are this session's and points to Settings for the
defaults.

How it reads and writes is deliberately boring:

- **Reading is a subscription, not a request.** The host publishes the rule
  list as a session projection (`automatedInstructions`: the wake budget, the
  wake-ups used, and each rule with its on/off state, its last delivery and its
  count). The dock receives it with the session's other views and re-renders
  when it changes. Opening the dock sends nothing to the host and writes
  nothing to your conversation.
- **Writing is a command.** Switching a rule off runs `/automated disable` in
  the session, exactly as if you had typed it, and the transcript shows the
  answer in plain words. That record is the decision; the host folds it back
  on restart and fork.
- **The panel is a real overlay.** It is rendered through a portal onto the
  page, anchored above the bar with CSS anchor positioning, so it stays inside
  the window at any width, above the sidebar boundary and the composer, and it
  closes on Escape or a click outside — the same placement rules the host's own
  statistics dialog uses.

Edits apply to the current session only; the defaults remain the durable source
for new sessions. On a page without the command channel the dock is not
mounted at all, and the host never depends on the dock existing.

The bar sits in the composer footer next to the run statistics:

```text
… 1 turns 1 steps · 87 tok/s …  Automated instructions 1 on  ↻
```

Verified in a live `dsh web` process at 1200×1000 and 900×640: the bundle loads
with no console errors, the bar renders in a session, opening the panel adds
no row to the transcript, switching a rule off adds exactly one readable row
and updates the panel, Escape closes it, and after a host restart the rule is
still off because the decision was folded back from the log. Headless has no
client half at all.

## Slash command

| command | effect |
| --- | --- |
| `/automated` or `/automated status` | one line per rule: on/off and status |
| `/automated trials` | how often each rule on trial would have acted, across sessions |
| `/automated dump` | the rule list as JSON, for debugging and scripts (the dock no longer uses it) |
| `/automated enable <id>` | turn a rule on for this session |
| `/automated disable <id>` | turn a rule off |
| `/automated run <id>` | fire a rule once, immediately |
| `/automated remove <id>` | remove a rule from this session |
| `/automated add <json>` | validate and add one rule (the wire format the dock's editor produces; nobody types it) |
| `/automated edit <id> <json>` | validate and replace one rule for this session |
| `/automated reset` | restore the configured rule list |

Every answer is a sentence — *Compaction reminder switched off for this
session.*, *There is no rule called "x" in this session.* — never a JSON echo.
Each run is recorded like any other slash command, which is what lets the
plugin rebuild a session's decisions from the log.

## Headless

The generated overlay uses this checkout's absolute entry path. Regenerate it
after moving the checkout. It disables profile editing and keeps the shipped
reminder. `--log` opts into the firing log. `independent-reviewer` requires
`--allow-model`; its bounded excerpts go to the selected provider. The manual
Final Auditor is intentionally excluded from one-shot overlays. Cooldowns
apply before model checks, including those returning NONE. They are not a
hard spending cap and asynchronous reviews may outlive a short one-shot run.

`dsh headless` runs a base composition: the Host plugin and its config are
enough, and the dock is not loaded. Rules are managed in the config or from a
`--patch` file. Two hazards are handled by design:

- Even `guide` can extend a running turn. Avoid every-step rules; coalescing
  reduces frequency, not total work.
- After a failed turn the plugin suppresses wake requests. Queuing a reminder
  does not guarantee that a one-shot session will ever consume it.

The plugin never writes to stdout, which headless owns. Diagnostics go through
`ctx.logger`.

## Files

| path | role |
| --- | --- |
| `index.js` | Host plugin entry: lifecycle, live seams, settings tool, command |
| `auxiliary-slot.js` | Zero-dependency wrapper for DSH 0.4+ detached-check auxiliary-model preference row (no-op on 0.3) |
| `lib/host/*.js` | Host runtime modules (`config`, `records`, `prepare`, `deliver`, `review`, `spill`, `firing-log`, `text`, `dsh`) |
| `lib/core.js` | dependency-free fold, decisions, triggers, reminder renderer, coalescing |
| `lib/conversation.js` | full and active-surface conversation view renderers |
| `lib/packs.js` | opt-in pack catalog (synced into `client.js` via `sync-packs.mjs`) |
| `lib/projection.js` | the `automatedInstructions` session projection (state fold and memoized view) |
| `lib/view.js` | browser-safe dock view combiner (`dockView`) |
| `lib/tool.js` | the `automated_settings` tool |
| `client.js` | Composer dock and the rule editor shared with the settings page |
| `headless.mjs` | One-shot headless overlay generator |
| `cordis.patch.yml` | Bundle patch |
| `docs/DETAIL.md` | Full reference |
| `test/*.test.mjs` | Unit and harness tests |

## Tests

```bash
npm test
# Inside DSH, with DSH_INSTALL_DIR and DSH_NODE_EXECUTABLE available:
npm run test:runtime
```

The suite covers the fold, every trigger family, truncation and the cap,
coalescing arithmetic, staleness annotation, the command grammar, decisions
(toggle, edit, add, remove, reset, success-only folding), the projection's
fold and view memoization, the host wiring with a fake agent (delivery channel,
dedupe, wake guards, standing context, subagent sessions, rebuilding decisions
and the wake budget from a log), and the dock's render, form and command paths:
reading from the projection without a command, the anchored dialog (Escape,
outside click), plain-word command lines, the missing-channel case, markers
hidden from the message box, and an untouched rule stored byte for byte.

## License

[Apache-2.0](LICENSE)
