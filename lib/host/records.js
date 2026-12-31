/**
 * Session records: one per session the host has seen, seeded from its log and
 * kept current from the live event stream. This module owns what a record
 * knows — its rules (defaults plus the session's decisions), standing
 * context, clock deadlines, compaction budget, and the main request a prefix
 * review reuses — and dispatches committed boundaries to the firing path.
 *
 * @module dsh-automated-instructions/lib/host/records
 */
import {
  SOURCE_KIND, applyCompactionSample, applyEvent, compactionThresholdTokens, createDecisions, createSessionState,
  createState, deliveryItems, denyInsteadOfAsk, dueOccurrence, effectiveRules, foldEvents, foldSessionState, isHardGateAction,
  promptOf, providerMatches,
} from '../core.js'
import { isAgentLoopRequest } from './dsh.js'
import { isOurs } from './text.js'

const MAX_SEAM_CONSUMED = 1024

/** Occurrences are per rule: two rules due on the same step are two firings, not one. */
export function occurrenceKey(ruleId, occurrence) {
  return `${ruleId}\u0000${occurrence}`
}

function newRecord(session) {
  return {
    id: String(session.id),
    agentId: undefined,
    session,
    // Full event history, seeded through Session.readEvents() and kept up to
    // date from the live stream.
    history: [],
    readyFlag: false,
    queue: [],
    seedPromise: null,
    rules: [],
    hasToolPreRules: false,
    hasToolPostRules: false,
    hasToolResultRules: false,
    hasTurnStoppingRules: false,
    state: createState(),
    consumed: new Set(),
    seamConsumed: new Set(),
    lastDelivered: new Map(),
    lastPrepared: new Map(),
    outbox: [],
    outboxScheduled: false,
    // What this session decided (dock commands and session-scoped tool
    // calls, folded from its log). Decisions win over a defaults edit;
    // everything else follows the defaults immediately.
    decisions: createDecisions(),
    pending: new Map(),
    standing: new Map(),
    status: new Map(),
    observations: [],
    turnStoppingCounts: new Map(),
    inflight: new Map(),
    compactQueue: [],
    compactController: null,
    compacting: false,
    wakeCount: 0,
    clockNext: new Map(),
    idleTimers: new Map(),
    idleSeq: 0,
    skipped: false,
  }
}

/**
 * @param {object} host - shared runtime; receives this module's functions.
 */
