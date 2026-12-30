/**
 * The model-facing settings tool.
 *
 * One tool, one `action` parameter, every operation the human can perform on
 * this plugin's configuration. The tool gate (`agentTool`) is deliberately not
 * writable here: it is the operator's switch, not the model's.
 */

import {
  ACTION_PRESETS, CONFIG_LIMITS, SETTINGS_TOOL_NAME, TRIGGER_KINDS, actionLabel, isHardGateAction, normalizeRule, promptOf, triggerLabel,
} from './core.js'

/** Wire name of the tool. */
export const TOOL_NAME = SETTINGS_TOOL_NAME

/** Config key that decides whether the tool exists at all. Never writable by the tool. */
export const GATE_KEY = 'agentTool'

/** Config keys the tool may write. */
export const WRITABLE_KEYS = Object.freeze(['rules', 'maxAutoTurns', 'logFirings'])

/** Keys `set` may write; rules go through add/update/remove. */
export const SETTING_KEYS = Object.freeze(['maxAutoTurns', 'logFirings'])

/** Keys `reset` restores by default. */
export const RESET_KEYS = Object.freeze(['rules', 'maxAutoTurns', 'logFirings'])

import { PACKS } from './packs.js'
import { isDeepStrictEqual } from 'node:util'
/** Every accepted action. */
export const ACTIONS = Object.freeze([
  'list', 'add', 'update', 'remove', 'enable', 'disable', 'move', 'set', 'reset',
  'packs', 'apply_pack', 'remove_pack',
])

/** Valid target scopes for automated_settings. */
export const SCOPES = Object.freeze(['session', 'profile'])

/** Shown when a write changes the profile defaults. */
export const APPLIES_NOTE = 'Applied immediately, including the session that asked; a session-level change made from the composer dock is kept.'

/** Shown when a write changes only the current session. */
export const SESSION_APPLIES_NOTE = 'Applied to this session only (profile defaults and other sessions unchanged). Pass scope: "profile" to edit profile defaults.'

/** Shown when adding/updating a synchronous hard tool gate. */
export const HARD_GATE_NOTE = 'Hard gate (deny/ask/block): evaluates every matching tool call synchronously — not coalesced across steps and fails open on errors.'

/** A refused settings operation, carrying a stable code. */
export class SettingsToolError extends Error {
  /**
   * @param {string} message - what the model must read.
   * @param {string} code - stable failure code.
   */
  constructor(message, code) {
    super(message)
    this.name = 'SettingsToolError'
    this.code = code
  }
}

function fail(message, code) {
  throw new SettingsToolError(message, code)
}

const isObj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const LIVE_SEAM_TRIGGERS = new Set(['tool-pre', 'tool-post', 'turn-stopping'])
const INTERACTIVE_TOOLS = new Set(['ask_user_question', 'ask_user'])
const DYNAMIC_STAND_PLACEHOLDERS = /\{\{(now|step|occurrence)\}\}/
const CURRENT_TURN_PLACEHOLDERS = /\{\{(activeConversation\w*|toolArgs|toolOutput|extracts)\}\}/

function cloneRule(rule) {
  return isObj(rule) ? JSON.parse(JSON.stringify(rule)) : {}
}

function isAskAction(action) {
  return presetName(action) === 'ask'
}

/** Rules only the operator may switch on: one interrupts them, the other runs a command. */
function isOperatorOnly(rule) {
  return isAskAction(rule?.action) || rule?.prepare?.kind === 'command'
}

/** Everything a rule does; its name and its switch are not part of that. */
function behaviorOf(rule) {
  const { name, enabled, ...behavior } = normalizeRule(cloneRule(rule), 0)
  return behavior
}

/** A reset may undo changes, but not bring back a rule only the operator may switch on. */
function refuseRestoring(defaults, rules) {
  const restored = (defaults ?? []).find((rule) => {
    if (!isOperatorOnly(rule) || rule.enabled === false) return false
    const now = rules.find((entry) => entry.id === rule.id && entry.enabled !== false)
    return now === undefined || !isDeepStrictEqual(behaviorOf(now), behaviorOf(rule))
  })
  if (restored) {
    fail(`A reset would bring back "${restored.name ?? restored.id}", which is changed or switched off now. Only the operator may bring back a rule that asks them or runs a command, in Settings or with /automated reset. Change single rules instead.`, 'AUTOMATED_SETTINGS_OPERATOR_ONLY')
  }
}

function isStaticInfiniteWakeRule(rule) {
  if (rule?.enabled === false) return false
  if (rule?.prepare?.kind !== 'template') return false
  if (presetName(rule?.action) !== 'steer') return false
  if (rule?.trigger?.kind === 'turns') return (rule.trigger.every ?? 1) === 1
  if (rule?.trigger?.kind === 'turn-reasons') {
    return Array.isArray(rule.trigger.reasons) && rule.trigger.reasons.includes('completed')
  }
  if (rule?.trigger?.kind === 'turn-stop') {
    return (rule.trigger.minPercent ?? 60) === 0
  }
  return false
}

function isEveryStepStaticLoopRule(rule) {
  if (rule?.enabled === false) return false
  if ((rule?.coalesce?.everySteps ?? 1) !== 1) return false
  if (rule?.prepare?.kind !== 'template') return false
  const action = presetName(rule?.action)
  if (action !== 'guide' && action !== 'steer') return false
  const trigger = rule?.trigger
  if (trigger?.kind === 'steps') return (trigger.every ?? 1) === 1
  if (trigger?.kind === 'step-tools') {
    const { atLeast, atMost } = trigger
    return (Number.isFinite(atLeast) && atLeast <= 0) || (Number.isFinite(atMost) && atMost >= 0)
  }
  return false
}

function hasExplicitPrepareTools(args) {
  return args?.prepare_tools !== undefined
    || args?.prepare?.tools !== undefined
    || args?.rule?.prepare?.tools !== undefined
}

/**
 * Surgical guardrails for the model-facing tool only (never applied to human GUI/Settings).
 * Prevents disturbing the operator with model-authored `ask` prompts, blocks provable
 * deadlock/lockout loops, defaults live-seam subagents to readonly, and returns helpful notes.
 * @returns {string[]} preflight advisory notes.
 */
