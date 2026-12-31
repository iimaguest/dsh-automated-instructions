/**
 * dsh-automated-instructions — Host half.
 *
 * A deterministic trigger prepares text, then the rule's action steers it into
 * the session. This file wires the Cordis plugin lifecycle, live execution seams
 * (`turn-stopping`, `tools/pre-execute`, `tools/post-execute`, `tools/result`),
 * the `/automated` command, and the `automated_settings` tool onto the modules
 * in `./lib/host/`.
 *
 * The plugin imports nothing. It runs on a stock DSH install: `agents` is the
 * only required service, and every other capability (llm, systemPrompt,
 * subagents, commands, sessionProjections, spillStore) is optional and degrades
 * per part.
 *
 * @module dsh-automated-instructions
 */
import {
  actionLabel,
  applyDecision,
  coalesceDecision,
  dueOccurrence,
  isHardGateAction,
  isToolAllowed,
  normalizeManualRule,
  parseCommand,
  preparerLabel,
  promptOf,
  textOfBlocks,
  toolOutcome,
  triggerLabel,
} from './lib/core.js'
import { TOOL_NAME, createAutomatedSettingsTool } from './lib/tool.js'
import { createProjectionDefinition } from './lib/projection.js'
import { createConfig, readSettings } from './lib/host/config.js'
import { installDelivery } from './lib/host/deliver.js'
import { AuxiliaryModel, HarnessError, Schema, defineTool, z } from './lib/host/dsh.js'
import { appendFiring, readTrials } from './lib/host/firing-log.js'
import { installPreparers } from './lib/host/prepare.js'
import { installRecords, occurrenceKey } from './lib/host/records.js'
import { createSpill } from './lib/host/spill.js'
import { json } from './lib/host/text.js'

const CLOCK_TICK_MS = 30_000

export const Config = createConfig(Schema)

export const name = 'automated-instructions'
/** The agent registry exists in every composition, including `dsh headless`. */
export const inject = ['agents']