export function installRecords(host) {
  const { ctx, log, sessions, agents, lastRequest, preCompactionSnapshot, modelInfoCache, modelInfoInflight, childToolPolicies } = host

  // -------------------------------------------------------------------------
  // Model and compaction budget
  // -------------------------------------------------------------------------

  function modelKey(provider, model) {
    return `${provider}\u0000${model}`
  }

  function warmModelInfo(provider, model) {
    if (!provider || !model) return
    const key = modelKey(provider, model)
    if (modelInfoCache.has(key) || modelInfoInflight.has(key)) return
    const llm = ctx.get('llm')
    if (typeof llm?.resolveModelInfo !== 'function') return
    modelInfoInflight.add(key)
    void Promise.resolve(llm.resolveModelInfo(provider, model)).then((info) => {
      if (info) {
        modelInfoCache.set(key, {
          contextWindow: info.context?.contextWindow ?? 0,
          defaultMaxTokens: info.defaultMaxTokens ?? 0,
        })
      }
    }).catch(() => {}).finally(() => {
      modelInfoInflight.delete(key)
    })
  }

  function compactionFor(agent) {
    const presets = ctx.get('agentPresets')
    return (agent ? presets?.serviceFor?.(agent, 'compaction') : undefined) ?? ctx.get('compaction')
  }

  function refreshCompactionBudget(record) {
    const header = record.session.requestHeader?.()
    const agent = liveAgent(record)
    const target = header?.config ?? agent?.model?.current?.() ?? lastRequest.get(record.id) ?? {}
    warmModelInfo(target.provider, target.model)
    const cached = target.provider && target.model ? modelInfoCache.get(modelKey(target.provider, target.model)) : undefined
    const contextWindow = record.session.requestContext?.()?.contextWindow
      ?? cached?.contextWindow
      ?? record.state.contextWindow
    const reserved = header?.config?.maxTokens ?? cached?.defaultMaxTokens ?? 0
    const compactionConfig = compactionFor(agent)?.config
    const threshold = compactionThresholdTokens(contextWindow, compactionConfig, target, reserved)
    const meter = ctx.get('tokenMeter')
    let measured
    if (typeof meter?.measure === 'function') {
      try {
        measured = meter.measure(record.session, header)?.totalTokens
      } catch {
        measured = undefined
      }
    }
    const tokens = Number.isFinite(measured) ? measured : record.state.promptTokens
    if (threshold > 0) {
      applyCompactionSample(record.state, tokens, threshold, contextWindow, compactionConfig?.auto !== false)
    } else if (Number.isFinite(contextWindow) && contextWindow > 0) {
      record.state.contextWindow = contextWindow
    }
  }

  // -------------------------------------------------------------------------
  // Record bookkeeping
  // -------------------------------------------------------------------------

  function liveAgent(record) {
    return ctx.agents?.get?.(record.session.id)
      ?? (record.agentId !== undefined ? agents.get(record.agentId) : undefined)
      ?? agents.get(record.id)
  }

  function recordForAgent(agent) {
    const sid = agent?.session?.id
    if (sid !== undefined && sid !== null) return sessions.get(String(sid))
    const aid = agent?.id
    if (aid !== undefined && aid !== null) return sessions.get(String(aid))
    return undefined
  }

  function ruleOf(record, id) {
    return record.rules.find((rule) => rule.id === id)
  }

  function status(record, rule, next, extra) {
    record.status.set(rule.id, {
      state: next,
      step: record.state.steps,
      at: Date.now(),
      ...extra,
    })
  }

  function sameRuleBehavior(a, b) {
    if (a === b) return true
    if (!a || !b) return false
    return a.action === b.action
      && JSON.stringify(a.prepare) === JSON.stringify(b.prepare)
      && a.wrapper === b.wrapper
      && a.trial === b.trial
  }

  /**
   * Whether a firing prepared for `rule` may still act: the record is live and
   * the rule is still on, with the behavior it was prepared for.
   */
  function isCurrent(record, rule) {
    if (sessions.get(record.id) !== record) return false
    const current = ruleOf(record, rule.id)
    return current?.enabled === true && sameRuleBehavior(current, rule)
  }

  function syncRuleFlags(record) {
    let pre = false
    let post = false
    let result = false
    let stopping = false
    for (const rule of record.rules) {
      if (!rule.enabled) continue
      const kind = rule.trigger?.kind
      if (kind === 'tool-pre') pre = true
      else if (kind === 'tool-post') post = true
      else if (kind === 'tool-result') result = true
      else if (kind === 'turn-stopping') stopping = true
    }
    record.hasToolPreRules = pre
    record.hasToolPostRules = post
    record.hasToolResultRules = result
    record.hasTurnStoppingRules = stopping
  }

  /**
   * A subagent runs none of the reminders, but a refused call stays refused
   * whoever issues it: before each of its tool calls it borrows the hard gates
   * of the session that delegated to it, or the defaults once that is gone.
   * DSH pins a subagent's approvals to `never`, so an `ask` rule denies.
   *
   * A gate that gets its verdict from a subagent does not hold inside a reviewer
   * this plugin started, or below it: every review would wait for another one.
   */
  async function inheritGates(record) {
    const parent = sessions.get(String(record.session.header?.parentSession))
    if (parent?.skipped) await inheritGates(parent)
    else await parent?.seedPromise
    const isReviewer = childToolPolicies.has(record.id)
    record.rules = (parent?.rules ?? host.settings.rules)
      .filter((rule) => isHardGateAction(rule.action) && !(isReviewer && ['spawn', 'fork'].includes(rule.prepare.kind)))
      .map((rule) => denyInsteadOfAsk(rule, 'in a subagent'))
    syncRuleFlags(record)
  }

  /** The session a record's rules belong to: its own, or for a subagent the one that delegated to it. */
  function ownerOf(record) {
    let owner = record
    while (owner?.skipped) owner = sessions.get(String(owner.session.header?.parentSession))
    return owner ?? record
  }

  function rememberSeamConsumed(record, key) {
    if (record.seamConsumed.has(key)) return false
    if (record.seamConsumed.size >= MAX_SEAM_CONSUMED) {
      const oldest = record.seamConsumed.values().next().value
      if (oldest !== undefined) record.seamConsumed.delete(oldest)
    }
    record.seamConsumed.add(key)
    return true
  }

  function addInflight(record, ruleId, controller) {
    let set = record.inflight.get(ruleId)
    if (!set) {
      set = new Set()
      record.inflight.set(ruleId, set)
    }
    set.add(controller)
  }

  function removeInflight(record, ruleId, controller) {
    const set = record.inflight.get(ruleId)
    if (!set) return
    set.delete(controller)
    if (set.size === 0) record.inflight.delete(ruleId)
  }

  function hasInflight(record, ruleId) {
    const set = record.inflight.get(ruleId)
    return set !== undefined && set.size > 0
  }

  function abortInflight(record, ruleId) {
    const set = record.inflight.get(ruleId)
    if (!set) return
    record.inflight.delete(ruleId)
    for (const controller of set) controller.abort()
  }

  function abortAllInflight(record, { includeGates = true, keepChecks = false, prefixOnly = false } = {}) {
    for (const [ruleId, set] of [...record.inflight.entries()]) {
      const rule = ruleOf(record, ruleId)
      if (!includeGates && isHardGateAction(rule?.action)) continue
      if (prefixOnly && rule?.prepare?.kind !== 'prefix') continue
      if (keepChecks && (rule?.trigger?.kind === 'turn-stopping' || rule?.prepare?.kind === 'command')) continue
      record.inflight.delete(ruleId)
      for (const controller of set) controller.abort()
    }
  }

  /**
   * A delivered message consumes each occurrence it stands for, including
   * the rules merged into it, so the same occurrence never fires twice.
   */
  function consumeSource(record, source) {
    for (const item of deliveryItems(source)) {
      if (item.ruleId && item.occurrence) record.consumed.add(occurrenceKey(item.ruleId, item.occurrence))
    }
  }

  // -------------------------------------------------------------------------
  // Seeding
  // -------------------------------------------------------------------------

  /**
   * Seed from the stored log. Live events that arrive meanwhile queue up and
   * replay once the history is in place. The fold the dock's projection runs
   * rebuilds the session's decisions, delivery facts, and wake budget, so a
   * restart or a fork continues exactly where the log says it was.
   */
  async function seed(record) {
    const session = record.session
    const header = session.header ?? {}
    const isChild = header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0
    record.skipped = isChild
    if (isChild) {
      record.readyFlag = true
      return record
    }
    let events
    try {
      events = await session.readEvents()
    } catch (error) {
      log.warn(`could not read the history of ${record.id}: ${String(error)}`)
      events = []
    }
    if (sessions.get(record.id) !== record) return record
    // A first live event may already be in readEvents(). Fold that boundary
    // once, through handleEvent, rather than appending the same message twice.
    const firstLive = record.queue[0]?.seq
    record.history = [...events].filter(event => firstLive == null || event.seq < firstLive)
    record.state = foldEvents(record.history, header.cwd)
    if (record.history.length > 0) refreshCompactionBudget(record)
    // Pending inbox input survives a restart while its occurrence is not in the
    // log yet. It feeds the same fold, so it is counted as consumed and as a
    // spent wake, and a restart cannot steer the same rule twice.
    const agent = liveAgent(record)
    const inbox = (agent ? [...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])] : []).filter(isOurs)
    let fold = record.history.reduce(foldSessionState, createSessionState())
    for (const message of inbox) {
      fold = foldSessionState(fold, { type: 'user/message', data: { source: message.source } })
    }
    record.decisions = fold.decisions
    record.wakeCount = fold.wakes
    for (const [ruleId, step] of Object.entries(fold.delivered)) record.lastDelivered.set(ruleId, step)
    record.rules = effectiveRules(host.settings.rules, record.decisions)
    syncRuleFlags(record)
    const sources = record.history
      .filter((event) => event.type === 'user/message')
      .map((event) => ({ source: event.data?.source, at: event.time }))
    for (const message of inbox) sources.push({ source: message.source, at: undefined })
    for (const { source, at } of sources) {
      if (!source || source.kind !== SOURCE_KIND) continue
      consumeSource(record, source)
      if (source.ruleId && !record.status.has(source.ruleId)) {
        record.status.set(source.ruleId, {
          state: 'delivered',
          step: record.lastDelivered.get(source.ruleId) ?? 0,
          at,
        })
      }
    }
    armClock(record)
    record.readyFlag = true
    const queued = record.queue.splice(0)
    for (const event of queued) handleEvent(record, event)
    return record
  }

  function recordFor(session) {
    const id = String(session.id)
    let record = sessions.get(id)
    if (record) return record
    record = newRecord(session)
    sessions.set(id, record)
    record.seedPromise = seed(record).catch((error) => {
      log.warn(`seeding ${id} failed: ${String(error)}`)
      if (sessions.get(id) !== record) return record
      try {
        record.rules = effectiveRules(host.settings.rules, record.decisions)
        syncRuleFlags(record)
        armClock(record)
      } catch (fallbackError) {
        log.warn(`fallback rule init for ${id} failed: ${String(fallbackError)}`)
      }
      record.readyFlag = true
      const queued = record.queue.splice(0)
      for (const event of queued) handleEvent(record, event)
      return record
    })
    return record
  }

  function onAgent(agent) {
    const agentId = String(agent.id)
    agents.set(agentId, agent)
    const selection = agent?.model?.current?.()
    if (selection) warmModelInfo(selection.provider, selection.model)
    const record = recordFor(agent.session)
    record.agentId = agentId
    void record.seedPromise.then(() => {
      if (sessions.get(record.id) !== record || record.skipped) return
      for (const rule of record.rules) {
        if (!rule.enabled) continue
        if (rule.action === 'stand') ensureStanding(record, rule)
        if (rule.trigger.kind === 'clock') armClock(record)
      }
      standAlways(record)
    })
  }

  /** Forget a disposed agent's session and release what it held. */
  function disposeRecord(agentOrId) {
    const isAgent = agentOrId !== null && typeof agentOrId === 'object'
    const agentId = isAgent
      ? (agentOrId.id !== undefined && agentOrId.id !== null ? String(agentOrId.id) : undefined)
      : (agentOrId !== undefined && agentOrId !== null ? String(agentOrId) : undefined)
    const sessionId = isAgent && agentOrId.session?.id !== undefined && agentOrId.session?.id !== null
      ? String(agentOrId.session.id)
      : undefined
    if (agentId !== undefined) agents.delete(agentId)
    const key = sessionId ?? agentId
    const record = key !== undefined ? sessions.get(key) : undefined
    if (!record) {
      if (key !== undefined && !sessions.has(key)) {
        lastRequest.delete(key)
        preCompactionSnapshot.delete(key)
      }
      return
    }
    if (isAgent && agentId !== undefined && record.agentId !== undefined && record.agentId !== agentId) {
      return
    }
    lastRequest.delete(record.id)
    preCompactionSnapshot.delete(record.id)
    if (sessionId === undefined && agentId !== undefined && agentId !== record.id && !sessions.has(agentId)) {
      lastRequest.delete(agentId)
      preCompactionSnapshot.delete(agentId)
    }
    abortAllInflight(record)
    record.outbox.length = 0
    record.compactQueue.length = 0
    record.compactController?.abort()
    for (const standing of record.standing.values()) {
      standing.holder.text = ''
      try {
        standing.dispose()
      } catch (error) {
        log.debug(`standing context disposal failed: ${String(error)}`)
      }
    }
    sessions.delete(record.id)
  }

  /** Plugin teardown: release every record. */
  function disposeAll() {
    for (const record of sessions.values()) {
      abortAllInflight(record)
      record.compactController?.abort()
      for (const standing of record.standing.values()) {
        try {
          standing.dispose()
        } catch {
          // teardown must not throw
        }
      }
    }
    sessions.clear()
    lastRequest.clear()
    preCompactionSnapshot.clear()
    modelInfoCache.clear()
    agents.clear()
  }

  // -------------------------------------------------------------------------
  // Standing context
  // -------------------------------------------------------------------------

  function ensureStanding(record, rule) {
    const existing = record.standing.get(rule.id)
    if (existing) return existing
    const agent = liveAgent(record)
    const systemPrompt = ctx.get('systemPrompt')
    if (!agent || !systemPrompt) {
      record.status.set(rule.id, { state: 'unavailable', reason: 'systemPrompt service is absent' })
      return undefined
    }
    const holder = { text: '' }
    try {
      const dispose = agent.ctx.systemPrompt.context({
        name: `automated-instructions:${rule.id}`,
        order: 900,
        required: true,
        interpolate: false,
        text: () => holder.text,
      })
      const entry = { holder, dispose }
      record.standing.set(rule.id, entry)
      return entry
    } catch (error) {
      record.status.set(rule.id, {
        state: 'failed',
        reason: `standing context registration failed: ${String(error)}`,
      })
      return undefined
    }
  }

  /** An `always` rule waits for no event: its text is in context from the first request on. */
  function standAlways(record) {
    for (const rule of record.rules) {
      if (!rule.enabled || rule.trigger.kind !== 'always') continue
      // On trial it never stands, so one note a session says all there is to say.
      if (rule.trial && record.status.has(rule.id)) continue
      const firing = { occurrence: 'always', generatedStep: record.state.steps, deliveredStep: record.state.steps }
      const stand = (prepared) => { if (isCurrent(record, rule)) host.settle(record, rule, firing, prepared) }
      try {
        const prepared = host.prepare(record, rule, firing)
        if (typeof prepared?.then === 'function') void prepared.then(stand, (error) => log.warn(`${rule.id} always failed: ${String(error)}`))
        else stand(prepared)
      } catch (error) {
        status(record, rule, 'failed', { reason: String(error?.message ?? error) })
      }
    }
  }

  // -------------------------------------------------------------------------
  // Rule changes: a defaults edit and a session decision take the same path
  // -------------------------------------------------------------------------

  function dropRule(record, rule) {
    record.clockNext.delete(rule.id)
    record.idleTimers.delete(rule.id)
    record.outbox = record.outbox.filter(item => item.rule.id !== rule.id)
    const prevCompactLen = record.compactQueue.length
    record.compactQueue = record.compactQueue.filter(job => job.rule.id !== rule.id)
    if (record.compactQueue.length !== prevCompactLen) host.onCompactQueueChanged(record)
    abortInflight(record, rule.id)
    record.lastPrepared.delete(rule.id)
    record.pending.delete(rule.id)
    record.lastDelivered.delete(rule.id)
    // Keep turnStoppingCounts for the active turn so mid-turn drop+re-add
    // cannot reset a rule's in-turn continuation budget; stale turns prune on turn/start.
    const standing = record.standing.get(rule.id)
    if (standing) {
      standing.holder.text = ''
      standing.dispose()
      record.standing.delete(rule.id)
    }
    record.status.delete(rule.id)
  }

  function applyRuleChange(record, before, after) {
    const triggerChanged = JSON.stringify(before.trigger) !== JSON.stringify(after.trigger)
    const actionChanged = before.action !== after.action
    const bodyChanged = JSON.stringify(before.prepare) !== JSON.stringify(after.prepare)
      || before.wrapper !== after.wrapper
      || before.coalesce?.everySteps !== after.coalesce?.everySteps
      || before.trial !== after.trial
    if (triggerChanged) {
      record.pending.delete(after.id)
      record.lastDelivered.delete(after.id)
      // Keep turnStoppingCounts monotonic for the active turn across mid-turn
      // rule edits; stale turns prune automatically on turn/start.
    }
    if (bodyChanged || actionChanged) record.pending.delete(after.id)
    if (bodyChanged || actionChanged || triggerChanged || !after.enabled) {
      record.clockNext.delete(after.id)
      record.idleTimers.delete(after.id)
      const droppedOutbox = record.outbox.filter(item => item.rule.id === after.id)
      if (droppedOutbox.length > 0) {
        record.outbox = record.outbox.filter(item => item.rule.id !== after.id)
        if (!triggerChanged) host.restoreLastDelivered(record, droppedOutbox)
      }
      const prevCompactLen = record.compactQueue.length
      record.compactQueue = record.compactQueue.filter(job => job.rule.id !== after.id)
      if (record.compactQueue.length !== prevCompactLen) host.onCompactQueueChanged(record)
      const standing = record.standing.get(after.id)
      if (standing) standing.holder.text = ''
      abortInflight(record, after.id)
      record.lastPrepared.delete(after.id)
    }
    if (after.enabled === false) {
      record.pending.delete(after.id)
      const standing = record.standing.get(after.id)
      if (standing) standing.holder.text = ''
    }
    if (before.action === 'stand' && after.action !== 'stand') {
      const standing = record.standing.get(after.id)
      if (standing) {
        standing.holder.text = ''
        standing.dispose()
        record.standing.delete(after.id)
      }
    }
    if (after.enabled !== false && after.action === 'stand') ensureStanding(record, after)
    if (triggerChanged || bodyChanged || actionChanged) record.status.delete(after.id)
  }

  /**
   * Run the rules the session's decisions produce from the current defaults,
   * and move the runtime (pending firings, standing context, status) from the
   * previous list to the new one.
   */
  function reconcileRules(record) {
    if (record.skipped || !record.readyFlag) return
    const previous = new Map(record.rules.map((rule) => [rule.id, rule]))
    const next = effectiveRules(host.settings.rules, record.decisions)
    const kept = new Set(next.map((rule) => rule.id))
    for (const [id, before] of previous) {
      if (!kept.has(id)) dropRule(record, before)
    }
    for (const after of next) {
      const before = previous.get(after.id)
      if (before) {
        applyRuleChange(record, before, after)
        continue
      }
      if (after.enabled !== false && after.action === 'stand') ensureStanding(record, after)
    }
    record.rules = next
    syncRuleFlags(record)
    armClock(record)
    armIdleTimers(record)
    standAlways(record)
  }

  // -------------------------------------------------------------------------
  // Clock & idle warm-up rules
  // -------------------------------------------------------------------------

  function clearIdleTimers(record, ruleId) {
    if (ruleId !== undefined) record.idleTimers.delete(ruleId)
    else record.idleTimers.clear()
  }

  function haltIdleTimer(record, ruleId) {
    const entry = record.idleTimers.get(ruleId)
    if (entry) entry.halted = true
  }

  function armIdleTimers(record, now = Date.now()) {
    if (record.skipped || !record.readyFlag) return
    if (record.state.currentTurn !== null) return
    const reason = record.state.turnReason?.kind
    if (reason !== 'completed' && reason !== 'max-tokens') return
    const base = lastRequest.get(record.id)
    if (!base || !base.prefixValid) return
    for (const rule of record.rules) {
      if (!rule.enabled || rule.trigger.kind !== 'idle' || record.idleTimers.has(rule.id)) continue
      const afterMinutes = rule.trigger.afterMinutes ?? 4
      record.idleTimers.set(rule.id, {
        dueAt: now + afterMinutes * 60_000,
        pings: 0,
        gen: (record.idleSeq += 1),
        turn: record.state.lastTurnNumber ?? record.state.turns,
        halted: false,
      })
    }
  }

  function armClock(record) {
    if (record.skipped) return
    for (const rule of record.rules) {
      if (!rule.enabled || rule.trigger.kind !== 'clock' || record.clockNext.has(rule.id)) continue
      const every = rule.trigger.everyMinutes ?? (rule.trigger.at == null ? 30 : undefined)
      if (Number.isFinite(every) && every > 0) {
        record.clockNext.set(rule.id, Date.now() + every * 60_000)
      } else if (typeof rule.trigger.at === 'string' && /^\d{1,2}:\d{2}$/.test(rule.trigger.at)) {
        record.clockNext.set(rule.id, nextDaily(rule.trigger.at))
      }
    }
  }

  function nextDaily(at) {
    const [hour, minute] = at.split(':').map(Number)
    const now = new Date()
    const next = new Date(now)
    next.setHours(hour, minute, 0, 0)
    if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1)
    return next.getTime()
  }

  function tickClock() {
    const now = Date.now()
    for (const record of sessions.values()) {
      if (!record.readyFlag || record.skipped) continue
      for (const [ruleId, dueAt] of record.clockNext) {
        if (now < dueAt) continue
        const rule = ruleOf(record, ruleId)
        if (!rule || !rule.enabled || rule.trigger.kind !== 'clock') {
          record.clockNext.delete(ruleId)
          continue
        }
        const every = rule.trigger.everyMinutes ?? (rule.trigger.at == null ? 30 : undefined)
        if (Number.isFinite(every) && every > 0) record.clockNext.set(ruleId, now + every * 60_000)
        else if (typeof rule.trigger.at === 'string') record.clockNext.set(ruleId, nextDaily(rule.trigger.at))
        const agent = liveAgent(record)
        const pendingClock = agent?.status === 'idle' && [...(agent.inbox?.nextTurn ?? []), ...(agent.inbox?.nextStep ?? [])]
          .some((m) => isOurs(m) && (m.source?.ruleId === ruleId || m.source?.merged?.includes?.(ruleId)))
        if (pendingClock) continue
        const occurrence = `wall:${new Date(now).toISOString()}`
        void host.fire(record, rule, occurrence, { event: { type: 'clock', time: now, data: {} } })
      }
      for (const [ruleId, entry] of record.idleTimers) {
        if (entry.halted || now < entry.dueAt) continue
        const rule = ruleOf(record, ruleId)
        if (!rule || !rule.enabled || rule.trigger.kind !== 'idle') {
          record.idleTimers.delete(ruleId)
          continue
        }
        if (record.state.currentTurn !== null || record.compacting || record.compactQueue.length > 0) {
          record.idleTimers.delete(ruleId)
          continue
        }
        const agent = liveAgent(record)
        if (!agent || agent.status !== 'idle') continue
        const hasInbox = (agent.inbox?.nextTurn ?? []).some((m) => !isOurs(m))
          || (agent.inbox?.nextStep ?? []).some((m) => !isOurs(m))
        if (hasInbox) {
          record.idleTimers.delete(ruleId)
          continue
        }
        const maxPings = rule.trigger.maxPings ?? 3
        if (entry.pings >= maxPings) {
          entry.halted = true
          continue
        }
        const base = lastRequest.get(record.id)
        if (!base || !base.prefixValid) {
          record.idleTimers.delete(ruleId)
          continue
        }
        if (!providerMatches(rule.trigger.providers, base.provider)) {
          entry.halted = true
          status(record, rule, 'no_action', { reason: `provider ${base.provider ?? 'unknown'} not in filter` })
          continue
        }
        const minTokens = rule.trigger.minTokens ?? 50_000
        if (record.state.promptTokens < minTokens) {
          entry.halted = true
          status(record, rule, 'no_action', { reason: `context below ${minTokens} tokens` })
          continue
        }
        if (host.hasInflight(record, ruleId)) continue
        const afterMinutes = rule.trigger.afterMinutes ?? 4
        entry.pings += 1
        entry.dueAt = now + afterMinutes * 60_000
        if (entry.pings >= maxPings) entry.halted = true
        const occurrence = `idle:${entry.turn}:${entry.gen}:${entry.pings}`
        void host.fire(record, rule, occurrence, {
          event: { type: 'idle', time: now, data: { ping: entry.pings, maxPings } },
          idle: { ping: entry.pings, maxPings, afterMinutes },
        })
      }
    }
  }

  // -------------------------------------------------------------------------
  // Event handling
  // -------------------------------------------------------------------------

  function onSessionEvent(session, event) {
    const record = recordFor(session)
    if (record.skipped) return
    if (!record.readyFlag) {
      record.queue.push(event)
      return
    }
    handleEvent(record, event)
  }

  function handleEvent(record, event) {
    if (event.seq <= record.state.seq) return
    record.history.push(event)
    applyEvent(record.state, event)
    if (event.type === 'model/selection' || event.type === 'request/context') {
      warmModelInfo(event.data?.provider, event.data?.model)
    }
    if (event.type === 'step/end' || event.type === 'turn/end') refreshCompactionBudget(record)
    if (event.type === 'step/start' || event.type === 'turn/start' || event.type === 'turn/end') {
      record.injectedSinceStepStart = false
    }
    if (event.type === 'turn/start') {
      clearIdleTimers(record)
      for (const [id, entry] of record.turnStoppingCounts) {
        if (entry.turn !== record.state.currentTurn) record.turnStoppingCounts.delete(id)
      }
      if (record.compactQueue.length > 0) {
        const cancelled = record.compactQueue.splice(0)
        for (const { rule, occurrence } of cancelled) {
          status(record, rule, 'no_action', { reason: 'new turn started before compaction' })
          host.recordFiring(record, rule, occurrence, 'skipped: new turn started before compaction')
        }
        host.scheduleOutboxFlush(record)
      }
      for (const id of [...record.pending.keys()]) {
        const kind = ruleOf(record, id)?.trigger?.kind
        if (kind === 'turn-stop' || kind === 'silent-tools' || kind === 'single-tools') record.pending.delete(id)
      }
      if (record.outbox.length > 0) host.scheduleOutboxFlush(record)
    }
    // A waiting remark about a habit is void once the habit stops.
    if (event.type === 'step/end') {
      const streaks = { 'silent-tools': record.state.silentToolSteps, 'single-tools': record.state.singleToolSteps }
      for (const id of [...record.pending.keys()]) {
        if (streaks[ruleOf(record, id)?.trigger?.kind] === 0) record.pending.delete(id)
      }
    }
    if (event.type === 'user/message' && isOurs(event.data)) {
      const source = event.data.source
      consumeSource(record, source)
      if (source.ruleId) {
        const delivered = Number.isFinite(source.deliveredStep) ? source.deliveredStep : 0
        const previous = record.lastDelivered.get(source.ruleId) ?? -1
        if (delivered > previous) record.lastDelivered.set(source.ruleId, delivered)
      }
    }
    if (event.type === 'compaction/start') {
      const prev = lastRequest.get(record.id)
      if (prev) {
        preCompactionSnapshot.set(record.id, {
          ...prev,
          compactionId: event.data?.compactionId,
          promptTokens: Math.max(record.state.promptTokens || 0, record.state.compactionTokens || 0),
          contextWindow: record.state.contextWindow || 0,
          confirmed: false,
        })
      } else {
        preCompactionSnapshot.delete(record.id)
      }
      const droppedPre = record.outbox.filter(item => item.rule.trigger.kind === 'pre-compaction')
      if (droppedPre.length > 0) {
        record.outbox = record.outbox.filter(item => item.rule.trigger.kind !== 'pre-compaction')
        host.restoreLastDelivered(record, droppedPre)
      }
      for (const id of [...record.pending.keys()]) {
        const rule = ruleOf(record, id)
        if (rule?.trigger?.kind === 'pre-compaction' || rule?.trigger?.kind === 'post-compaction' || rule?.action === 'compact') {
          record.pending.delete(id)
        }
      }
    }
    if (event.type === 'compaction/end') {
      const snap = preCompactionSnapshot.get(record.id)
      if (snap && snap.compactionId === event.data?.compactionId) {
        if (record.state.lastCompaction?.ok && record.state.lastCompaction.id === event.data?.compactionId) {
          snap.confirmed = true
        } else {
          preCompactionSnapshot.delete(record.id)
        }
      }
    }
    if (event.type === 'model/selection') {
      preCompactionSnapshot.delete(record.id)
      if (record.compactQueue.length > 0) {
        const cancelled = record.compactQueue.splice(0)
        for (const { rule, occurrence } of cancelled) {
          status(record, rule, 'no_action', { reason: 'model selection changed before compaction' })
          host.recordFiring(record, rule, occurrence, 'skipped: model selection changed before compaction')
        }
        host.scheduleOutboxFlush(record)
      }
    }
    const stopped = event.type === 'turn/end' && event.data?.reason?.kind === 'aborted'
    if (event.type === 'compaction/start' || event.type === 'compaction/prune' || event.type === 'image/offload' || event.type === 'model/selection' || stopped) {
      clearIdleTimers(record)
      if (event.type === 'compaction/prune') {
        // Keep the warm wire request for an immediately following compaction/start
        // snapshot and cache-age check, while blocking prefix reviews on the pruned surface.
        const prev = lastRequest.get(record.id)
        if (prev) prev.prefixValid = false
      } else {
        lastRequest.delete(record.id)
      }
      abortAllInflight(record, { includeGates: false, keepChecks: !stopped, prefixOnly: event.type === 'compaction/prune' })
      if (event.type !== 'compaction/prune') {
        for (const [id, entry] of record.pending) if (entry.deferred) record.pending.delete(id)
      }
    }
    // A fresh occurrence at this boundary supersedes any older waiting one.
    for (const rule of record.rules) {
      if (!rule.enabled) continue
      const explicitAbort = rule.trigger.kind === 'turn-reasons'
        && (rule.trigger.reasons === undefined || rule.trigger.reasons.includes('aborted'))
      if (stopped && rule.prepare.kind !== 'template' && !explicitAbort) continue
      const kind = rule.trigger.kind
      if (kind === 'manual' || kind === 'clock' || kind === 'idle' || kind === 'turn-stopping' || kind === 'tool-pre' || kind === 'tool-post') continue
      const occurrence = dueOccurrence(record.state, rule, event)
      if (occurrence === null || record.consumed.has(occurrenceKey(rule.id, occurrence))) continue
      record.pending.delete(rule.id)
      const fireOptions = kind === 'tool'
        ? {
            event,
            tool: {
              name: event.data?.name ?? '',
              callId: String((event.type === 'tool/ptc-dispatch-start' ? event.data?.subCallId : event.data?.callId) ?? ''),
              argsText: promptOf(rule.prepare).includes('{{toolArgs}}') && event.data?.arguments !== undefined
                ? (typeof event.data.arguments === 'string'
                    ? event.data.arguments
                    : (() => { try { return JSON.stringify(event.data.arguments) } catch { return String(event.data.arguments) } })())
                : '',
              outputText: '',
              isError: false,
            },
          }
        : { event }
      void host.fire(record, rule, occurrence, fireOptions)
    }
    if (event.type === 'step/end' || event.type === 'turn/end') host.drainPending(record)
    if (event.type === 'turn/end' && !stopped) armIdleTimers(record)
  }

  // -------------------------------------------------------------------------
  // Main request capture, for the prefix and pre-compaction reviews
  // -------------------------------------------------------------------------

  function captureRequest(options, next) {
    // A real loop request can end with one of our injected messages. Only
    // exclude auxiliary requests, not a main request containing a reminder.
    if (options?.purpose !== undefined || (isAgentLoopRequest ? !isAgentLoopRequest(options) : isOurs(options?.messages?.at(-1)))) return next()
    if (options?.sessionId !== undefined) {
      warmModelInfo(options.provider, options.model)
      lastRequest.set(String(options.sessionId), {
        provider: options.provider,
        model: options.model,
        system: options.system,
        tools: Array.isArray(options.tools) ? [...options.tools] : undefined,
        // `ToolHistory` is an object ({ tools, updates }), kept as the loop
        // sent it, so a reviewer that reuses the declarations projects the
        // same tool updates and the provider sees the same prefix.
        toolHistory: options.toolHistory ?? undefined,
        reasoningEffort: options.reasoningEffort,
        temperature: options.temperature,
        maxTokens: options.maxTokens,
        stop: options.stop,
        messages: options.messages,
        capturedAt: Date.now(),
        prefixValid: true,
      })
    }
    return next()
  }

  Object.assign(host, {
    modelKey, warmModelInfo, compactionFor, refreshCompactionBudget,
    liveAgent, recordForAgent, ruleOf, status, sameRuleBehavior, isCurrent, syncRuleFlags, inheritGates, ownerOf, rememberSeamConsumed,
    addInflight, removeInflight, hasInflight, abortInflight, abortAllInflight, consumeSource,
    recordFor, onAgent, disposeRecord, disposeAll, ensureStanding, reconcileRules, armClock, armIdleTimers, clearIdleTimers, haltIdleTimer, tickClock,
    onSessionEvent, handleEvent, captureRequest,
  })
}