function applyToolGuardrails(rule, base, current, args) {
  const notes = []
  const triggerKind = rule?.trigger?.kind
  const prepKind = rule?.prepare?.kind
  const isLiveSeam = LIVE_SEAM_TRIGGERS.has(triggerKind)

  // 1. Operator non-disturbance: never introduce, enable, or widen `ask` prompts from the model tool.
  if (isAskAction(rule.action)) {
    if (base === undefined || !isAskAction(base.action)) {
      fail('Only the operator may create or switch a rule to action "ask" in Settings or /automated (do not disturb the operator). Use "deny", "guide", or "observe" instead.', 'AUTOMATED_SETTINGS_OPERATOR_ONLY')
    }
    if ((base.enabled === false && rule.enabled !== false) || (base.trial === true && rule.trial !== true)) {
      fail('Only the operator may enable a disabled "ask" rule, or end its trial, in Settings or /automated (do not disturb the operator).', 'AUTOMATED_SETTINGS_OPERATOR_ONLY')
    }
    if (base.trigger?.name && rule.trigger?.name !== base.trigger.name) {
      fail('Cannot widen or redirect an existing "ask" rule by changing or removing its tool name (would disturb the operator).', 'AUTOMATED_SETTINGS_OPERATOR_ONLY')
    }
    if (base.trigger?.match) {
      const baseMatch = String(base.trigger.match).toLowerCase()
      const nextMatch = String(rule.trigger?.match ?? '').toLowerCase()
      if (!nextMatch.includes(baseMatch)) {
        fail('Cannot widen an existing "ask" rule by removing or broadening its match filter (would disturb the operator more often).', 'AUTOMATED_SETTINGS_OPERATOR_ONLY')
      }
    }
  }

  // A command runs outside the agent's own tool calls, so it meets no approval and
  // no gate. Only the operator decides what runs, and when.
  if ([rule, base].some((entry) => entry?.prepare?.kind === 'command')) {
    const unchanged = base !== undefined && isDeepStrictEqual(behaviorOf(rule), behaviorOf(base))
    const enabling = rule.enabled !== false && base?.enabled === false
    if (!unchanged || enabling) {
      fail('Only the operator may create, change or enable a rule that runs a command, in Settings or /automated. You may disable or remove one.', 'AUTOMATED_SETTINGS_OPERATOR_ONLY')
    }
  }

  // 2. Never allow interactive operator-question tools inside automated subagent preparers.
  if (isObj(rule.prepare?.tools) && Array.isArray(rule.prepare.tools.allow)) {
    const forbidden = rule.prepare.tools.allow.find((t) => typeof t === 'string' && INTERACTIVE_TOOLS.has(t.trim()))
    if (forbidden) {
      fail(`Automated subagent preparers cannot allow interactive operator tool "${forbidden.trim()}".`, 'AUTOMATED_SETTINGS_OPERATOR_ONLY')
    }
  }

  // 3. Smart default toolset on live-seam subagent preparers (prevents nested approval pauses).
  if (base === undefined && isLiveSeam && (prepKind === 'spawn' || prepKind === 'fork') && !hasExplicitPrepareTools(args)) {
    rule.prepare = { ...rule.prepare, tools: 'readonly' }
    notes.push('Defaulted prepare.tools to "readonly" on this live seam so the reviewer cannot trigger mutating tool approvals; pass prepare_tools explicitly to override.')
  } else if (isLiveSeam && (prepKind === 'spawn' || prepKind === 'fork') && rule.prepare?.tools === undefined) {
    notes.push('Note: prepare.tools="inherit" on a live seam lets the child reviewer call mutating tools while the parent is paused (interactive user-question tools remain blocked); prefer "readonly" or "none" unless mutation is intended.')
  }

  // 4. Provable deadlock / permanent-failure refusals.
  if (triggerKind === 'tool-pre' && rule.action === 'deny' && prepKind === 'template'
    && !rule.trigger.name && !rule.trigger.match) {
    fail('Refused unconditional static tool-pre "deny" rule (without trigger.name or trigger.match it denies every tool call). Add a filter or use a model-backed preparer.', 'AUTOMATED_SETTINGS_STALEMATE')
  }
  if (triggerKind === 'tool-post' && rule.action === 'block' && prepKind === 'template'
    && !rule.trigger.name && !rule.trigger.match && rule.trigger.onlyErrors !== true) {
    fail('Refused unconditional static tool-post "block" rule (would block every tool result). Add trigger.name, trigger.match, or onlyErrors: true, or use a model-backed preparer.', 'AUTOMATED_SETTINGS_STALEMATE')
  }
  if (triggerKind === 'post-compaction' && prepKind === 'prefix') {
    fail('post-compaction cannot use prepare kind "prefix" (compaction clears the prior main request). Use "pre-compaction", "detached", or "template" instead.', 'AUTOMATED_SETTINGS_STALEMATE')
  }
  if (isEveryStepStaticLoopRule(rule)) {
    fail('A static-template rule firing every step with every_steps=1 and guide/steer feeds the turn loop indefinitely. Set trigger.every >= 2, every_steps >= 2, restrict step-tools to atLeast >= 1, or use stand/observe or a model-backed preparer.', 'AUTOMATED_SETTINGS_STALEMATE')
  }
  if (current.maxAutoTurns === 0 && isStaticInfiniteWakeRule(rule)) {
    fail('Cannot add or enable a static-template every-turn steer rule while maxAutoTurns is 0 (unlimited wakes would loop forever). Raise maxAutoTurns, increase trigger.every, or use a model-backed preparer.', 'AUTOMATED_SETTINGS_STALEMATE')
  }

  // 5. Non-blocking preflight hints for subtle DSH runtime semantics.
  if (isLiveSeam && prepKind === 'fork' && !CURRENT_TURN_PLACEHOLDERS.test(rule.prepare?.prompt ?? '')) {
    notes.push('Note: fork inherits only completed turns, not the current in-progress turn — include {{activeConversationWithProgress}}, {{toolArgs}}, or {{toolOutput}} if the reviewer needs current-turn work.')
  }
  if (rule.action === 'stand' && prepKind === 'template' && DYNAMIC_STAND_PLACEHOLDERS.test(rule.prepare?.template ?? '')) {
    notes.push('Note: dynamic placeholders ({{now}}/{{step}}/{{occurrence}}) in a stand rule cause DSH to emit a new runtime-context snapshot on every firing.')
  }
  if (triggerKind === 'tool-post' && rule.trigger.onlyErrors === true && rule.action !== 'block') {
    notes.push('Note: tool-post with onlyErrors is meant for in-seam interception (action="block", or immediate pre-spill additionalContexts). For post-call notes or observations on failures (including timeouts), prefer trigger_kind="tool-result" with {"outcome":"failed"}.')
  }

  return notes
}

/** Preset name for a stored action, when it is one of the three switches. */
export function presetName(action) {
  if (typeof action === 'string') return ACTION_PRESETS[action] ? action : undefined
  if (!isObj(action)) return undefined
  if (action.kind === 'compact' || action.kind === 'observe' || action.kind === 'deny' || action.kind === 'ask' || action.kind === 'block') return action.kind
  for (const [name, preset] of Object.entries(ACTION_PRESETS)) {
    if (preset.kind) continue
    if (preset.start === action.start && preset.text === action.text && preset.injection === action.injection) {
      return name
    }
  }
  return undefined
}

