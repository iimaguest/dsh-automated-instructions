/**
 * Firing and delivery: what a prepared text does. `settle` is the one outcome
 * step every trigger path shares (no action, empty, observation, compaction,
 * standing context, a gate reason, or a message); `fire` runs it for the
 * committed-event triggers and delivers messages through the outbox, which
 * merges deliveries ready in the same microtask into one message.
 *
 * @module dsh-automated-instructions/lib/host/deliver
 */
import { annotateStaleness, coalesceDecision, isHardGateAction, messageSource, wrapReminder } from '../core.js'
import { appendFiring } from './firing-log.js'
import { occurrenceKey } from './records.js'
import { isOurs, userMessage } from './text.js'

const MAX_OBSERVATIONS = 50
const DONE = Object.freeze({ kind: 'done' })

/**
 * @param {object} host - shared runtime; receives this module's functions.
 */
export function installDelivery(host) {
  const { log, sessions, lastRequest } = host

  /**
   * Whether a firing may wake an idle agent. A running agent is never woken:
   * steering there is only a delivery, so the idle-only hazards below do not
   * apply. An idle agent is not woken after a terminal failure (a new turn
   * would hide the failure and can mask a one-shot run's exit code) and is not
   * woken past the configured wake budget.
   */
  function hardStartAllowed(record) {
    const agent = host.liveAgent(record)
    if (!agent) return false
    const terminal = record.state.turnReason
    if (terminal?.kind === 'aborted' && terminal.reason?.kind === 'user' && (agent.status === 'idle' || record.state.currentTurn == null)) {
      // The user stopped the last turn; waking the agent would open one they did not ask for.
      return false
    }
    const failed = terminal && terminal.kind !== 'completed' && terminal.kind !== 'interrupted' && terminal.kind !== 'forked' && terminal.kind !== 'max-tokens'
    if (failed && (record.state.currentTurn == null || agent.status === 'idle')) {
      // Waking after a failed turn would open a new turn and erase the failure
      // in a one-shot run; deliver as context instead and never mask the exit.
      return false
    }
    const budget = host.settings.maxAutoTurns
    if ((agent.status === 'idle' || record.state.currentTurn === null) && budget > 0 && record.wakeCount >= budget) return false
    return true
  }

  /** One message standing for several rules' deliveries. */
  function buildMergedUserMessage(items, delivery, wokeIdle) {
    const head = items[0]
    const text = items.map((item) => item.body).join('\n\n')
    const source = { ...messageSource(head.rule, head.firing), delivery, wokeIdle }
    if (items.length > 1) {
      source.merged = items.map((item) => item.rule.id)
      source.consumedList = items.slice(1).map((item) => ({
        ruleId: item.rule.id,
        occurrence: item.firing.occurrence,
        deliveredStep: item.firing.deliveredStep,
      }))
    }
    return userMessage(text, source)
  }

  /**
   * Ready deliveries in one microtask batch share a single user message. A
   * review that finishes later can form another batch. Rates are the rules'
   * business (`coalesce.everySteps`), not a turn-wide quota.
   */
  function deliver(record, rule, body, firing, options = {}) {
    const index = record.outbox.findIndex(item => item.rule.id === rule.id)
    const previousLastDelivered = index >= 0
      ? record.outbox[index].previousLastDelivered
      : record.lastDelivered.get(rule.id)
    const item = { rule, body, firing, options, previousLastDelivered }
    if (index < 0) record.outbox.push(item)
    else record.outbox[index] = item
    record.lastDelivered.set(rule.id, firing.deliveredStep)
    scheduleOutboxFlush(record)
    return 'queued'
  }

  function scheduleOutboxFlush(record) {
    if (sessions.get(record.id) !== record) return
    if (record.outbox.length === 0 || record.outboxScheduled) return
    record.outboxScheduled = true
    queueMicrotask(() => {
      record.outboxScheduled = false
      try {
        flushOutbox(record)
      } catch (error) {
        log.warn(`Automation inbox rejected a batch: ${String(error)}`)
      }
    })
  }

  function restoreLastDelivered(record, items) {
    for (const item of items) {
      if (item.previousLastDelivered === undefined) record.lastDelivered.delete(item.rule.id)
      else record.lastDelivered.set(item.rule.id, item.previousLastDelivered)
    }
  }

  function flushOutbox(record) {
    if (sessions.get(record.id) !== record) return
    const queue = record.outbox.splice(0)
    if (queue.length === 0) return
    const agent = host.liveAgent(record)
    if (!agent) {
      restoreLastDelivered(record, queue)
      for (const item of queue) {
        record.pending.set(item.rule.id, {
          occurrence: item.firing.occurrence,
          generatedStep: item.firing.generatedStep,
          body: item.body,
          firing: item.firing,
        })
        host.status(record, item.rule, 'waiting', { reason: 'agent is not live' })
      }
      return
    }
    const wakes = queue.find((item) => item.rule.action === 'steer'
      && !item.options.forceSoft
      && hardStartAllowed(record))
    // Compaction-first priority: do not push any between-turns message (steer
    // or guide) into the inbox while our own compaction is queued or running,
    // since inbox entries cause drainCompaction to abort compaction.
    const betweenTurns = agent.status === 'idle' || record.state.currentTurn === null
    if (betweenTurns && (record.compactQueue.length > 0 || record.compacting)) {
      record.outbox.unshift(...queue)
      if (record.compactQueue.length > 0 && !record.compacting && agent.status === 'idle') {
        queueMicrotask(() => void drainCompaction(record, 'idle'))
      }
      return
    }
    // At turn/end DSH has already decided whether to stop before transitioning
    // agent.status from 'running' to 'idle'. Calling agent.steer() in that gap
    // queues the message without waking the driver. Hold waking batches until
    // agent/status reaches 'idle' (or turn/start if a queued user message opens
    // the next turn immediately).
    if (wakes && record.state.currentTurn === null && agent.status === 'running') {
      record.outbox.unshift(...queue)
      return
    }
    const text = queue
      .map((item) => annotateStaleness(item.body, item.firing))
      .join('\n\n')
    const head = queue[0]
    const source = { ...messageSource(head.rule, head.firing) }
    if (queue.length > 1) {
      source.merged = queue.map((item) => item.rule.id)
      source.consumedList = queue.slice(1).map((item) => ({
        ruleId: item.rule.id,
        occurrence: item.firing.occurrence,
        deliveredStep: item.firing.deliveredStep,
      }))
    }
    // The log records how the message entered, so the wake budget can be
    // folded back after a restart.
    source.delivery = wakes ? 'steer' : 'inject'
    source.wokeIdle = Boolean(wakes && agent.status === 'idle')
    const message = userMessage(text, source)
    try {
      if (wakes) agent.steer(message)
      else agent.inject(message)
    } catch (error) {
      restoreLastDelivered(record, queue)
      throw error
    }
    if (source.wokeIdle) record.wakeCount += 1
    if (record.state.currentTurn !== null) record.injectedSinceStepStart = true
    for (const item of queue) {
      const softened = !wakes && item.rule.action === 'steer' && !item.options.forceSoft
      host.status(record, item.rule, wakes ? 'steered' : 'injected', softened ? { reason: 'wake budget or terminal failure kept this soft' } : undefined)
      host.recordFiring(record, item.rule, item.firing.occurrence, 'queued in inbox')
    }
    return true
  }

  /**
   * Select the answered surface prefix strictly before any unread trailing
   * tool-call/result step, preserving tool-pairing balance and leaving unread
   * tool output untouched during mid-turn compaction.
   */
  function safeMidTurnCompactRange(session, history) {
    const nodes = session?.surface?.nodes
    if (!Array.isArray(nodes) || nodes.length === 0) return null
    let bySeq
    const eventAt = (seq) => {
      if (typeof session.eventAt === 'function') return session.eventAt(seq)
      if (typeof session.getEvent === 'function') return session.getEvent(seq)
      if (!bySeq) {
        bySeq = new Map()
        for (const ev of history) if (ev?.seq !== undefined) bySeq.set(ev.seq, ev)
      }
      return bySeq.get(seq)
    }
    const events = nodes.map((seq) => eventAt(seq))
    if (events.some((ev) => !ev)) return null
    const firstIdx = events[0].type === 'system/message' ? 1 : 0
    const balancedAfter = []
    let openTools = 0
    let lastAssistant = -1
    let lastResult = -1
    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i]
      if (ev.type === 'assistant/message') {
        lastAssistant = i
        const content = ev.data?.message?.content ?? ev.data?.content
        if (Array.isArray(content)) {
          for (const block of content) if (block?.type === 'tool-call') openTools += 1
        }
      } else if (ev.type === 'tool/result') {
        lastResult = i
        openTools -= 1
        if (openTools < 0) return null
      }
      balancedAfter.push(openTools === 0)
    }
    // Keep any trailing assistant tool-call + tool-result step that the model
    // has not yet seen (mirrors DSH's selectCompactableRange keepUnread: true).
    const limit = lastAssistant >= 0 && lastResult > lastAssistant && balancedAfter[lastResult]
      ? lastAssistant
      : events.length
    let endIdx = limit - 1
    while (endIdx >= firstIdx) {
      const ev = events[endIdx]
      if (balancedAfter[endIdx] && (ev.type === 'assistant/message' || ev.type === 'tool/result')) break
      endIdx -= 1
    }
    if (endIdx < firstIdx) return null
    return { start: nodes[firstIdx], end: nodes[endIdx] }
  }

  // -------------------------------------------------------------------------
  // Harness compaction action (earliest safe boundary: pre-step or idle)
  // -------------------------------------------------------------------------

  function onCompactQueueChanged(record) {
    if (sessions.get(record.id) !== record || record.compacting) return
    if (record.compactQueue.length === 0) {
      scheduleOutboxFlush(record)
    } else if (host.liveAgent(record)?.status === 'idle') {
      queueMicrotask(() => void drainCompaction(record, 'idle'))
    }
  }

  function queueCompaction(record, rule, occurrence, reason) {
    const agent = host.liveAgent(record)
    const compaction = host.compactionFor(agent)
    if (typeof compaction?.compactNow !== 'function' && typeof compaction?.compactRegion !== 'function' && typeof compaction?.compactIfNeeded !== 'function') {
      host.status(record, rule, 'unavailable', { reason: 'compaction service is absent' })
      return false
    }
    const midTurnTurn = record.state.currentTurn ?? null
    const minPercent = rule.trigger.kind === 'turn-stop' ? (rule.trigger.minPercent ?? 60) : 0
    const rawMaxAge = rule.trigger.maxAgeMinutes
    const maxAgeMinutes = rule.trigger.kind === 'turn-stop'
      ? (Number.isFinite(rawMaxAge) ? rawMaxAge : 5)
      : (Number.isFinite(rawMaxAge) ? rawMaxAge : 0)
    const job = {
      rule,
      occurrence,
      reason,
      compactionCount: record.state.compactionCount,
      minPercent,
      maxAgeMinutes,
      midTurnTurn,
    }
    const existingIndex = record.compactQueue.findIndex((item) => item.rule.id === rule.id)
    if (existingIndex >= 0) record.compactQueue[existingIndex] = job
    else record.compactQueue.push(job)
    host.status(record, rule, 'waiting', { reason: midTurnTurn !== null ? 'queued for next safe compaction boundary' : 'waiting for idle to compact' })
    if (midTurnTurn === null && agent?.status === 'idle' && !record.compacting) {
      queueMicrotask(() => void drainCompaction(record, 'idle'))
    }
    return true
  }

  async function drainCompaction(record, mode, externalSignal) {
    if (record.compacting || record.compactQueue.length === 0) return
    try {
      while (sessions.get(record.id) === record && !record.compacting && record.compactQueue.length > 0) {
        const jobIndex = mode === 'pre-step'
          ? record.compactQueue.findIndex((item) => item.midTurnTurn !== null && item.midTurnTurn === record.state.currentTurn)
          : 0
        if (jobIndex < 0) return
        const job = record.compactQueue[jobIndex]
        const agent = host.liveAgent(record)
        const compaction = host.compactionFor(agent)
        const removeJob = () => {
          const idx = record.compactQueue.indexOf(job)
          if (idx >= 0) record.compactQueue.splice(idx, 1)
        }
        const skip = (reason, logged) => {
          removeJob()
          host.status(record, job.rule, 'no_action', { reason })
          if (logged) host.recordFiring(record, job.rule, job.occurrence, logged)
        }
        if (!agent || !compaction) {
          removeJob()
          host.status(record, job.rule, 'unavailable', { reason: 'compaction service is absent' })
          continue
        }
        if (mode === 'pre-step') {
          if (typeof compaction.compactRegion !== 'function' && typeof compaction.compactIfNeeded !== 'function') return
          if (externalSignal?.aborted) return
        } else {
          if (typeof compaction.compactNow !== 'function') {
            removeJob()
            host.status(record, job.rule, 'unavailable', { reason: 'compaction.compactNow is unavailable' })
            continue
          }
          if (agent.status !== 'idle') return
          const hasInbox = (agent.inbox?.nextTurn ?? []).some((m) => !isOurs(m))
            || (agent.inbox?.nextStep ?? []).some((m) => !isOurs(m))
          if (hasInbox) {
            skip('queued work pending; skipped compaction', 'skipped: queued work pending')
            continue
          }
        }
        if (record.state.compactionCount !== job.compactionCount) {
          skip('already compacted')
          continue
        }
        if (job.maxAgeMinutes > 0) {
          const lastCallAt = lastRequest.get(record.id)?.capturedAt || record.state.lastRequestTime || 0
          if (!lastCallAt) {
            skip('KV cache age unknown; skipped compaction', 'skipped: KV cache age unknown')
            continue
          }
          if (Math.max(0, Date.now() - lastCallAt) > job.maxAgeMinutes * 60_000) {
            skip(`KV cache is cold (>${job.maxAgeMinutes}m); skipped compaction`, 'skipped: KV cache is cold')
            continue
          }
        }
        host.refreshCompactionBudget(record)
        if (job.minPercent > 0) {
          if (!Number.isFinite(record.state.compactionThreshold) || record.state.compactionThreshold <= 0) {
            skip('compaction threshold unknown; skipped compaction')
            continue
          }
          if (record.state.compactionRatio < job.minPercent / 100) {
            skip('context below threshold; skipped compaction')
            continue
          }
        }
        removeJob()
        record.compacting = true
        const controller = new AbortController()
        record.compactController = controller
        const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal
        host.status(record, job.rule, 'running', { reason: job.reason })
        try {
          let result
          if (mode === 'pre-step') {
            if (typeof compaction.compactRegion === 'function' && Array.isArray(agent.session?.surface?.nodes)) {
              const range = safeMidTurnCompactRange(agent.session, record.history)
              result = range ? await compaction.compactRegion(range.start, range.end, agent, signal) : null
            } else {
              result = await compaction.compactIfNeeded(agent, 'pressure', signal)
            }
          } else {
            result = await compaction.compactNow(agent, signal)
          }
          if (sessions.get(record.id) !== record) return
          if (result === null) {
            host.status(record, job.rule, 'no_action', { reason: 'no compactable history yet' })
            host.recordFiring(record, job.rule, job.occurrence, 'no compactable history')
          } else {
            host.status(record, job.rule, 'compacted', { reason: job.reason })
            host.recordFiring(record, job.rule, job.occurrence, `compacted (${job.reason})`)
          }
        } catch (error) {
          if (sessions.get(record.id) !== record) return
          const code = error?.code
          if (code === 'busy' || code === 'cancelled' || signal.aborted) {
            host.status(record, job.rule, 'no_action', { reason: code === 'busy' ? 'agent busy; skipped compaction' : 'compaction cancelled' })
            host.recordFiring(record, job.rule, job.occurrence, `skipped: ${code ?? 'cancelled'}`)
          } else {
            host.status(record, job.rule, 'failed', { reason: String(error?.message ?? error) })
            log.warn(`${job.rule.id} ${job.occurrence} compact failed: ${String(error)}`)
          }
        } finally {
          if (record.compactController === controller) record.compactController = null
          record.compacting = false
        }
      }
    } finally {
      if (sessions.get(record.id) === record && !record.compacting) {
        if (record.compactQueue.length === 0) {
          scheduleOutboxFlush(record)
        } else if (host.liveAgent(record)?.status === 'idle') {
          queueMicrotask(() => void drainCompaction(record, 'idle'))
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Outcomes
  // -------------------------------------------------------------------------

  /**
   * The note of an `observe` rule, or what a rule on trial would have done. It is
   * kept in the rule status and the last 50 notes `/automated dump` shows, and is
   * always written to the firing log, where `/automated trials` counts it.
   * It is never appended to the session log: a live append cannot mark an
   * unknown event type ignorable, and DSH refuses to reopen a log holding one.
   */
  function recordObservation(record, rule, firing, text) {
    const at = Date.now()
    record.observations.push({ at, ruleId: rule.id, ruleName: rule.name, occurrence: firing.occurrence, step: firing.deliveredStep, text })
    if (record.observations.length > MAX_OBSERVATIONS) record.observations.shift()
    record.lastDelivered.set(rule.id, firing.deliveredStep)
    const trial = rule.trial === true
    host.status(record, rule, trial ? 'trial' : 'observed', { reason: text.slice(0, 200) })
    if (host.settings.logFirings) log.info(`${rule.id} ${firing.occurrence}: ${trial ? 'would have acted' : 'observed'}`)
    appendFiring({
      at: new Date(at).toISOString(), session: record.id, rule: rule.id, occurrence: firing.occurrence, step: firing.deliveredStep,
      ...(trial ? { trial, name: rule.name } : {}), observation: text,
    })
  }

  /**
   * What one prepared text does. Shared by every trigger path so they cannot
   * drift apart. Returns `done` when it was handled here, `gate` with the
   * reason for a deny/ask/block rule, or `message` with the body for the
   * caller to deliver its own way.
   * @returns {{kind: 'done'} | {kind: 'gate', text: string} | {kind: 'message', body: string}}
   */
  function settle(record, rule, firing, prepared) {
    firing.deliveredStep = record.state.steps
    if (prepared.text === null) {
      // A non-intervention must not even change an existing runtime snapshot.
      host.status(record, rule, 'no_action', prepared.reason ? { reason: prepared.reason } : undefined)
      host.recordFiring(record, rule, firing.occurrence, prepared.reason ? `no action: ${prepared.reason}` : 'no action')
      return DONE
    }
    const text = typeof prepared.text === 'string' ? prepared.text.trim() : ''
    if (text === '') {
      // There is nothing to say any more, so nothing keeps standing either.
      if (rule.action === 'stand') {
        const standing = host.ensureStanding(record, rule)
        if (standing) standing.holder.text = ''
      }
      host.status(record, rule, prepared.reason ? 'no_action' : 'empty', prepared.reason ? { reason: prepared.reason } : undefined)
      host.recordFiring(record, rule, firing.occurrence, prepared.reason ? `no action: ${prepared.reason}` : 'preparation was empty')
      return DONE
    }
    if (rule.action === 'observe' || rule.trial) {
      recordObservation(record, rule, firing, text)
      return DONE
    }
    if (rule.action === 'compact') {
      if (queueCompaction(record, rule, firing.occurrence, text)) {
        record.lastDelivered.set(rule.id, firing.deliveredStep)
      }
      return DONE
    }
    if (isHardGateAction(rule.action)) return { kind: 'gate', text }
    const body = prepared.wrapped ? prepared.text : wrapReminder(rule, prepared.text)
    if (rule.action === 'stand') {
      const standing = host.ensureStanding(record, rule)
      if (standing) {
        standing.holder.text = body
        host.status(record, rule, 'standing')
        record.lastDelivered.set(rule.id, firing.deliveredStep)
      }
      return DONE
    }
    return { kind: 'message', body }
  }

  function finishFire(record, rule, occurrence, options, generatedStep, firing, prepared) {
    if (!host.isCurrent(record, rule)) return
    const outcome = settle(record, rule, firing, prepared)
    if (outcome.kind === 'gate') {
      host.status(record, rule, 'no_action', { reason: 'hard gate only runs synchronously on tool calls' })
      host.recordFiring(record, rule, occurrence, 'skipped: hard gate only runs on tool calls')
      return
    }
    if (outcome.kind !== 'message') return
    const decision = coalesceDecision(rule, generatedStep, record.lastDelivered.get(rule.id) ?? -1)
    if (!decision.deliver) {
      record.pending.set(rule.id, { occurrence, generatedStep, body: outcome.body, firing })
      host.status(record, rule, 'waiting', { waitSteps: decision.waitSteps })
      host.recordFiring(record, rule, occurrence, `coalesced, waits ${decision.waitSteps} step(s)`)
      return
    }
    deliver(record, rule, outcome.body, firing, options)
  }

  /** Fire one rule for one committed occurrence. */
  function fire(record, rule, occurrence, options = {}) {
    if (record.skipped || !rule.enabled) return
    const key = occurrenceKey(rule.id, occurrence)
    if (record.consumed.has(key)) return
    record.consumed.add(key)
    const generatedStep = record.state.steps
    // Charge the cooldown before the expensive work, even for NONE or a failure.
    // No repeated cancellation/restart storm while the reviewer is running.
    const paid = rule.prepare.kind !== 'template'
    const isCompact = rule.action === 'compact'
    const isObserve = rule.action === 'observe' || rule.trial === true
    // Compaction, observations and remarks about one tool result are about this
    // moment: their cooldown drops a firing instead of delivering it steps later.
    const momentBound = isCompact || isObserve || rule.trigger.kind === 'tool-result'
    if (paid || rule.action === 'stand' || momentBound) {
      const last = Math.max(record.lastPrepared.get(rule.id) ?? -1, record.lastDelivered.get(rule.id) ?? -1)
      const decision = coalesceDecision(rule, generatedStep, last)
      if (!decision.deliver || host.hasInflight(record, rule.id)) {
        if (momentBound) {
          host.status(record, rule, 'no_action', { reason: `cooldown active (${decision.waitSteps ?? 1} step(s) remaining)` })
          host.recordFiring(record, rule, occurrence, `skipped by cooldown (${decision.waitSteps ?? 1} step(s) remaining)`)
          return
        }
        record.pending.set(rule.id, { occurrence, generatedStep, deferred: true, options })
        host.status(record, rule, 'waiting', { waitSteps: decision.waitSteps ?? 1 })
        return
      }
      record.pending.delete(rule.id)
      record.lastPrepared.set(rule.id, generatedStep)
    }
    const firing = {
      occurrence,
      generatedStep,
      deliveredStep: generatedStep,
      ...(options.idle ? { idle: options.idle } : {}),
      ...(options.tool ? { tool: options.tool }
        : ['tool-pre', 'tool-post', 'tool-result'].includes(rule.trigger.kind)
          ? { tool: { name: '', callId: '', argsText: '', outputText: '', isError: false } }
          : {}),
    }
    const onFail = (error) => {
      host.status(record, rule, 'failed', { reason: String(error?.message ?? error) })
      log.warn(`${rule.id} ${occurrence} failed: ${String(error)}`)
    }
    try {
      const prepared = host.prepare(record, rule, firing)
      if (typeof prepared?.then === 'function') {
        return prepared.then(
          (resolved) => finishFire(record, rule, occurrence, options, generatedStep, firing, resolved),
          onFail,
        )
      }
      finishFire(record, rule, occurrence, options, generatedStep, firing, prepared)
    } catch (error) {
      onFail(error)
    }
  }

  /** At a step or turn boundary, deliver or re-fire what coalescing held back. */
  function drainPending(record) {
    for (const [ruleId, entry] of record.pending) {
      const rule = host.ruleOf(record, ruleId)
      if (!rule || !rule.enabled) {
        record.pending.delete(ruleId)
        continue
      }
      if (entry.deferred) {
        if (host.hasInflight(record, ruleId)) continue
        const last = Math.max(record.lastPrepared.get(ruleId) ?? -1, record.lastDelivered.get(ruleId) ?? -1)
        if (!coalesceDecision(rule, record.state.steps, last).deliver) continue
        record.consumed.delete(occurrenceKey(ruleId, entry.occurrence))
        void fire(record, rule, entry.occurrence, entry.options)
        continue
      }
      if (!coalesceDecision(rule, record.state.steps, record.lastDelivered.get(ruleId) ?? -1).deliver) continue
      record.pending.delete(ruleId)
      // deliver() owns the staleness line; annotating here would append it twice.
      deliver(record, rule, entry.body, {
        occurrence: entry.occurrence,
        generatedStep: entry.generatedStep,
        deliveredStep: record.state.steps,
      })
    }
  }

  Object.assign(host, {
    buildMergedUserMessage, deliver, restoreLastDelivered, scheduleOutboxFlush, flushOutbox, onCompactQueueChanged,
    queueCompaction, drainCompaction, settle, fire, drainPending,
  })
}