export async function apply(ctx, rawConfig) {
  const settings = readSettings(rawConfig)
  const log = ctx.logger('automated-instructions')
  const sessions = new Map()
  const agents = new Map()
  const lastRequest = new Map()
  const preCompactionSnapshot = new Map()
  const modelInfoCache = new Map()
  const modelInfoInflight = new Set()
  const unavailable = new Set()
  const childToolPolicies = new Map()
  const seamExecConsumed = new WeakMap()

  function markSeamExec(record, exec, key) {
    if (exec && typeof exec === 'object') {
      let seen = seamExecConsumed.get(exec)
      if (!seen) {
        seen = new Set()
        seamExecConsumed.set(exec, seen)
      }
      if (seen.has(key)) return false
      seen.add(key)
      return true
    }
    return host.rememberSeamConsumed(record, key)
  }

  const auxiliarySlot = typeof AuxiliaryModel?.bindSlot === 'function'
    ? AuxiliaryModel.bindSlot(ctx, {
        id: 'automated-instructions-detached',
        label: { en: 'Detached checks', 'zh-CN': '独立检查' },
        defaultModel: 'auxiliary',
        defaultEffort: 'lowest',
      })
    : undefined

  const host = {
    ctx,
    log,
    settings,
    sessions,
    agents,
    lastRequest,
    preCompactionSnapshot,
    modelInfoCache,
    modelInfoInflight,
    unavailable,
    childToolPolicies,
    auxiliarySlot,
    recordFiring(record, rule, occurrence, detail) {
      if (!settings.logFirings) return
      log.info(`${rule.id} ${occurrence}: ${detail}`)
      appendFiring({ at: new Date().toISOString(), session: record?.id, rule: rule.id, occurrence, detail })
    },
  }
  host.spill = createSpill(host)
  installRecords(host)
  installPreparers(host)
  installDelivery(host)

  // -------------------------------------------------------------------------
  // Command surface
  // -------------------------------------------------------------------------

  function describe(record) {
    return {
      sessionId: record.id,
      maxAutoTurns: settings.maxAutoTurns,
      wakeCount: record.wakeCount,
      pending: record.pending.size,
      observations: record.observations.slice(),
      rules: record.rules.map((rule) => {
        const state = record.status.get(rule.id)
        return {
          id: rule.id,
          name: rule.name,
          rule,
          enabled: rule.enabled,
          trigger: rule.trigger.kind,
          triggerLabel: triggerLabel(rule.trigger),
          preparer: rule.prepare.kind,
          preparerLabel: preparerLabel(rule.prepare),
          action: rule.action,
          everySteps: rule.coalesce.everySteps,
          lastDeliveredStep: record.lastDelivered.get(rule.id) ?? null,
          waiting: record.pending.has(rule.id),
          status: state?.state ?? 'idle',
          statusReason: state?.reason,
          statusStep: state?.step,
        }
      }),
    }
  }

  function findRule(record, id) {
    return record.rules.find((rule) => rule.id === id)
  }

  /** Apply one accepted decision and move the runtime onto the new list. */
  function decide(record, op) {
    record.decisions = applyDecision(record.decisions, op)
    host.reconcileRules(record)
  }

  /**
   * Apply a session-scoped decision made via automated_settings. The tool's
   * own `tool/result` (presentation `meta.decisions`) carries the change into
   * the session log, so no custom event type is written here.
   */
  function recordSessionDecision(record, op) {
    decide(record, op)
    if (op.verb === 'reset') {
      record.pending.clear()
      record.clockNext.clear()
      host.armClock(record)
    }
  }

  function ruleText(rule) {
    return `${rule.enabled ? rule.trial ? 'trial' : 'on' : 'off'} ${rule.name} — ${triggerLabel(rule.trigger)} → ${actionLabel(rule.action)}`
  }

  async function handleCommand(input) {
    const op = parseCommand(input?.rawInput)
    const record = host.recordForAgent(input?.agent) ?? host.recordFor(input.agent.session)
    if (record.seedPromise) await record.seedPromise
    const unknown = (id) => ({ kind: 'error', text: `There is no rule called "${id}" in this session.` })
    const parseRule = (text, id) => {
      let raw
      try {
        raw = JSON.parse(text)
      } catch (error) {
        return { error: `The rule did not parse as JSON: ${String(error.message ?? error)}` }
      }
      try {
        return { rule: normalizeManualRule(id === undefined ? raw : { ...raw, id }) }
      } catch (error) {
        return { error: String(error.message ?? error) }
      }
    }
    switch (op.verb) {
      case 'dump':
        return { kind: 'success', text: json(describe(record)) }
      case 'status':
      case 'list':
        return { kind: 'success', text: record.rules.map(ruleText).join('\n') || 'This session runs no rules.' }
      case 'trials': {
        const trials = await readTrials()
        const line = ({ name: rule, count, sessions: seen, since, last }) => `${rule} would have acted ${count === 1 ? 'once' : `${count} times`} in ${seen} session${seen === 1 ? '' : 's'} since ${since.slice(0, 10)}. Latest: ${last.observation.replace(/\s+/g, ' ').slice(0, 160)}`
        return { kind: 'success', text: trials.map(line).join('\n') || 'No rule on trial has come due yet.' }
      }
      case 'enable':
      case 'disable': {
        const rule = findRule(record, op.target)
        if (!rule) return unknown(op.target)
        decide(record, op)
        return { kind: 'success', text: `${rule.name} switched ${op.verb === 'enable' ? 'on' : 'off'} for this session.` }
      }
      case 'remove': {
        const rule = findRule(record, op.target)
        if (!rule) return unknown(op.target)
        decide(record, op)
        return { kind: 'success', text: `${rule.name} removed from this session.` }
      }
      case 'run': {
        const rule = findRule(record, op.target)
        if (!rule) return unknown(op.target)
        if (!rule.enabled || record.skipped) return { kind: 'error', text: 'This rule is disabled or unavailable in this session.' }
        if (isHardGateAction(rule.action)) {
          return { kind: 'error', text: `${rule.name} is a hard-gate rule (${rule.action}) and only runs synchronously on tool calls.` }
        }
        const occurrence = `manual:${globalThis.crypto.randomUUID()}`
        void host.fire(record, rule, occurrence, { forceSoft: false })
        return { kind: 'success', text: `${rule.name} requested. Cooldowns still apply.` }
      }
      case 'add': {
        const parsed = parseRule(op.line)
        if (parsed.error) return { kind: 'error', text: parsed.error }
        if (findRule(record, parsed.rule.id)) {
          return { kind: 'error', text: `A rule called "${parsed.rule.id}" already exists in this session.` }
        }
        decide(record, op)
        return { kind: 'success', text: `${parsed.rule.name} added to this session.` }
      }
      case 'edit': {
        const rule = findRule(record, op.target)
        if (!rule) return unknown(op.target)
        const parsed = parseRule(op.rest, op.target)
        if (parsed.error) return { kind: 'error', text: parsed.error }
        decide(record, op)
        return { kind: 'success', text: `${parsed.rule.name} saved for this session.` }
      }
      case 'reset': {
        decide(record, op)
        record.pending.clear()
        record.clockNext.clear()
        host.armClock(record)
        return { kind: 'success', text: 'This session follows the configured defaults again.' }
      }
      default:
        return {
          kind: 'error',
          text: 'Usage: /automated [status | trials | enable <id> | disable <id> | remove <id> | run <id> | add <json> | edit <id> <json> | reset | dump]',
        }
    }
  }

  // -------------------------------------------------------------------------
  // Live lifecycle & seam wiring
  // -------------------------------------------------------------------------

  ctx.on('agent/created', (payload) => {
    host.applyChildToolPolicy(payload.agent)
    host.onAgent(payload.agent)
  })

  ctx.on('agent/disposed', (payload) => {
    const agent = payload?.agent
    const agentId = agent?.id !== undefined && agent?.id !== null ? String(agent.id) : undefined
    const sessionId = agent?.session?.id !== undefined && agent?.session?.id !== null ? String(agent.session.id) : undefined
    if (agentId) host.releaseChildToolPolicy(agentId)
    if (sessionId && sessionId !== agentId) host.releaseChildToolPolicy(sessionId)
    host.disposeRecord(agent)
  })

  ctx.on('session/event', (session, event) => {
    try {
      host.onSessionEvent(session, event)
    } catch (error) {
      log.warn(`session event handling failed: ${String(error)}`)
    }
  })

  async function onTurnStopping(payload) {
    const agent = payload?.agent
    const record = host.recordForAgent(agent)
    if (!record || record.skipped || payload?.signal?.aborted) return
    if (record.seedPromise) await record.seedPromise
    if (sessions.get(record.id) !== record || record.skipped || !record.hasTurnStoppingRules || payload?.signal?.aborted) return
    // Flush any step-end reminder already waiting in the outbox; if a reminder
    // landed in nextStep since step/start, DSH will continue this turn rather
    // than closing, so save closing checks (e.g. maxPerTurn: 1) until actual close.
    if (record.outbox.length > 0) host.flushOutbox(record)
    if (record.injectedSinceStepStart) return
    const turn = payload?.turn ?? record.state.currentTurn ?? (record.state.turns + 1)
    const isHeavyVerifier = (rule) => rule.trigger.afterEdits === true || rule.prepare.kind === 'spawn' || rule.prepare.kind === 'fork'
    const rulesSnapshot = [...record.rules].toSorted((a, b) => Number(isHeavyVerifier(a)) - Number(isHeavyVerifier(b)))
    const deliveries = []
    let continued = false
    for (const snapRule of rulesSnapshot) {
      if (payload?.signal?.aborted) break
      if (record.outbox.length > 0) host.flushOutbox(record)
      if (record.injectedSinceStepStart) break
      const rule = host.ruleOf(record, snapRule.id)
      if (!rule || !rule.enabled || rule.trigger.kind !== 'turn-stopping') continue
      // If an earlier continuation check (e.g. Keep Going) already steered the turn
      // to keep going, skip end-of-turn verifiers (e.g. Fresh Eyes) until it actually finishes.
      if (continued && isHeavyVerifier(rule)) continue
      const minSteps = rule.trigger.minSteps ?? 0
      if (record.state.turnSteps < minSteps) continue
      const maxPerTurn = rule.trigger.maxPerTurn ?? 1
      const prev = record.turnStoppingCounts.get(rule.id)
      const count = prev?.turn === turn ? prev.count : 0
      if (count >= maxPerTurn) continue
      const saves = record.state.turnSaves.length
      if (rule.trigger.afterEdits === true && saves <= (prev?.turn === turn ? prev.saves : 0)) continue
      const generatedStep = record.state.steps
      const last = Math.max(record.lastPrepared.get(rule.id) ?? -1, record.lastDelivered.get(rule.id) ?? -1)
      const decision = coalesceDecision(rule, generatedStep, last)
      if (!decision.deliver || host.hasInflight(record, rule.id)) continue
      const nextCount = count + 1
      const occurrence = `turn-stopping:${turn}:${nextCount}`
      const key = occurrenceKey(rule.id, occurrence)
      if (record.consumed.has(key)) continue
      record.consumed.add(key)
      record.turnStoppingCounts.set(rule.id, { turn, count: nextCount, saves })
      record.lastPrepared.set(rule.id, generatedStep)
      const firing = { occurrence, generatedStep, deliveredStep: generatedStep }
      const controller = new AbortController()
      try {
        const prepared = await host.prepare(record, rule, firing, payload?.signal, controller)
        if (sessions.get(record.id) !== record || payload?.signal?.aborted) return
        if (!host.isCurrent(record, rule)) continue
        const outcome = host.settle(record, rule, firing, prepared)
        if (outcome.kind === 'message') {
          deliveries.push({ rule, body: outcome.body, firing })
          if (!isHeavyVerifier(rule)) continued = true
        }
      } catch (error) {
        if (controller.signal.aborted || payload?.signal?.aborted) {
          if (payload?.signal?.aborted) break
          continue
        }
        host.status(record, rule, 'failed', { reason: String(error?.message ?? error) })
        log.warn(`${rule.id} ${occurrence} turn-stopping failed (fail-open): ${String(error)}`)
      }
    }
    if (deliveries.length === 0 || payload?.signal?.aborted || sessions.get(record.id) !== record) return
    // Deliver one merged message synchronously into nextStep before
    // agent/turn-stopping settles so DSH continues the SAME turn (preserving
    // "one message per step" and the entire Prefix KV Cache).
    const live = host.liveAgent(record) ?? agent
    if (!live) return
    const usesSteer = deliveries.some((item) => item.rule.action === 'steer')
    const message = host.buildMergedUserMessage(deliveries, usesSteer ? 'steer' : 'inject', false)
    if (usesSteer) live.steer(message)
    else live.inject(message)
    for (const item of deliveries) {
      record.lastDelivered.set(item.rule.id, item.firing.deliveredStep)
      host.status(record, item.rule, usesSteer ? 'steered' : 'injected')
      host.recordFiring(record, item.rule, item.firing.occurrence, 'delivered before turn close')
    }
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    const record = host.recordForAgent(payload?.agent)
    // The first request already carries the standing rules, so wait for them.
    if (record?.seedPromise && !record.readyFlag) await record.seedPromise
    if (record && !record.skipped && record.compactQueue.length > 0 && !record.compacting && !payload?.signal?.aborted) {
      await host.drainCompaction(record, 'pre-step', payload.signal)
    }
    return typeof next === 'function' ? next() : undefined
  })

  function safeToolArgsText(exec) {
    const raw = exec?.args !== undefined ? exec.args : exec?.arguments
    if (raw === undefined) return ''
    if (typeof raw === 'string') return raw
    try { return JSON.stringify(raw) } catch { return String(raw) }
  }

  function collectRawStrings(value, out, depth = 0) {
    if (value == null || depth > 8) return
    if (typeof value === 'string') {
      out.push(value)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) collectRawStrings(item, out, depth + 1)
      return
    }
    if (typeof value === 'object') {
      for (const item of Object.values(value)) collectRawStrings(item, out, depth + 1)
    }
  }

  function safeToolRawArgsText(exec) {
    const raw = exec?.args !== undefined ? exec.args : exec?.arguments
    if (raw === undefined) return ''
    if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object') {
          const parts = []
          collectRawStrings(parsed, parts)
          return parts.join('\n')
        }
      } catch { /* raw text */ }
      return raw
    }
    const parts = []
    collectRawStrings(raw, parts)
    return parts.join('\n')
  }

  function safeToolValueText(result) {
    if (!result || result.value === undefined) return ''
    try { return typeof result.value === 'string' ? result.value : JSON.stringify(result.value) } catch { return String(result.value) }
  }

  function safeToolErrorText(result) {
    if (!result || result.error == null) return ''
    return String(result.error?.message ?? result.error)
  }

  function safeToolOutputText(result) {
    if (!result) return ''
    const parts = []
    const contentText = Array.isArray(result.content) ? textOfBlocks(result.content) : ''
    const hasTextBlock = Array.isArray(result.content)
      && result.content.some((block) => block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '')
    if (contentText) parts.push(contentText)
    if (!hasTextBlock) {
      const valueText = safeToolValueText(result)
      if (valueText && !contentText.includes(valueText)) parts.push(valueText)
    }
    const errorText = safeToolErrorText(result)
    if (errorText && !parts.some((part) => part.includes(errorText))) parts.push(errorText)
    return parts.join('\n')
  }

  function matchesToolTriggerLazy(trigger, toolName, getArgsLower, isError, getOutputLower, getValueLower, getRawArgsLower) {
    if (trigger.name && trigger.name !== toolName) return false
    if (trigger.kind === 'tool-post' && trigger.onlyErrors === true && !isError) {
      return false
    }
    if (trigger.match) {
      const needle = trigger.match.toLowerCase()
      const argsLower = getArgsLower()
      if (argsLower.includes(needle)) return true
      if (typeof getRawArgsLower === 'function' && getRawArgsLower().includes(needle)) return true
      if (trigger.kind === 'tool-post') {
        if (getOutputLower().includes(needle)) return true
        if (typeof getValueLower === 'function' && getValueLower().includes(needle)) return true
      }
      return false
    }
    return true
  }

  async function onToolPreExecute(exec, next) {
    const agent = exec?.agent
    const toolName = String(exec?.name ?? '')
    // Control-plane immunity: never let tool-pre rules or child policies block automated_settings itself.
    if (toolName === TOOL_NAME) return next()
    const childPolicy = host.childToolPolicyForAgent?.(agent)
    if (childPolicy && !isToolAllowed(childPolicy.policy, toolName, { allowRunCode: childPolicy.ptc === true })) {
      return {
        kind: 'deny',
        reason: `Tool "${toolName}" is not permitted by this automated rule's toolset policy.`,
        info: { code: 'AUTOMATED_TOOLSET_DENIED' },
      }
    }
    const record = host.recordForAgent(agent)
    if (!record || exec?.signal?.aborted) return next()
    if (record.skipped) await host.inheritGates(record)
    else if (!record.readyFlag && record.seedPromise) await record.seedPromise
    if (sessions.get(record.id) !== record || !record.hasToolPreRules || exec?.signal?.aborted) return next()
    let callId
    let argsText
    let argsLower
    let rawArgsLower
    const getCallId = () => (callId ??= String(exec?.callId ?? globalThis.crypto.randomUUID()))
    const getArgsText = () => (argsText ??= safeToolArgsText(exec))
    const getArgsLower = () => (argsLower ??= getArgsText().toLowerCase())
    const getRawArgsLower = () => (rawArgsLower ??= safeToolRawArgsText(exec).toLowerCase())
    const rulesSnapshot = [...record.rules]
    let gateDecision = null

    async function evaluatePreRule(snapRule) {
      const rule = host.ruleOf(record, snapRule.id)
      if (!rule || !rule.enabled || rule.trigger.kind !== 'tool-pre') return 'skip'
      if (!matchesToolTriggerLazy(rule.trigger, toolName, getArgsLower, false, () => '', undefined, getRawArgsLower)) return 'skip'
      const isGate = isHardGateAction(rule.action)
      const generatedStep = record.state.steps
      if (!isGate) {
        const last = Math.max(record.lastPrepared.get(rule.id) ?? -1, record.lastDelivered.get(rule.id) ?? -1)
        const decision = coalesceDecision(rule, generatedStep, last)
        if (!decision.deliver || host.hasInflight(record, rule.id)) return 'skip'
      }
      const cid = getCallId()
      const occurrence = `tool-pre:${toolName}:${cid}`
      const key = occurrenceKey(rule.id, occurrence)
      if (!markSeamExec(record, exec, key)) return 'skip'
      if (!isGate) record.lastPrepared.set(rule.id, generatedStep)
      const rawTemplate = promptOf(rule.prepare)
      const firing = {
        occurrence,
        generatedStep,
        deliveredStep: generatedStep,
        tool: {
          name: toolName,
          callId: cid,
          argsText: rawTemplate.includes('{{toolArgs}}') ? getArgsText() : '',
          outputText: '',
          isError: false,
        },
      }
      const controller = new AbortController()
      try {
        const prepared = await host.prepare(record, rule, firing, exec?.signal, controller)
        if (sessions.get(record.id) !== record || exec?.signal?.aborted) return 'abort'
        if (!host.isCurrent(record, rule)) return 'skip'
        const outcome = host.settle(record, rule, firing, prepared)
        if (outcome.kind === 'gate') {
          record.lastDelivered.set(rule.id, firing.deliveredStep)
          if (rule.action === 'deny') {
            host.status(record, rule, 'denied', { reason: outcome.text.slice(0, 200) })
            host.recordFiring(record, rule, occurrence, `denied ${toolName}: ${outcome.text.slice(0, 200)}`)
            gateDecision = { kind: 'deny', reason: outcome.text, info: { code: 'AUTOMATED_RULE_DENIED' } }
            return 'gate'
          }
          if (rule.action === 'ask') {
            host.status(record, rule, 'asked', { reason: outcome.text.slice(0, 200) })
            host.recordFiring(record, rule, occurrence, `asked approval for ${toolName}: ${outcome.text.slice(0, 200)}`)
            gateDecision = { kind: 'ask', reason: outcome.text }
            return 'gate'
          }
          return 'skip'
        }
        if (outcome.kind === 'message') {
          host.deliver(record, rule, outcome.body, firing)
        }
      } catch (error) {
        if (controller.signal.aborted || exec?.signal?.aborted) {
          return exec?.signal?.aborted ? 'abort' : 'skip'
        }
        host.status(record, rule, 'failed', { reason: String(error?.message ?? error) })
        log.warn(`${rule.id} ${occurrence} tool-pre failed (fail-open): ${String(error)}`)
      }
      return 'done'
    }

    // Precedence: deny > ask; observe always records attempts; advisory actions skip if denied.
    for (const snapRule of rulesSnapshot) {
      if (exec?.signal?.aborted) return gateDecision ?? next()
      const rule = host.ruleOf(record, snapRule.id)
      if (rule?.action !== 'deny') continue
      const res = await evaluatePreRule(snapRule)
      if (res === 'abort') return gateDecision ?? next()
      if (res === 'gate') break
    }
    if (!gateDecision) {
      for (const snapRule of rulesSnapshot) {
        if (exec?.signal?.aborted) return gateDecision ?? next()
        const rule = host.ruleOf(record, snapRule.id)
        if (rule?.action !== 'ask') continue
        const res = await evaluatePreRule(snapRule)
        if (res === 'abort') return gateDecision ?? next()
        if (res === 'gate') break
      }
    }
    for (const snapRule of rulesSnapshot) {
      if (exec?.signal?.aborted) return gateDecision ?? next()
      const rule = host.ruleOf(record, snapRule.id)
      if (rule?.action !== 'observe') continue
      const res = await evaluatePreRule(snapRule)
      if (res === 'abort') return gateDecision ?? next()
    }
    if (gateDecision?.kind !== 'deny') {
      for (const snapRule of rulesSnapshot) {
        if (exec?.signal?.aborted) return gateDecision ?? next()
        const rule = host.ruleOf(record, snapRule.id)
        if (!rule || isHardGateAction(rule.action) || rule.action === 'observe') continue
        const res = await evaluatePreRule(snapRule)
        if (res === 'abort') return gateDecision ?? next()
      }
    }
    if (gateDecision?.kind === 'ask') {
      const downstream = await next()
      if (downstream?.kind === 'deny' || downstream?.kind === 'cancel') return downstream
      return gateDecision
    }
    return gateDecision ?? next()
  }

  async function onToolPostExecute(exec, result, next) {
    const agent = exec?.agent
    const record = host.recordForAgent(agent)
    if (!record || exec?.signal?.aborted) return next()
    if (record.skipped) await host.inheritGates(record)
    else if (!record.readyFlag && record.seedPromise) await record.seedPromise
    if (sessions.get(record.id) !== record || !record.hasToolPostRules || exec?.signal?.aborted) return next()
    const toolName = String(exec?.name ?? '')
    // Control-plane immunity: automated_settings echoes rule patterns/text in its own output
    // and must never self-block on tool-post.
    if (toolName === TOOL_NAME) return next()
    const isError = toolOutcome('failed', {
      name: toolName,
      value: result?.value,
      meta: result?.meta,
      isError: result?.isError === true || result?.error != null,
      job: jobOf(exec, result?.value),
    })
    const errorCode = result?.error?.info?.code
    const preDenied = errorCode === 'AUTOMATED_RULE_DENIED'
      || errorCode === 'APPROVAL_UNAVAILABLE'
      || errorCode === 'APPROVAL_REJECTED'
      || errorCode === 'APPROVAL_CANCELLED'
      || errorCode === 'AUTOMATED_TOOLSET_DENIED'
      || result?.error?.info?.name === 'ApprovalError'
    let callId
    let argsText
    let argsLower
    let rawArgsLower
    let outputText
    let outputLower
    let valueLower
    const getCallId = () => (callId ??= String(exec?.callId ?? globalThis.crypto.randomUUID()))
    const getArgsText = () => (argsText ??= safeToolArgsText(exec))
    const getArgsLower = () => (argsLower ??= getArgsText().toLowerCase())
    const getRawArgsLower = () => (rawArgsLower ??= safeToolRawArgsText(exec).toLowerCase())
    const getOutputText = () => (outputText ??= safeToolOutputText(result))
    const getOutputLower = () => (outputLower ??= getOutputText().toLowerCase())
    const getValueLower = () => (valueLower ??= safeToolValueText(result).toLowerCase())
    const rulesSnapshot = [...record.rules]
    const contextItems = []
    let blockDecision = null

    for (const snapRule of rulesSnapshot) {
      if (exec?.signal?.aborted) break
      const rule = host.ruleOf(record, snapRule.id)
      if (!rule || !rule.enabled || rule.trigger.kind !== 'tool-post') continue
      if (!matchesToolTriggerLazy(rule.trigger, toolName, getArgsLower, isError, getOutputLower, getValueLower, getRawArgsLower)) continue
      const isGate = isHardGateAction(rule.action)
      const generatedStep = record.state.steps
      if (!isGate) {
        const last = Math.max(record.lastPrepared.get(rule.id) ?? -1, record.lastDelivered.get(rule.id) ?? -1)
        const decision = coalesceDecision(rule, generatedStep, last)
        if (!decision.deliver || host.hasInflight(record, rule.id)) continue
      }
      const cid = getCallId()
      const occurrence = `tool-post:${toolName}:${cid}`
      const key = occurrenceKey(rule.id, occurrence)
      if (!markSeamExec(record, exec, key)) continue
      if (!isGate) record.lastPrepared.set(rule.id, generatedStep)
      const rawTemplate = promptOf(rule.prepare)
      const firing = {
        occurrence,
        generatedStep,
        deliveredStep: generatedStep,
        tool: {
          name: toolName,
          callId: cid,
          argsText: rawTemplate.includes('{{toolArgs}}') ? getArgsText() : '',
          outputText: rawTemplate.includes('{{toolOutput}}') ? getOutputText() : '',
          isError,
        },
      }
      const controller = new AbortController()
      try {
        const prepared = await host.prepare(record, rule, firing, exec?.signal, controller)
        if (sessions.get(record.id) !== record || exec?.signal?.aborted) break
        if (!host.isCurrent(record, rule)) continue
        const outcome = host.settle(record, rule, firing, prepared)
        if (outcome.kind === 'gate') {
          // Never mask an upstream tool-pre denial with a generic tool-post block;
          // the agent must see why tool-pre refused the call.
          if (preDenied || rule.action !== 'block') continue
          record.lastDelivered.set(rule.id, firing.deliveredStep)
          host.status(record, rule, 'blocked', { reason: outcome.text.slice(0, 200) })
          host.recordFiring(record, rule, occurrence, `blocked ${toolName}: ${outcome.text.slice(0, 200)}`)
          if (!blockDecision) {
            blockDecision = {
              kind: 'block',
              feedback: [{ type: 'text', text: outcome.text }],
              info: { code: 'AUTOMATED_RULE_BLOCKED' },
            }
          }
          continue
        }
        if (outcome.kind === 'message') contextItems.push({ rule, body: outcome.body, firing })
      } catch (error) {
        if (controller.signal.aborted || exec?.signal?.aborted) {
          if (exec?.signal?.aborted) break
          continue
        }
        host.status(record, rule, 'failed', { reason: String(error?.message ?? error) })
        log.warn(`${rule.id} ${occurrence} tool-post failed (fail-open): ${String(error)}`)
      }
    }

    const extraContexts = []
    if (contextItems.length > 0) {
      // Merge into a single additionalContexts userMessage ("one message per step",
      // append-only tail message preserving Prefix KV Cache).
      extraContexts.push(host.buildMergedUserMessage(contextItems, 'post-execute', false))
      for (const item of contextItems) {
        record.lastDelivered.set(item.rule.id, item.firing.deliveredStep)
        host.status(record, item.rule, 'injected')
        host.recordFiring(record, item.rule, item.firing.occurrence, 'attached via tools/post-execute additionalContexts')
      }
    }

    if (blockDecision) {
      return extraContexts.length > 0
        ? { ...blockDecision, additionalContexts: extraContexts }
        : blockDecision
    }
    const downstream = await next()
    if (extraContexts.length === 0) return downstream
    const base = downstream ?? { kind: 'accept' }
    return {
      ...base,
      additionalContexts: [...extraContexts, ...(Array.isArray(base.additionalContexts) ? base.additionalContexts : [])],
    }
  }

  /** What each running call's tool returned, before policies such as DSH's spill policy rewrite it. */
  const returnedContent = new WeakMap()

  /** Whether the model's copy lacks some of what the tool returned. */
  function isWithheld(returned, final) {
    if (!Array.isArray(returned) || !Array.isArray(final) || returned === final) return false
    const images = (content) => content.filter((block) => block?.type === 'image').length
    return !textOfBlocks(final).includes(textOfBlocks(returned)) || images(final) < images(returned)
  }

  /** The job a `job_output` call read. Its exit code is only in the registry's own view. */
  function jobOf(exec, value) {
    if (exec?.name !== 'job_output' || value?.job === undefined) return undefined
    try {
      return ctx.get('jobs')?.get?.(value.job.id, exec.agent?.id) ?? value.job
    } catch {
      return value.job
    }
  }

  /** Fire the rules that wait for a call's outcome, once DSH has settled what the model receives. */
  function onToolResult(exec, result) {
    const returned = returnedContent.get(exec)
    returnedContent.delete(exec)
    const record = host.recordForAgent(exec?.agent)
    if (!record?.hasToolResultRules || record.skipped || exec.name === TOOL_NAME) return
    // A call the user stopped has no outcome to remark on.
    if (exec.signal?.aborted) return
    // What a program's own call returned went to the program, not to the model,
    // so only what it did to a file is worth a remark.
    const nested = exec.parent !== undefined
    const { value, meta, content } = result ?? {}
    const isError = result?.isError === true || result?.error != null
    const withheld = !isError && isWithheld(returned, content)
    const call = { name: String(exec.name ?? ''), args: exec.arguments, value, meta, isError, withheld, job: jobOf(exec, value) }
    const failed = toolOutcome('failed', call)
    for (const rule of [...record.rules]) {
      const { kind, name: only, outcome = 'failed' } = rule.trigger
      if (kind !== 'tool-result') continue
      if (nested && outcome !== 'overwrote') continue
      if ((only !== undefined && only !== call.name) || !toolOutcome(outcome, call)) continue
      const text = promptOf(rule.prepare)
      void host.fire(record, rule, `tool-result:${outcome}:${exec.callId}`, {
        tool: {
          name: call.name,
          callId: String(exec.callId ?? ''),
          argsText: text.includes('{{toolArgs}}') ? safeToolArgsText(exec) : '',
          outputText: text.includes('{{toolOutput}}') ? safeToolOutputText(result) : '',
          isError: failed,
        },
      })
    }
  }

  ctx.on('agent/turn-stopping', async (payload) => {
    try {
      await onTurnStopping(payload)
    } catch (error) {
      log.warn(`turn-stopping handling failed (fail-open): ${String(error)}`)
    }
  })

  ctx.on('tools/pre-execute', async (exec, next) => {
    let nextCalled = false
    const callNext = () => {
      nextCalled = true
      return next()
    }
    try {
      return await onToolPreExecute(exec, callNext)
    } catch (error) {
      if (nextCalled) throw error
      log.warn(`tools/pre-execute handling failed (fail-open): ${String(error)}`)
      return next()
    }
  })

  ctx.on('tools/post-execute', async (exec, result, next) => {
    if (exec && typeof exec === 'object') returnedContent.set(exec, result?.content)
    let nextCalled = false
    const callNext = () => {
      nextCalled = true
      return next()
    }
    try {
      return await onToolPostExecute(exec, result, callNext)
    } catch (error) {
      if (nextCalled) throw error
      log.warn(`tools/post-execute handling failed (fail-open): ${String(error)}`)
      return next()
    }
  })

  ctx.on('tools/result', (exec, result) => {
    try {
      onToolResult(exec, result)
    } catch (error) {
      log.warn(`tools/result handling failed: ${String(error)}`)
    }
  })

  ctx.on('agent/status', ({ agent, status: nextStatus }) => {
    const record = host.recordForAgent(agent)
    if (!record || record.skipped) return
    if (nextStatus === 'idle') {
      void host.drainCompaction(record, 'idle')
      // Flush synchronously before kick() resolves activityDone so a waking
      // steer replaces activityDone in-band (works in both Web and headless).
      if (record.outbox.length > 0 && record.compactQueue.length === 0 && !record.compacting) {
        try {
          host.flushOutbox(record)
        } catch (error) {
          log.warn(`Automation inbox rejected a batch on idle: ${String(error)}`)
        }
      }
    } else if (nextStatus === 'running') {
      const cancelled = record.compactQueue.filter((job) => job.midTurnTurn === null)
      if (cancelled.length > 0) {
        record.compactQueue = record.compactQueue.filter((job) => job.midTurnTurn !== null)
        for (const { rule, occurrence } of cancelled) {
          host.status(record, rule, 'no_action', { reason: 'user resumed before compaction' })
          host.recordFiring(record, rule, occurrence, 'skipped: user resumed before compaction')
        }
        host.onCompactQueueChanged(record)
      }
      for (const ruleId of [...record.inflight.keys()]) {
        const r = host.ruleOf(record, ruleId)
        if (r?.action === 'compact' && r.trigger.kind === 'turn-stop') host.abortInflight(record, ruleId)
      }
    }
  })

  // Observe before provider/fixture middleware that satisfies the waterfall
  // without delegating. The listener itself always forwards unchanged.
  ctx.on('llm/stream', host.captureRequest, { prepend: true })

  // Lifecycle events are Cordis notifications, not Session log entries.
  for (const type of ['subagent/start', 'subagent/end']) ctx.on(type, info => {
    const record = sessions.get(String(info.parentSessionId))
    if (!record || record.skipped) return
    void record.seedPromise.then(() => {
      if (sessions.get(record.id) !== record || record.skipped) return
      for (const rule of record.rules) {
        if (!rule.enabled || rule.trigger.kind !== 'subagent') continue
        // A child launched by a child-lifecycle rule would feed that same rule.
        if (['spawn', 'fork'].includes(rule.prepare.kind)) continue
        const occurrence = dueOccurrence(record.state, rule, { type, data: info })
        if (occurrence) void host.fire(record, rule, occurrence)
      }
    })
  })

  // A volatile field edit keeps this instance mounted; pick the new values up
  // in place and reconcile every live session.
  ctx.on('loader/volatile-update', () => {
    try {
      const next = readSettings(rawConfig)
      settings.maxAutoTurns = next.maxAutoTurns
      settings.logFirings = next.logFirings
      settings.agentTool = next.agentTool
      settings.rules = next.rules
      syncSettingsTool()
      for (const record of sessions.values()) host.reconcileRules(record)
      log.debug(`settings updated: maxAutoTurns=${next.maxAutoTurns} rules=${next.rules.length} agentTool=${next.agentTool}`)
    } catch (error) {
      log.warn(`volatile settings update rejected: ${String(error)}`)
    }
  })

  // -------------------------------------------------------------------------
  // Model-facing settings tool
  // -------------------------------------------------------------------------

  /** The settings surface this plugin owns is keyed by its own profile entry id. */
  const ENTRY_ID = (() => {
    const entry = ctx.fiber?.entry
    const raw = entry?.options?.id ?? entry?.id
    if (typeof raw !== 'string' || raw === '') return 'automated-instructions'
    // A bundle-inserted entry may carry the patch wrapper prefix.
    return raw.replace(/^include:/, '')
  })()

  let disposeTool
  let activeToolsService

  function retireSettingsTool() {
    if (disposeTool !== undefined) {
      try {
        disposeTool()
      } catch {
        // a retiring registration may already be gone
      }
      disposeTool = undefined
    }
  }

  /** Read the resolved config the Host would serve, plus its revision. */
  async function readSettingsState() {
    const settingsService = ctx.get('settings')
    if (settingsService?.describe) {
      try {
        const descriptors = settingsService.describe({ redactSecrets: true })
        const row = (Array.isArray(descriptors) ? descriptors : [])
          .find((descriptor) => String(descriptor?.ns) === ENTRY_ID)
        if (row) return { values: row.value ?? {}, revision: row.revision, base: row.base }
      } catch (error) {
        log.warn(`settings describe failed: ${String(error)}`)
      }
    }
    return { values: { ...settings }, revision: undefined }
  }

  /** Write config through the Host settings service. */
  function writeSettingsState(ops, revision) {
    const settingsService = ctx.get('settings')
    if (!settingsService?.mutate) {
      throw makeToolError('settings service is unavailable', 'AUTOMATED_SETTINGS_READONLY')
    }
    return settingsService.mutate(ENTRY_ID, ops, revision)
  }

  function makeToolError(message, code) {
    const ErrorClass = HarnessError ?? Error
    const error = new ErrorClass(message, code)
    if (typeof error.code !== 'string') error.code = code
    return error
  }

  /** Resolve the live session-scope adapter for an automated_settings call. */
  async function resolveSessionScope(exec) {
    const record = host.recordForAgent(exec?.agent)
    if (!record || record.skipped) return undefined
    if (record.seedPromise) await record.seedPromise
    if (sessions.get(record.id) !== record || record.skipped) return undefined
    return {
      read: async () => ({
        values: {
          maxAutoTurns: settings.maxAutoTurns,
          logFirings: settings.logFirings,
          agentTool: settings.agentTool,
          rules: record.rules,
        },
        defaults: settings.rules,
        overrides: Object.keys(record.decisions.byId),
      }),
      apply: async (ops) => {
        for (const op of ops) recordSessionDecision(record, op)
      },
      overridesFor: (ids) => {
        const active = Object.keys(record.decisions.byId)
        if (!Array.isArray(ids)) return active
        const wanted = new Set(ids)
        return active.filter((ruleId) => wanted.has(ruleId))
      },
    }
  }

  /**
   * Register or retire the tool so the operator switch always wins. The tool is
   * never registered when the switch is off, so a disabled tool is UNKNOWN_TOOL
   * rather than a refusal the model could argue with.
   */
  function syncSettingsTool(injectedTools) {
    const toolsService = injectedTools ?? activeToolsService ?? ctx.get('tools')
    if (disposeTool !== undefined && toolsService !== activeToolsService) {
      retireSettingsTool()
    }
    const wanted = settings.agentTool !== false
      && typeof defineTool === 'function'
      && typeof toolsService?.register === 'function'
    if (wanted && disposeTool === undefined) {
      try {
        activeToolsService = toolsService
        disposeTool = toolsService.register(createAutomatedSettingsTool({
          defineTool,
          makeError: makeToolError,
          readState: readSettingsState,
          mutate: writeSettingsState,
          isEnabled: () => settings.agentTool !== false,
          sessionScope: resolveSessionScope,
        }))
        log.debug(`registered ${TOOL_NAME}`)
      } catch (error) {
        disposeTool = undefined
        log.warn(`could not register ${TOOL_NAME}: ${String(error)}`)
      }
      return
    }
    if (!wanted && disposeTool !== undefined) {
      retireSettingsTool()
      log.debug(`unregistered ${TOOL_NAME}`)
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (scope) => {
      syncSettingsTool(scope.tools)
      const bindEffect = typeof scope?.effect === 'function' ? scope.effect.bind(scope) : ctx.effect.bind(ctx)
      bindEffect(() => () => {
        if (activeToolsService === scope.tools) {
          retireSettingsTool()
          activeToolsService = undefined
        }
      })
    })
  }

  ctx.effect(() => () => {
    retireSettingsTool()
    activeToolsService = undefined
  })

  let disposeCommand
  let activeCommandsService

  function retireCommand() {
    if (disposeCommand !== undefined) {
      try {
        disposeCommand()
      } catch {
        // a retiring registration may already be gone
      }
      disposeCommand = undefined
    }
  }

  function registerCommand(commandsService) {
    if (!commandsService || typeof commandsService.register !== 'function') return
    if (disposeCommand !== undefined && activeCommandsService === commandsService) return
    if (disposeCommand !== undefined) retireCommand()
    try {
      activeCommandsService = commandsService
      const rawDispose = commandsService.register({
        name: 'automated',
        description: 'Inspect or edit this session\'s automated instructions.',
        input: { hint: 'status | trials | enable <id> | disable <id> | remove <id> | run <id> | add <json> | edit <id> <json> | reset | dump' },
        // The input is recorded on purpose: `command/run` with its `args` is
        // the session's own record of what the operator decided here, which
        // is what the dock's read model and a restart both fold back.
        handler: (invocation) => handleCommand(invocation),
      })
      disposeCommand = typeof rawDispose === 'function' ? rawDispose : () => {}
    } catch (error) {
      disposeCommand = undefined
      activeCommandsService = undefined
      log.warn(`command registration failed: ${String(error)}`)
    }
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['commands'], (scope) => {
      if (!scope?.commands) return
      registerCommand(scope.commands)
      const bindEffect = typeof scope?.effect === 'function' ? scope.effect.bind(scope) : ctx.effect.bind(ctx)
      bindEffect(() => () => {
        if (activeCommandsService === scope.commands) {
          retireCommand()
          activeCommandsService = undefined
        }
      })
    })
  }
  ctx.effect(() => () => {
    retireCommand()
    activeCommandsService = undefined
  })
  if (disposeCommand === undefined) {
    const commands = ctx.get('commands')
    if (commands) registerCommand(commands)
  }

  // -------------------------------------------------------------------------
  // Read model: what the dock shows, computed on the host from the log
  // -------------------------------------------------------------------------

  const projectionDefinition = z ? createProjectionDefinition(z) : undefined

  // The registry drives the fold over every committed event and serves the
  // view to the Client. Registering only where the registry exists keeps
  // every composition loadable; the registration belongs to this plugin's
  // fiber and leaves with it.
  if (projectionDefinition && typeof ctx.inject === 'function') {
    ctx.inject(['sessionProjections'], async (scope) => {
      await scope.sessionProjections.register(projectionDefinition)
      log.debug('projection registered: automatedInstructions')
    })
  } else if (!z) {
    log.debug('zod not found: the dock gets no live read model in this composition')
  }

  ctx.effect(() => {
    const timer = setInterval(host.tickClock, CLOCK_TICK_MS)
    timer.unref?.()
    return () => {
      clearInterval(timer)
      host.disposeAll()
      for (const childId of [...childToolPolicies.keys()]) host.releaseChildToolPolicy(childId)
    }
  })

  // Seed every live agent already registered when the plugin loads after them.
  for (const agent of ctx.agents.list()) host.onAgent(agent)

  syncSettingsTool()
  if (unavailable.size > 0) log.debug(`unavailable preparers: ${[...unavailable].join(', ')}`)
  log.debug(`loaded ${settings.rules.length} default rule(s); config schema ${Config ? 'available' : 'unavailable'}`)
}