/** The delivered text of a rule, without its wrapper marker. */
function ruleText(rule) {
  const prepare = isObj(rule?.prepare) ? rule.prepare : {}
  const raw = prepare.kind === 'command' ? prepare.run : promptOf(prepare)
  if (typeof raw !== 'string') return ''
  const body = raw.replace(/^\s*TEXT:\s*/i, '').replace(/<\/?system-reminder>/gi, ' ').replace(/\s+/g, ' ').trim()
  return body.length > 200 ? `${body.slice(0, 197)}…` : body
}

/** Model-facing row for one rule. */
export function renderRule(rule, index = 0) {
  const id = typeof rule?.id === 'string' && rule.id !== '' ? rule.id : `rule-${index}`
  const every = rule?.coalesce?.everySteps
  const tools = rule?.prepare?.tools
  return {
    id,
    name: typeof rule?.name === 'string' && rule.name !== '' ? rule.name : id,
    enabled: rule?.enabled !== false,
    ...(rule?.trial === true ? { trial: true } : {}),
    trigger: isObj(rule?.trigger) ? rule.trigger : {},
    action: presetName(rule?.action) ?? 'custom',
    preparer: rule?.prepare?.kind ?? 'template',
    ...(tools !== undefined ? { prepare_tools: tools } : {}),
    every_steps: Number.isFinite(every) && every > 0 ? every : 1,
    wrapper: typeof rule?.wrapper === 'string' ? rule.wrapper : '',
    text: ruleText(rule),
  }
}

/** Model-facing view of the whole writable configuration. */
export function renderState(values) {
  return {
    settings: {
      maxAutoTurns: Number.isSafeInteger(values?.maxAutoTurns) ? values.maxAutoTurns : 3,
      logFirings: values?.logFirings === true,
      agentTool: values?.agentTool !== false,
    },
    rules: (Array.isArray(values?.rules) ? values.rules : []).map(renderRule),
  }
}

/** Add the reminder marker when the operator supplied bare text. */
function withTextMarker(text) {
  const trimmed = String(text).trim()
  if (trimmed === '') return 'NONE'
  return /^TEXT:/i.test(trimmed) ? trimmed : `TEXT: ${trimmed}`
}

/** Fresh rule id that no current rule uses. */
function freshId(rules) {
  const taken = new Set(rules.map((rule) => rule?.id).filter((id) => typeof id === 'string'))
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const candidate = `rule-${Date.now().toString(36)}-${attempt.toString(36)}`
    if (!taken.has(candidate)) return candidate
  }
  return `rule-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * Build the rule to store from an existing rule plus the flat convenience
 * parameters, or a complete `rule` object when one is supplied.
 * @param {object|undefined} base - rule being updated; undefined for add.
 * @param {object} args - tool arguments.
 * @param {object[]} rules - the current list, for id generation.
 * @returns {object} un-normalized rule ready for validation.
 */
export function composeRule(base, args, rules) {
  const rule = base === undefined ? {} : cloneRule(base)
  if (args.rule !== undefined) {
    if (!isObj(args.rule)) fail('rule must be an object', 'AUTOMATED_SETTINGS_INVALID_RULE')
    Object.assign(rule, cloneRule(args.rule))
  }
  if (typeof args.name === 'string' && args.name.trim() !== '') rule.name = args.name.trim()
  if (args.trigger !== undefined && !isObj(args.trigger)) fail('trigger must be an object', 'AUTOMATED_SETTINGS_INVALID_RULE')
  if (args.trigger_kind !== undefined || args.trigger !== undefined) {
    const kind = args.trigger_kind ?? args.trigger?.kind ?? rule.trigger?.kind
    rule.trigger = { ...(rule.trigger?.kind === kind ? rule.trigger : {}), ...args.trigger, kind }
  }
  if (args.prepare !== undefined) {
    if (!isObj(args.prepare)) fail('prepare must be an object', 'AUTOMATED_SETTINGS_INVALID_RULE')
    const kind = args.prepare.kind ?? rule.prepare?.kind ?? 'template'
    rule.prepare = { ...(rule.prepare?.kind === kind ? rule.prepare : {}), ...args.prepare, kind }
  }
  if (args.prepare_tools !== undefined) {
    const prepare = isObj(rule.prepare) ? { ...rule.prepare } : { kind: 'template' }
    if (args.prepare_tools === 'inherit' || args.prepare_tools === null) delete prepare.tools
    else prepare.tools = args.prepare_tools
    rule.prepare = prepare
  }
  if (typeof args.text === 'string') {
    if (!args.text.replace(/^\s*TEXT:\s*/i, '').trim()) fail('text must not be empty', 'AUTOMATED_SETTINGS_INVALID_RULE')
    const prepare = isObj(rule.prepare) ? { ...rule.prepare } : { kind: 'template' }
    if (prepare.kind === 'command') prepare.run = args.text
    else if (prepare.kind !== 'template') prepare.prompt = args.text
    else {
      prepare.kind = 'template'
      prepare.template = withTextMarker(args.text)
    }
    rule.prepare = prepare
  }
  if (typeof args.rule_action === 'string') rule.action = args.rule_action
  if (args.every_steps !== undefined) {
    const every = Number(args.every_steps)
    if (!Number.isSafeInteger(every) || every < CONFIG_LIMITS.minEverySteps || every > CONFIG_LIMITS.maxEverySteps) {
      fail(`every_steps must be an integer between ${CONFIG_LIMITS.minEverySteps} and ${CONFIG_LIMITS.maxEverySteps}`, 'AUTOMATED_SETTINGS_INVALID_RULE')
    }
    rule.coalesce = { ...(isObj(rule.coalesce) ? rule.coalesce : {}), everySteps: every }
  }
  if (args.wrapper !== undefined) {
    if (typeof args.wrapper !== 'string') fail('wrapper must be a string', 'AUTOMATED_SETTINGS_INVALID_RULE')
    rule.wrapper = args.wrapper
  }
  if (args.enabled !== undefined) rule.enabled = args.enabled === true
  if (args.trial === true) rule.trial = true
  else if (args.trial === false) delete rule.trial
  if (base === undefined) {
    // A brand-new rule needs a trigger and something to deliver.
    if (!isObj(rule.trigger)) rule.trigger = { kind: 'manual' }
    if (!isObj(rule.prepare)) {
      fail('a new rule needs text or prepare: nothing would be delivered otherwise', 'AUTOMATED_SETTINGS_INVALID_RULE')
    }
  }
  if (base === undefined && typeof args.id === 'string' && args.id !== '') rule.id = args.id
  if (typeof rule.id !== 'string' || rule.id === '') rule.id = freshId(rules)
  if (typeof rule.name !== 'string' || rule.name === '') rule.name = rule.id
  return rule
}

/**
 * Validate a composed rule with the same normalizer the config loader uses,
 * then keep the stored form (preset action names) the Config schema accepts.
 * @param {object} rule - composed rule.
 * @param {number} index - position, for error messages.
 * @returns {object} rule safe to store.
 */
export function validateRule(rule, index) {
  const stored = cloneRule(rule)
  if (stored.trigger?.kind === 'subagent' && ['spawn','fork'].includes(stored.prepare?.kind)) {
    fail('A child lifecycle trigger cannot launch another child reviewer', 'AUTOMATED_SETTINGS_INVALID_RULE')
  }
  if (!isObj(stored.trigger) || typeof stored.trigger.kind !== 'string'
    || !TRIGGER_KINDS.includes(stored.trigger.kind)) {
    fail(`trigger_kind must be one of ${TRIGGER_KINDS.join(', ')}`, 'AUTOMATED_SETTINGS_INVALID_RULE')
  }
  let normalized
  try {
    normalized = normalizeRule(stored, index)
  } catch (cause) {
    fail(String(cause?.message ?? cause), 'AUTOMATED_SETTINGS_INVALID_RULE')
  }
  const preset = presetName(normalized.action)
  if (preset === undefined) {
    fail('rule_action must be guide, steer, stand, compact, observe, deny, ask or block', 'AUTOMATED_SETTINGS_INVALID_RULE')
  }
  stored.action = preset
  return stored
}

function indexOfRule(rules, id) {
  const index = rules.findIndex((rule) => rule?.id === id)
  if (index === -1) fail(`no rule with id "${id}"`, 'AUTOMATED_SETTINGS_UNKNOWN_RULE')
  return index
}

/** A pack's missing rules, ready to add; `trial` adds them as a trial. */
function packAdditions(pack, rules, trial) {
  const existing = new Set(rules.map((rule) => rule.id))
  return pack.rules.filter((rule) => !isAskAction(rule.action) && !existing.has(rule.id))
    .map((rule) => (trial === true ? { ...cloneRule(rule), trial: true } : cloneRule(rule)))
}

/** Whether a stored rule is a pack's own rule, unedited. Being on trial is not an edit. */
function isPackCopy(rule, pack) {
  try {
    const { trial, ...stored } = normalizeRule(cloneRule(rule), 0)
    return pack.rules.some((original) => isDeepStrictEqual(normalizeRule(cloneRule(original), 0), stored))
  } catch {
    return false
  }
}

function assertUnique(rules) {
  const seen = new Set()
  for (const rule of rules) {
    const id = rule?.id
    if (typeof id !== 'string' || id === '') continue
    if (seen.has(id)) fail(`duplicate rule id "${id}"`, 'AUTOMATED_SETTINGS_INVALID_RULE')
    seen.add(id)
  }
}

/**
 * Turn one tool call into ordered settings writes plus the state they produce.
 * Pure: no I/O, no clock other than id generation.
 * @param {object} args - validated tool arguments.
 * @param {object} values - current resolved config (`rules`, knobs, gate).
 * @param {object[]} [extraRules] - the asking session's own rules, for the wake-budget check.
 * @param {object} [base] - the config a reset falls back to.
 * @returns {{ ops: Array<object>, changed: string[], values: object }} writes and post-state.
 */
export function planSettingsAction(args, values, extraRules = [], base = undefined) {
  const action = args?.action
  if (!ACTIONS.includes(action)) {
    fail(`action must be one of ${ACTIONS.join(', ')}`, 'AUTOMATED_SETTINGS_INVALID_ACTION')
  }
  const current = {
    maxAutoTurns: Number.isSafeInteger(values?.maxAutoTurns) ? values.maxAutoTurns : 3,
    logFirings: values?.logFirings === true,
    agentTool: values?.agentTool !== false,
    rules: Array.isArray(values?.rules) ? values.rules.map(cloneRule) : [],
  }
  const writeRules = (rules, notes = []) => {
    assertUnique(rules)
    if (rules.length > CONFIG_LIMITS.maxRules) {
      fail(`cannot store more than ${CONFIG_LIMITS.maxRules} rules`, 'AUTOMATED_SETTINGS_INVALID_RULE')
    }
    return {
      ops: [{ op: 'set', path: ['rules'], value: rules }],
      changed: ['rules'],
      values: { ...current, rules },
      notes,
    }
  }

  if (action === 'apply_pack' || action === 'remove_pack') {
    const pack = PACKS.find(p => p.id === args.id)
    if (!pack) fail('Unknown pack id. Call packs first.', 'AUTOMATED_SETTINGS_INVALID_ARGS')
    const existing = new Set(current.rules.map(rule => rule.id))
    if (action === 'apply_pack') {
      const skippedAsk = pack.rules.filter(rule => isAskAction(rule.action) && !existing.has(rule.id))
      const toAdd = packAdditions(pack, current.rules, args.trial)
      const notes = skippedAsk.length > 0
        ? [`Skipped interactive "ask" rule(s) from ${pack.id}: ${skippedAsk.map(r => r.id).join(', ')} (only the operator may enable "ask" prompts in Settings or /automated).`]
        : []
      if (toAdd.length > 0) return writeRules(current.rules.concat(toAdd), notes)
      return { ops: [], changed: [], values: current, notes }
    }
    const next = current.rules.filter(rule => !isPackCopy(rule, pack))
    if (next.length !== current.rules.length) return writeRules(next)
    return { ops: [], changed: [], values: current, notes: [] }
  }
  if (action === 'list' || action === 'packs') {
    return { ops: [], changed: [], values: current, notes: [] }
  }

  if (action === 'add') {
    const rule = validateRule(composeRule(undefined, args, current.rules), current.rules.length)
    const notes = applyToolGuardrails(rule, undefined, current, args)
    const rules = current.rules.slice()
    const at = args.index === undefined ? rules.length : Math.max(0, Math.min(rules.length, Math.trunc(args.index)))
    rules.splice(at, 0, rule)
    return writeRules(rules, notes)
  }

  if (action === 'update') {
    const id = typeof args.id === 'string' ? args.id : fail('id is required for update', 'AUTOMATED_SETTINGS_INVALID_ARGS')
    const index = indexOfRule(current.rules, id)
    const base = current.rules[index]
    const rule = validateRule(composeRule(base, args, current.rules), index)
    rule.id = base.id ?? rule.id
    const notes = applyToolGuardrails(rule, base, current, args)
    const rules = current.rules.slice()
    rules[index] = rule
    return writeRules(rules, notes)
  }

  if (action === 'remove') {
    const id = typeof args.id === 'string' ? args.id : fail('id is required for remove', 'AUTOMATED_SETTINGS_INVALID_ARGS')
    const index = indexOfRule(current.rules, id)
    const rules = current.rules.filter((_, at) => at !== index)
    return writeRules(rules)
  }

  if (action === 'enable' || action === 'disable') {
    const id = typeof args.id === 'string' ? args.id : fail(`id is required for ${action}`, 'AUTOMATED_SETTINGS_INVALID_ARGS')
    const index = indexOfRule(current.rules, id)
    const base = current.rules[index]
    const updated = { ...base, enabled: action === 'enable' }
    const notes = action === 'enable' ? applyToolGuardrails(validateRule(updated, index), base, current, args) : []
    const rules = current.rules.slice()
    rules[index] = updated
    return writeRules(rules, notes)
  }

  if (action === 'move') {
    const id = typeof args.id === 'string' ? args.id : fail('id is required for move', 'AUTOMATED_SETTINGS_INVALID_ARGS')
    if (!Number.isSafeInteger(args.index)) fail('index is required for move', 'AUTOMATED_SETTINGS_INVALID_ARGS')
    const index = indexOfRule(current.rules, id)
    const rules = current.rules.slice()
    const [rule] = rules.splice(index, 1)
    const at = Math.max(0, Math.min(rules.length, args.index))
    rules.splice(at, 0, rule)
    return writeRules(rules)
  }

  if (action === 'set') {
    const key = args.key
    if (key === GATE_KEY) {
      fail('the agentTool switch belongs to the operator and cannot be changed through this tool', 'AUTOMATED_SETTINGS_GATE')
    }
    if (!SETTING_KEYS.includes(key)) {
      fail(`key must be one of ${SETTING_KEYS.join(', ')}`, 'AUTOMATED_SETTINGS_INVALID_ARGS')
    }
    if (key === 'maxAutoTurns') {
      const value = args.value
      if (!Number.isSafeInteger(value) || value < 0 || value > CONFIG_LIMITS.maxAutoTurns) {
        fail(`maxAutoTurns must be an integer between 0 and ${CONFIG_LIMITS.maxAutoTurns}`, 'AUTOMATED_SETTINGS_INVALID_ARGS')
      }
      if (value === 0 && (current.rules.some(isStaticInfiniteWakeRule) || extraRules.some(isStaticInfiniteWakeRule))) {
        fail('Cannot set maxAutoTurns to 0 (unlimited) while an enabled static-template every-turn steer rule is active.', 'AUTOMATED_SETTINGS_STALEMATE')
      }
      return {
        ops: [{ op: 'set', path: [key], value }],
        changed: [key],
        values: { ...current, maxAutoTurns: value },
        notes: [],
      }
    }
    if (typeof args.value !== 'boolean') fail('logFirings must be a boolean', 'AUTOMATED_SETTINGS_INVALID_ARGS')
    return {
      ops: [{ op: 'set', path: [key], value: args.value }],
      changed: [key],
      values: { ...current, logFirings: args.value },
    }
  }

  // reset
  const requested = args.keys === undefined ? [...RESET_KEYS] : args.keys
  if (!Array.isArray(requested) || requested.length === 0) {
    fail(`keys must list one or more of ${RESET_KEYS.join(', ')}`, 'AUTOMATED_SETTINGS_INVALID_ARGS')
  }
  const keys = []
  for (const key of requested) {
    if (key === GATE_KEY) {
      fail('the agentTool switch belongs to the operator and cannot be changed through this tool', 'AUTOMATED_SETTINGS_GATE')
    }
    if (!RESET_KEYS.includes(key)) fail(`cannot reset ${String(key)}`, 'AUTOMATED_SETTINGS_INVALID_ARGS')
    if (!keys.includes(key)) keys.push(key)
  }
  if (keys.includes('rules')) refuseRestoring(base?.rules, current.rules)
  return {
    ops: keys.map((key) => ({ op: 'unset', path: [key] })),
    changed: keys,
    values: current,
  }
}

/**
 * Plan a session-scoped mutation as ordered DecisionOp entries for `applyDecision`.
 * Pure: validates rules identically to `planSettingsAction` without touching profile defaults.
 * @param {object} args - validated tool arguments.
 * @param {object} values - current effective session values (`rules`, knobs, gate).
 * @param {object[]} [defaults] - the profile's rules, which a reset restores.
 * @returns {{ ops: Array<object>, changed: string[], values: object }} decision ops and post-state.
 */
export function planSessionAction(args, values, defaults = []) {
  const action = args?.action
  if (!ACTIONS.includes(action)) {
    fail(`action must be one of ${ACTIONS.join(', ')}`, 'AUTOMATED_SETTINGS_INVALID_ACTION')
  }
  if (action === 'set') {
    fail('maxAutoTurns and logFirings are profile-wide settings; omit scope or pass scope: "profile".', 'AUTOMATED_SETTINGS_INVALID_ARGS')
  }
  if (action === 'move') {
    fail('Rule ordering is profile-wide; pass scope: "profile" to reorder rules.', 'AUTOMATED_SETTINGS_INVALID_ARGS')
  }
  const current = {
    maxAutoTurns: Number.isSafeInteger(values?.maxAutoTurns) ? values.maxAutoTurns : 3,
    logFirings: values?.logFirings === true,
    agentTool: values?.agentTool !== false,
    rules: Array.isArray(values?.rules) ? values.rules.map(cloneRule) : [],
  }
  if (action === 'list' || action === 'packs') {
    return { ops: [], changed: [], values: current, notes: [] }
  }
  if (action === 'apply_pack' || action === 'remove_pack') {
    const pack = PACKS.find(p => p.id === args.id)
    if (!pack) fail('Unknown pack id. Call packs first.', 'AUTOMATED_SETTINGS_INVALID_ARGS')
    if (action === 'apply_pack') {
      const existing = new Set(current.rules.map(rule => rule.id))
      const skippedAsk = pack.rules.filter(rule => isAskAction(rule.action) && !existing.has(rule.id))
      const toAdd = packAdditions(pack, current.rules, args.trial)
      const notes = skippedAsk.length > 0
        ? [`Skipped interactive "ask" rule(s) from ${pack.id}: ${skippedAsk.map(r => r.id).join(', ')} (only the operator may enable "ask" prompts in Settings or /automated).`]
        : []
      if (toAdd.length === 0) return { ops: [], changed: [], values: current, notes }
      const next = current.rules.concat(toAdd)
      assertUnique(next)
      if (next.length > CONFIG_LIMITS.maxRules) {
        fail(`cannot store more than ${CONFIG_LIMITS.maxRules} rules`, 'AUTOMATED_SETTINGS_INVALID_RULE')
      }
      return {
        ops: toAdd.map(rule => ({ verb: 'add', line: JSON.stringify(rule) })),
        changed: ['rules'],
        values: { ...current, rules: next },
        notes,
      }
    }
    const toRemove = current.rules.filter(rule => isPackCopy(rule, pack))
    if (toRemove.length === 0) return { ops: [], changed: [], values: current, notes: [] }
    const removeIds = new Set(toRemove.map(rule => rule.id))
    return {
      ops: toRemove.map(rule => ({ verb: 'remove', target: rule.id })),
      changed: ['rules'],
      values: { ...current, rules: current.rules.filter(rule => !removeIds.has(rule.id)) },
      notes: [],
    }
  }
  if (action === 'add') {
    const rule = validateRule(composeRule(undefined, args, current.rules), current.rules.length)
    const notes = applyToolGuardrails(rule, undefined, current, args)
    const next = current.rules.concat([rule])
    assertUnique(next)
    if (next.length > CONFIG_LIMITS.maxRules) {
      fail(`cannot store more than ${CONFIG_LIMITS.maxRules} rules`, 'AUTOMATED_SETTINGS_INVALID_RULE')
    }
    return {
      ops: [{ verb: 'add', line: JSON.stringify(rule) }],
      changed: ['rules'],
      values: { ...current, rules: next },
      notes,
    }
  }
  if (action === 'update') {
    const id = typeof args.id === 'string' ? args.id : fail('id is required for update', 'AUTOMATED_SETTINGS_INVALID_ARGS')
    const index = indexOfRule(current.rules, id)
    const base = current.rules[index]
    const rule = validateRule(composeRule(base, args, current.rules), index)
    rule.id = base.id ?? rule.id
    const notes = applyToolGuardrails(rule, base, current, args)
    const next = current.rules.slice()
    next[index] = rule
    return {
      ops: [{ verb: 'edit', target: rule.id, rest: JSON.stringify(rule) }],
      changed: ['rules'],
      values: { ...current, rules: next },
      notes,
    }
  }
  if (action === 'remove') {
    const id = typeof args.id === 'string' ? args.id : fail('id is required for remove', 'AUTOMATED_SETTINGS_INVALID_ARGS')
    const index = indexOfRule(current.rules, id)
    const targetId = current.rules[index].id
    return {
      ops: [{ verb: 'remove', target: targetId }],
      changed: ['rules'],
      values: { ...current, rules: current.rules.filter((_, at) => at !== index) },
      notes: [],
    }
  }
  if (action === 'enable' || action === 'disable') {
    const id = typeof args.id === 'string' ? args.id : fail(`id is required for ${action}`, 'AUTOMATED_SETTINGS_INVALID_ARGS')
    const index = indexOfRule(current.rules, id)
    const base = current.rules[index]
    const updated = { ...base, enabled: action === 'enable' }
    const notes = action === 'enable' ? applyToolGuardrails(validateRule(updated, index), base, current, args) : []
    const next = current.rules.slice()
    next[index] = updated
    return {
      ops: [{ verb: action, target: base.id }],
      changed: ['rules'],
      values: { ...current, rules: next },
      notes,
    }
  }
  // reset: restore this session's overrides back to profile defaults
  if (args.keys !== undefined) {
    if (!Array.isArray(args.keys) || args.keys.length === 0) {
      fail('keys must list "rules" when resetting session scope', 'AUTOMATED_SETTINGS_INVALID_ARGS')
    }
    for (const key of args.keys) {
      if (key === GATE_KEY) {
        fail('the agentTool switch belongs to the operator and cannot be changed through this tool', 'AUTOMATED_SETTINGS_GATE')
      }
      if (key !== 'rules') {
        fail('only "rules" can be reset in session scope; pass scope: "profile" to reset profile knobs', 'AUTOMATED_SETTINGS_INVALID_ARGS')
      }
    }
  }
  refuseRestoring(defaults, current.rules)
  return {
    ops: [{ verb: 'reset' }],
    changed: ['rules'],
    values: current,
    notes: [],
  }
}

// ---------------------------------------------------------------------------
// Tool definition
// ---------------------------------------------------------------------------

/** What the model reads. One paragraph of purpose, one of limits. */
export const TOOL_DESCRIPTION = [
  'Read and change the automated-instructions settings: the session or default rule list, packs, wake budget, and firing log.',
  'Inside a live session, rule actions default to scope "session" (applies only to this session without affecting other sessions or profile defaults; reset restores this session to profile defaults). Pass scope "profile" to edit profile-wide defaults (required for set and move).',
  'One rule is one trigger, one preparer and one action; use action "add" with trigger_kind, text and rule_action to create one, "update" to change it, "enable"/"disable"/"remove"/"move" to arrange it, "set" for the two profile knobs, and "reset" to revert.',
  'Supports committed triggers plus live seams (turn-stopping, tool-pre, tool-post, tool-result), actions (guide, steer, stand, compact, observe, plus tool-pre deny and tool-post block), and subagent toolsets via prepare.tools / prepare_tools ("inherit" | "none" | "readonly" | { allow?, deny? }).',
  'Use packs to browse, apply_pack with id to add missing rules, remove_pack with id to delete unchanged copies only. Non-template preparers can incur extra model calls. Steer may wake idle agents. maxAutoTurns 0 is unlimited.',
  'A rule with trial true records when it would have acted, without acting; the operator reads the counts with /automated trials. Rules that run a command belong to the operator.',
  'The agentTool switch decides whether this tool exists at all and is not writable here.',
].join(' ')

/** Parameter spec (author form; defineTool compiles it to JSON Schema). */
export const TOOL_PARAMETERS = {
  action: {
    type: 'string',
    required: true,
    enum: [...ACTIONS],
    description: 'list reads rules and settings; add/update/remove/enable/disable/move change one rule; set changes one profile knob; reset reverts session overrides (session scope) or restores shipped defaults (profile scope).',
  },
  scope: {
    type: 'string',
    enum: [...SCOPES],
    description: 'Target scope: "session" (default inside a live session for rule actions) affects only this session; "profile" edits profile-wide defaults (required for set and move).',
  },
  id: {
    type: 'string',
    description: 'Rule id from list, or pack id from packs for apply_pack / remove_pack.',
  },
  rule: {
    type: 'json',
    description: 'Complete rule object for add or update. Advanced: prefer the field parameters, which merge into it.',
  },
  name: { type: 'string', description: 'Rule name shown in the settings page.' },
  trigger_kind: {
    type: 'string',
    enum: [...TRIGGER_KINDS],
    description: 'What fires the rule. manual fires only from the /automated run command.',
  },
  trigger: {
    type: 'json',
    description: 'Extra trigger parameters, for example {"every":5} or {"prefix":"src/","first":true}. File filters are literal prefixes, not globs. tool-result takes {"outcome":"failed"|"partial"|"empty"|"overwrote"} (default failed) and an optional tool name; it reads DSH\'s own facts, so prefer it to matching error text with tool-post. turn-stopping takes {"afterEdits":true} to skip turns that saved no file. always needs rule_action stand and keeps its text in context for the whole session.',
  },
  text: {
    type: 'string',
    description: 'Template text or reviewer prompt. Prefix and detached reviews offer no_action(reason) and intervene(text); a plain-text stop reply is forwarded. Set wrapper to an empty string for bare delivery.',
  },
  prepare: {
    type: 'json',
    description: 'Complete preparer object for model-backed rules (prefix, detached, pre-compaction, spawn, fork). spawn and fork also accept tools: "inherit" | "none" | "readonly" | { allow?, deny? }.',
  },
  prepare_tools: {
    type: 'json',
    description: 'Shorthand for prepare.tools on spawn/fork preparers: "inherit", "none", "readonly", or { allow?: string[], deny?: string[] }.',
  },
  rule_action: {
    type: 'string',
    enum: ['guide', 'steer', 'stand', 'compact', 'observe', 'deny', 'ask', 'block'],
    description: 'guide queues next-step input (or post-execute additionalContexts); steer requests a wake; stand updates runtime context; compact runs harness compaction; observe records a note without messaging the agent; deny gates tool-pre calls; block turns tool-post results into error feedback. ask is operator-only in Settings or /automated.',
  },
  every_steps: { type: 'number', description: `Fire at most once every N admitted steps (${CONFIG_LIMITS.minEverySteps}–${CONFIG_LIMITS.maxEverySteps}). Default 1. Ignored for hard gates.` },
  enabled: { type: 'boolean', description: 'Whether the rule starts enabled. Default true.' },
  trial: { type: 'boolean', description: 'For add, update and apply_pack: record when the rule would act instead of acting. false ends a trial.' },
  index: { type: 'number', description: 'Insert position for add, or destination position for move. Appends when omitted.' },
  key: { type: 'string', enum: [...SETTING_KEYS], description: 'Setting key for set.' },
  value: { type: 'json', description: `New value for set: an integer 0–${CONFIG_LIMITS.maxAutoTurns} for maxAutoTurns (0 = unlimited), a boolean for logFirings.` },
  keys: {
    type: 'array',
    items: { type: 'string', enum: [...RESET_KEYS] },
    description: 'Which settings reset restores. Defaults to rules, maxAutoTurns and logFirings.',
  },
}

/** Canonical result: the state after the call, never prose. */
export const TOOL_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    scope: { type: 'string' },
    action: { type: 'string' },
    changed: { type: 'array', items: { type: 'string' } },
    settings: {
      type: 'object',
      additionalProperties: false,
      properties: {
        maxAutoTurns: { type: 'number' },
        logFirings: { type: 'boolean' },
        agentTool: { type: 'boolean' },
      },
    },
    rules: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          enabled: { type: 'boolean' },
          trial: { type: 'boolean' },
          trigger: { type: 'json' },
          action: { type: 'string' },
          preparer: { type: 'string' },
          prepare_tools: { type: 'json' },
          every_steps: { type: 'number' },
          wrapper: { type: 'string' },
          text: { type: 'string' },
        },
      },
    },
    note: { type: 'string' },
    // Session-scoped changes this call applied. The presentation meta carries
    // them into the session log, where restarts and the dock fold them back.
    decisions: { type: 'array', items: { type: 'json' } },
  },
}

/** Model-facing text for one result value. */
export function renderSettingsText(value) {
  const settings = value?.settings ?? {}
  const rules = Array.isArray(value?.rules) ? value.rules : []
  const lines = []
  const changed = Array.isArray(value?.changed) ? value.changed : []
  const scopeTag = value?.scope ? ` [${value.scope}]` : ''
  lines.push(`${value?.action ?? 'state'}${scopeTag}: ${changed.length > 0 ? `wrote ${changed.join(', ')}` : 'no change'}`)
  lines.push(`settings: maxAutoTurns=${settings.maxAutoTurns}${settings.maxAutoTurns === 0 ? ' (unlimited wakes)' : ''} logFirings=${settings.logFirings} agentTool=${settings.agentTool}`)
  lines.push(`rules: ${rules.length} total, ${rules.filter((rule) => rule.enabled).length} enabled`)
  for (const rule of rules) {
    // The same words the composer dock shows, plus the preset name the
    // `rule_action` parameter takes.
    const trigger = triggerLabel(rule.trigger ?? {})
    const isGate = isHardGateAction(rule.action)
    const cadence = !isGate && rule.every_steps > 1 ? ` · at most 1/${rule.every_steps} steps` : ''
    const gateTag = isGate ? ' · hard gate, every call' : ''
    const wrap = rule.wrapper ? ' custom wrapper' : ''
    const toolset = rule.prepare_tools === undefined ? ''
      : typeof rule.prepare_tools === 'string' ? ` tools=${rule.prepare_tools}`
      : ' tools=custom'
    const extra = rule.preparer === 'command' ? ' · runs a command, silent unless it fails'
      : rule.preparer && rule.preparer !== 'template' ? ` · ${rule.preparer}${toolset} (extra model work)` : ''
    lines.push(`- ${rule.id} [${rule.enabled ? rule.trial ? 'trial' : 'on' : 'off'}] ${trigger} → ${actionLabel(rule.action)} (${rule.action})${cadence}${gateTag}${wrap}${extra} — ${rule.name}${rule.text ? `: ${rule.text}` : ''}`)
  }
  if (value?.note || changed.length > 0) lines.push(value?.note ?? APPLIES_NOTE)
  return lines.join('\n')
}

/**
 * Output declaration shared by the definition. `presentationMeta` is persisted
 * on the call's `tool/result` (or `tool/ptc-dispatch`), so a session-scoped
 * change is part of the session log without any event type of its own.
 */
export const TOOL_OUTPUT = {
  schema: TOOL_OUTPUT_SCHEMA,
  render: (_args, value) => [{ type: 'text', text: renderSettingsText(value) }],
  presentationMeta: (_args, value) => (Array.isArray(value?.decisions) && value.decisions.length > 0
    ? { decisions: value.decisions }
    : {}),
}

function presentCall(args) {
  const action = typeof args?.action === 'string' ? args.action : 'settings'
  const subject = typeof args?.id === 'string' ? args.id : typeof args?.key === 'string' ? args.key : undefined
  const scopeTag = args?.scope === 'profile' || args?.scope === 'session' ? ` [${args.scope}]` : ''
  return {
    card: 'generic',
    title: `Automated settings: ${action}${subject === undefined ? '' : ` ${subject}`}${scopeTag}`,
    kind: 'other',
    rawInput: args,
  }
}

/**
 * Build the tool definition.
 * @param {object} deps - injected side effects.
 * @param {(spec: object) => object} deps.defineTool - DSH `defineTool`.
 * @param {(message: string, code: string) => Error} deps.makeError - HarnessError factory.
 * @param {() => Promise<{ values: object, revision: number, base?: object }>} deps.readState - current profile settings, and what a reset falls back to.
 * @param {(ops: object[], revision: number) => Promise<void>} deps.mutate - profile settings write.
 * @param {() => boolean} deps.isEnabled - operator gate.
 * @param {(exec: object) => Promise<object|undefined>|object|undefined} [deps.sessionScope] - optional live session scope adapter.
 * @returns {object} a registered-ready tool definition.
 */
export function createAutomatedSettingsTool(deps) {
  const { defineTool, makeError, readState, mutate, isEnabled, sessionScope } = deps
  return defineTool({
    name: TOOL_NAME,
    description: TOOL_DESCRIPTION,
    parameters: TOOL_PARAMETERS,
    output: TOOL_OUTPUT,
    // The tool edits host settings; it neither runs on nor reads the machine a
    // call targets, so it stays available under any execution environment.
    host: 'independent',
    presentCall,
    async execute(args, exec) {
      try {
        if (typeof isEnabled === 'function' && !isEnabled()) {
          fail('the operator turned the automated_settings tool off', 'AUTOMATED_SETTINGS_DISABLED')
        }
        if (exec?.agent?.session?.header?.origin === 'subagent' || exec?.agent?.session?.header?.delegationDepth > 0) {
          fail('a subagent cannot change deployment settings', 'AUTOMATED_SETTINGS_SUBAGENT')
        }
        if (args.scope !== undefined && !SCOPES.includes(args.scope)) {
          fail(`scope must be one of ${SCOPES.join(', ')}`, 'AUTOMATED_SETTINGS_INVALID_ARGS')
        }
        const liveSession = typeof sessionScope === 'function' ? await sessionScope(exec) : undefined
        const profileOnly = args.action === 'set' || args.action === 'move'
        let targetScope
        if (args.scope === 'session') {
          if (profileOnly) {
            fail(
              args.action === 'set'
                ? 'maxAutoTurns and logFirings are profile-wide settings; omit scope or pass scope: "profile".'
                : 'Rule ordering is profile-wide; pass scope: "profile" to reorder rules.',
              'AUTOMATED_SETTINGS_INVALID_ARGS',
            )
          }
          if (!liveSession) {
            fail('session scope is unavailable outside a live session; pass scope: "profile".', 'AUTOMATED_SETTINGS_INVALID_ARGS')
          }
          targetScope = 'session'
        } else if (args.scope === 'profile') {
          targetScope = 'profile'
        } else if (profileOnly || args.action === 'packs' || !liveSession) {
          targetScope = 'profile'
        } else {
          targetScope = 'session'
        }

        const notes = []
        let changed = []
        let afterValues
        let didWrite = false
        let decisions = []

        if (targetScope === 'session') {
          const before = await liveSession.read()
          const planned = planSessionAction(args, before.values, before.defaults)
          changed = planned.changed
          if (planned.ops.length > 0) {
            await liveSession.apply(planned.ops)
            didWrite = true
            decisions = planned.ops
          }
          afterValues = didWrite ? (await liveSession.read()).values : before.values
          if (didWrite) notes.push(SESSION_APPLIES_NOTE)
          if (Array.isArray(planned.notes) && planned.notes.length > 0) notes.push(...planned.notes)
        } else {
          const before = await readState()
          const extraRules = liveSession && args.action === 'set' && args.key === 'maxAutoTurns' && args.value === 0
            ? ((await liveSession.read()).values?.rules ?? [])
            : []
          const { ops, changed: profileChanged, notes: planNotes } = planSettingsAction(args, before.values, extraRules, before.base)
          changed = profileChanged
          if (ops.length > 0) {
            if (typeof mutate !== 'function') {
              fail('settings are not writable in this deployment', 'AUTOMATED_SETTINGS_READONLY')
            }
            try {
              await mutate(ops, before.revision)
            } catch (cause) {
              const message = String(cause?.message ?? '')
              if (cause?.code === 'SETTINGS_REVISION_CONFLICT' || /revision/i.test(message)) {
                fail('settings changed while this call was running; read list again and retry', 'AUTOMATED_SETTINGS_CONFLICT')
              }
              if (cause?.code === 'AUTOMATED_SETTINGS_READONLY'
                || /home patch|command-line overlay|read[- ]?only|unavailable/i.test(message)) {
                fail(
                  liveSession
                    ? 'profile settings are read-only in this headless/overlay deployment; omit scope or pass scope: "session" for rule edits'
                    : 'settings are not writable in this deployment',
                  'AUTOMATED_SETTINGS_READONLY',
                )
              }
              throw cause
            }
            didWrite = true
          }
          const after = didWrite ? await readState() : before
          afterValues = after.values
          if (didWrite) notes.push(APPLIES_NOTE)
          if (Array.isArray(planNotes) && planNotes.length > 0) notes.push(...planNotes)
          // Surface dock/session overrides shadowing this session so the agent is never blind to them.
          if (liveSession && typeof liveSession.overridesFor === 'function') {
            const targetIds = args.action === 'list' || args.action === 'reset'
              ? undefined
              : args.action === 'apply_pack' || args.action === 'remove_pack'
                ? PACKS.find(p => p.id === args.id)?.rules?.map(r => r.id)
                : typeof args.id === 'string' ? [args.id] : undefined
            const shadowed = liveSession.overridesFor(targetIds)
            if (shadowed.length > 0) {
              notes.push(
                args.action === 'list'
                  ? `Session overrides active in this session for: ${shadowed.join(', ')} (call list with scope: "session" to inspect effective session rules).`
                  : `Session overrides active in this session for: ${shadowed.join(', ')} — those rules follow this session's overrides rather than profile defaults (use scope: "session" or /automated reset to change them here).`,
              )
            }
          }
        }

        if (args.action === 'packs') {
          notes.push(PACKS.map(p => `${p.id} • ${p.name} — ${p.description} ${p.rules.some(r => r.prepare.kind !== 'template') ? 'COSTLY: additional model call.' : 'Template.'}`).join('\n'))
        }
        if (didWrite) {
          const touchedGate = (args.action === 'add' || args.action === 'update') && (
            isHardGateAction(args.rule_action) || isHardGateAction(args.rule?.action)
            || (args.action === 'update' && isHardGateAction(afterValues?.rules?.find(r => r.id === args.id)?.action))
          )
          const packHasGate = args.action === 'apply_pack' && PACKS.find(p => p.id === args.id)?.rules?.some(r => isHardGateAction(r.action))
          if (touchedGate || packHasGate) {
            const extraEvery = Number(args.every_steps) > 1 ? ' (every_steps does not throttle hard gates.)' : ''
            notes.push(`${HARD_GATE_NOTE}${extraEvery}`)
          }
        }
        return {
          ok: true,
          scope: targetScope,
          action: args.action,
          changed,
          ...renderState(afterValues),
          ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
          ...(decisions.length > 0 ? { decisions } : {}),
        }
      } catch (cause) {
        if (cause instanceof SettingsToolError) throw makeError(cause.message, cause.code)
        throw cause
      }
    },
  })
}
