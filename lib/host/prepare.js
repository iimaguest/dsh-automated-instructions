/**
 * Preparation: render a rule's placeholders, then produce its text with the
 * rule's preparer — a template, a command that speaks when it fails, a review
 * call on the captured main request
 * (`prefix`, `pre-compaction`), a fresh call (`detached`), or a subagent
 * (`spawn`, `fork`) with an optional toolset policy.
 *
 * @module dsh-automated-instructions/lib/host/prepare
 */
import {
  READONLY_TOOLS, SOURCE_KIND, collectTurnDiffs, collectUserMessages, defaultTimeoutMs, neutralizeReminderTags,
  renderTemplate, promptOf, renderUserMessageList, resolveToolRestriction, isToolAllowed, runFailed, textOfBlocks,
  toolResult,
} from '../core.js'
import { conversation, views } from '../conversation.js'
import { REVIEW_TOOLS, readPreCompactionReview, readReview, readWarmup, reviewPrompt } from './review.js'
import { contractBody, insideSystemReminder, stripTextMarker, userMessage } from './text.js'

function estimateJsonTokens(value) {
  if (value == null) return 0
  try {
    return Math.ceil(JSON.stringify(value).length / 4)
  } catch {
    return 0
  }
}

/** How much of each output stream a failed check hands to the agent; the whole of it stays in a file. */
const CHECK_OUTPUT_BYTES = 4_000

/** The last bytes of a text, from the start of a line when one is near. */
function endOf(text, maxBytes) {
  const bytes = Buffer.from(text)
  if (bytes.length <= maxBytes) return text
  let start = bytes.length - maxBytes
  while ((bytes[start] & 0xc0) === 0x80) start += 1 // never inside a character
  const end = bytes.subarray(start).toString()
  const line = end.indexOf('\n')
  return line >= 0 && line < end.length / 2 ? end.slice(line + 1) : end
}

const INTERACTIVE_TOOLS = ['ask_user_question', 'ask_user']

function effectiveChildPolicy(toolsPolicy) {
  if (toolsPolicy === undefined || toolsPolicy === 'inherit') return { deny: INTERACTIVE_TOOLS }
  if (typeof toolsPolicy === 'string') return toolsPolicy
  if (toolsPolicy && typeof toolsPolicy === 'object') {
    if (Array.isArray(toolsPolicy.allow)) {
      const blocked = new Set(INTERACTIVE_TOOLS)
      return { ...toolsPolicy, allow: toolsPolicy.allow.filter((name) => typeof name === 'string' && !blocked.has(name.trim())) }
    }
    return { ...toolsPolicy, deny: [...new Set([...(toolsPolicy.deny ?? []), ...INTERACTIVE_TOOLS])] }
  }
  return toolsPolicy
}

/** Model output can quote anything; its reminder tags must not frame the delivery. */
function modelText(text) {
  return typeof text === 'string' ? neutralizeReminderTags(text) : text
}

/**
 * @param {object} host - shared runtime; receives this module's functions.
 */
export function installPreparers(host) {
  const { ctx, log, lastRequest, preCompactionSnapshot, modelInfoCache, childToolPolicies, unavailable } = host

  /**
   * The values a rule's text may use. A placeholder is data the rule inserts,
   * the way a tool returns a result, so a value over the tool-result budget
   * is shortened and its full text spilled to a file (./spill.js). Returns
   * synchronously unless a value needs spilling, so template rules land before
   * the agent loop's end-of-step inbox check.
   *
   * A gate holding a subagent's call describes the session it belongs to, so a
   * reviewer reads what the user asked for; `firing.tool` describes the call.
   */
  function fields(record, rule, firing) {
    const owner = host.ownerOf(record)
    const state = owner.state
    const events = owner.history
    const template = promptOf(rule.prepare)
    const uses = (name) => template.includes(`{{${name}}}`)
    const needsSurface = uses('userMessages') || uses('extracts') || views.some(v => v.startsWith('active') && uses(v))
    const surface = needsSurface && Array.isArray(owner.session.surface?.nodes)
      ? new Set(owner.session.surface.nodes)
      : undefined
    const values = {
      ruleId: rule.id,
      ruleName: rule.name,
      occurrence: firing.occurrence,
      step: String(state.steps),
      turn: String(state.currentTurn ?? state.lastTurnNumber),
      silentToolSteps: String(state.silentToolSteps),
      singleToolSteps: String(state.singleToolSteps),
      compactionPercent: state.compactionThreshold > 0 ? String(Math.floor(state.compactionRatio * 100)) : '0',
      compactionTokens: String(state.compactionTokens),
      compactionThreshold: String(state.compactionThreshold),
      contextWindow: String(state.contextWindow),
      now: new Date().toISOString(),
      ...(firing.tool ? {
        toolName: firing.tool.name ?? '',
        toolCallId: firing.tool.callId ?? '',
        toolArgs: firing.tool.argsText ?? '',
        toolOutput: firing.tool.outputText ?? '',
        toolIsError: firing.tool.isError ? 'true' : 'false',
      } : {}),
    }
    for (const view of views) {
      if (uses(view)) values[view] = conversation(events, view, surface)
    }
    if (uses('userMessages')) values.userMessages = renderUserMessageList(collectUserMessages(events, surface))
    if (uses('lastReply')) values.lastReply = lastReply(events)
    if (uses('changedFiles')) {
      const paths = [...new Set(state.turnSaves.flatMap((save) => save.paths))]
      values.changedFiles = paths.map((path) => `- ${path}`).join('\n') || '(none saved with a file tool)'
    }
    if (uses('changedDiffs')) values.changedDiffs = collectTurnDiffs(events)
    if (uses('compactionSummary')) {
      const summary = state.lastCompaction?.summary
      values.compactionSummary = summary ? textOfBlocks(summary) : '(no summary available)'
    }
    if (uses('extracts')) values.extracts = extractionText(owner, rule, events, surface)
    const pending = []
    for (const [name, value] of Object.entries(values)) {
      if (typeof value !== 'string' || !uses(name)) continue
      const bounded = host.spill.bound(record, name, value)
      if (typeof bounded?.then === 'function') {
        pending.push(bounded.then((resolved) => { values[name] = resolved }))
      } else {
        values[name] = bounded
      }
    }
    return pending.length > 0 ? Promise.all(pending).then(() => values) : values
  }

  /** The visible text of the agent's latest message. */
  function lastReply(events) {
    const event = events.findLast(({ type, surfaceOp }) => type === 'assistant/message' && (surfaceOp === undefined || surfaceOp === 'append'))
    const blocks = event?.data?.message?.content
    return textOfBlocks(Array.isArray(blocks) ? blocks.filter((block) => block?.type === 'text') : []).trim() || '(no text)'
  }

  function extractionText(record, rule, events, surface) {
    const wanted = Array.isArray(rule.prepare.extracts) ? rule.prepare.extracts : []
    const parts = []
    if (wanted.includes('compactionSummary') && record.state.lastCompaction?.summary) {
      parts.push(`Compaction summary:\n${textOfBlocks(record.state.lastCompaction.summary)}`)
    }
    if (wanted.includes('userMessages')) {
      parts.push(`User messages:\n${renderUserMessageList(collectUserMessages(events, surface))}`)
    }
    if (wanted.includes('toolResults')) {
      const results = []
      for (let i = events.length - 1; i >= 0 && results.length < 8; i--) {
        const event = events[i]
        if (event.type !== 'tool/result' || (event.surfaceOp !== undefined && event.surfaceOp !== 'append')) continue
        const result = toolResult(event.data, record.state.toolNames)
        const text = textOfBlocks(result.content)
        if (text === '') continue
        results.push(`- ${result.name ?? result.callId}${result.isError ? ' (error)' : ''}: ${text.slice(0, 600)}`)
      }
      parts.push(`Recent tool results:\n${results.reverse().join('\n')}`)
    }
    return parts.join('\n\n')
  }

  /**
   * `prefix`: the captured main request plus one review message. The review
   * offers only the two return-channel tools (a documented trade-off: the
   * declarations differ from the main request's).
   */
  async function runStream(record, rule, prompt, signal) {
    const llm = ctx.get('llm')
    if (!llm) throw new Error('llm service is absent')
    const base = lastRequest.get(record.id)
    if (!base || !base.prefixValid) throw new Error('Prefix review needs a previous main request; no detached fallback')
    const selection = host.liveAgent(record)?.model?.current?.()
    const provider = base.provider ?? selection?.provider
    const model = base.model ?? selection?.model
    if (!provider || !model) throw new Error('no provider/model selection for this session')
    const messages = [...base.messages]
    messages.push(userMessage(reviewPrompt(prompt), { kind: SOURCE_KIND, form: 'notice', summary: 'prepared check input' }))
    return readReview(llm.stream({
      provider,
      model,
      reasoningEffort: base.reasoningEffort,
      system: base.system,
      messages,
      tools: REVIEW_TOOLS,
      temperature: base.temperature,
      maxTokens: base.maxTokens,
      stop: base.stop,
      sessionId: record.session.id,
      signal,
    }))
  }

  /**
   * `pre-compaction`: ask the warm thread from before the last compaction.
   * It keeps that request's exact tools, tool history, system and messages, so
   * the provider can reuse its cached prefix.
   */
  async function runPreCompactionReview(record, rule, prompt, signal) {
    const llm = ctx.get('llm')
    if (!llm) throw new Error('llm service is absent')
    const snap = preCompactionSnapshot.get(record.id)
    if (!snap || !snap.confirmed) {
      return { text: null, reason: 'no confirmed pre-compaction request snapshot available' }
    }
    const maxAgeMinutes = rule.prepare.maxAgeMinutes ?? rule.trigger.maxAgeMinutes ?? 5
    const ageMs = Math.max(0, Date.now() - snap.capturedAt)
    if (Number.isFinite(maxAgeMinutes) && maxAgeMinutes > 0 && ageMs > maxAgeMinutes * 60_000) {
      return { text: null, reason: `KV cache window expired (${Math.round(ageMs / 60_000)}m > ${maxAgeMinutes}m)` }
    }
    let info
    if (typeof llm.resolveModelInfo === 'function') {
      try {
        info = await llm.resolveModelInfo(snap.provider, snap.model, signal)
      } catch {
        info = undefined
      }
    }
    const cached = modelInfoCache.get(host.modelKey(snap.provider, snap.model))
    const contextWindow = info?.context?.contextWindow ?? cached?.contextWindow ?? snap.contextWindow ?? 0
    if (!Number.isFinite(contextWindow) || contextWindow <= 0) {
      return { text: null, reason: 'unknown model context window; skipped pre-compaction review' }
    }
    const instruction = `${prompt}\n\nDo not call any tool. If the post-compaction continuation is already on track and needs no correction, reply with NONE and nothing else. Otherwise, reply concisely with only the concrete advice to forward to the live conversation.`
    const baseTokens = snap.promptTokens > 0
      ? snap.promptTokens
      : estimateJsonTokens(snap.system) + estimateJsonTokens(snap.messages) + estimateJsonTokens(snap.tools)
    const addedTokens = Math.ceil(instruction.length / 4) + 256
    const requestedMax = rule.prepare.maxTokens ?? 2048
    const reviewMaxTokens = Number.isFinite(info?.defaultMaxTokens) && info.defaultMaxTokens > 0
      ? Math.min(requestedMax, info.defaultMaxTokens)
      : requestedMax
    const safetyMargin = Math.max(1024, Math.floor(contextWindow * 0.02))
    const projected = baseTokens + addedTokens + reviewMaxTokens + safetyMargin
    if (projected > contextWindow) {
      return {
        text: null,
        reason: `pre-compaction side call (~${projected} tokens) exceeds context window (${contextWindow})`,
      }
    }
    const messages = [
      ...(Array.isArray(snap.messages) ? snap.messages : []),
      userMessage(instruction, { kind: SOURCE_KIND, form: 'notice', summary: 'pre-compaction drift review' }),
    ]
    // This direct llm.stream() call bypasses agent/pre-step and cannot trigger compaction.
    return readPreCompactionReview(llm.stream({
      provider: snap.provider,
      model: snap.model,
      reasoningEffort: snap.reasoningEffort,
      system: snap.system,
      messages,
      ...(snap.tools === undefined ? {} : { tools: [...snap.tools] }),
      ...(snap.toolHistory === undefined ? {} : { toolHistory: snap.toolHistory }),
      temperature: snap.temperature,
      maxTokens: reviewMaxTokens,
      stop: snap.stop,
      sessionId: record.session.id,
      purpose: 'automated-instructions:pre-compaction-review',
      signal,
    }))
  }

  function formatTokensShort(n) {
    if (!Number.isFinite(n) || n <= 0) return '0'
    if (n >= 1000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k`
    return String(Math.round(n))
  }

  /**
   * `warmup`: exact-prefix side ping while idle.
   * - Never uses `auxiliarySlot` or a stale/switched model.
   * - Replays `base.system`, `base.tools`, `base.toolHistory`, `base.messages`,
   *   `base.reasoningEffort`, and `sessionId` verbatim without mutating them.
   * - Self-verifies `cacheReadTokens` from DSH's canonical `TokenUsage` and
   *   immediately halts remaining pings on a cache miss to avoid wasting quota.
   */
  async function runWarmup(record, rule, prompt, signal, firing) {
    const llm = ctx.get('llm')
    if (!llm) throw new Error('llm service is absent')
    const base = lastRequest.get(record.id)
    if (!base || !base.prefixValid) {
      host.haltIdleTimer?.(record, rule.id)
      return { text: null, reason: 'no valid prefix request to warm' }
    }
    const current = host.liveAgent(record)?.model?.current?.()
    const headerCfg = record.session.requestHeader?.()?.config
    const liveProvider = current?.provider ?? headerCfg?.provider
    const liveModel = current?.model ?? headerCfg?.model
    const liveEffort = current?.reasoningEffort ?? headerCfg?.reasoningEffort
    if ((liveProvider && liveProvider !== base.provider)
      || (liveModel && liveModel !== base.model)
      || (liveEffort !== undefined && base.reasoningEffort !== undefined && liveEffort !== base.reasoningEffort)) {
      host.haltIdleTimer?.(record, rule.id)
      return { text: null, reason: 'active model or reasoning effort changed; skipped warm-up' }
    }
    if (!record.state.lastCacheActive) {
      host.haltIdleTimer?.(record, rule.id)
      return { text: null, reason: 'route reported no cache activity; skipped warm-up' }
    }
    const messages = [
      ...(Array.isArray(base.messages) ? base.messages : []),
      userMessage(prompt, { kind: SOURCE_KIND, form: 'notice', summary: 'cache keep-warm' }),
    ]
    const maxTokens = rule.prepare.maxTokens ?? 16
    const { usage } = await readWarmup(llm.stream({
      provider: base.provider,
      model: base.model,
      reasoningEffort: base.reasoningEffort,
      system: base.system,
      messages,
      ...(base.tools === undefined ? {} : { tools: [...base.tools] }),
      ...(base.toolHistory === undefined ? {} : { toolHistory: base.toolHistory }),
      temperature: base.temperature,
      maxTokens,
      stop: base.stop,
      sessionId: record.session.id,
      purpose: 'automated-instructions:cache-warmup',
      signal,
    }))
    const ping = firing.idle?.ping ?? 1
    const maxPings = firing.idle?.maxPings ?? rule.trigger?.maxPings ?? 3
    const afterMinutes = firing.idle?.afterMinutes ?? rule.trigger?.afterMinutes ?? 4
    const basePrompt = record.state.promptTokens || 0
    const cacheRead = Number.isFinite(usage?.cacheReadTokens) ? usage.cacheReadTokens : 0
    const cacheWrite = Number.isFinite(usage?.cacheWriteTokens) ? usage.cacheWriteTokens : 0
    const out = Number.isFinite(usage?.outputTokens) ? usage.outputTokens : 0
    const missed = !usage || (basePrompt > 0 && cacheRead < basePrompt * 0.5)
    if (missed) {
      host.haltIdleTimer?.(record, rule.id)
      return {
        text: `Cache warm-up #${ping}/${maxPings} (${base.provider}/${base.model}): cache miss (${formatTokensShort(cacheRead)} read / ${formatTokensShort(basePrompt)} prefix, ${formatTokensShort(cacheWrite)} write, ${out} out) — paused remaining pings.`,
        reason: 'cache miss; paused warm-up',
      }
    }
    base.capturedAt = Date.now()
    if (ping >= maxPings) host.haltIdleTimer?.(record, rule.id)
    const tail = ping < maxPings ? `next in ${afterMinutes}m` : 'cap reached'
    return {
      text: `Cache warm-up #${ping}/${maxPings} (${base.provider}/${base.model}): hit (${formatTokensShort(cacheRead)} read, ${formatTokensShort(cacheWrite)} write, ${out} out) — ${tail}.`,
    }
  }

  /** `detached`: a fresh call with only the prompt, using the auxiliary model on DSH 0.4+ or the session's model. */
  async function runDetached(record, rule, prompt, signal) {
    const llm = ctx.get('llm')
    if (!llm) throw new Error('llm service is absent')
    const selection = host.liveAgent(record)?.model?.current?.()
    const primary = selection?.provider && selection?.model
      ? { provider: selection.provider, model: selection.model }
      : undefined
    const messages = [userMessage(reviewPrompt(prompt), { kind: SOURCE_KIND, form: 'notice', summary: 'detached check' })]
    if (host.auxiliarySlot && typeof llm.prepareCall === 'function') {
      const resolved = await host.auxiliarySlot.resolve(primary, signal)
      const prepared = await llm.prepareCall(resolved.route, signal, resolved.configure)
      return readReview(prepared.stream({
        ...prepared.config,
        tools: REVIEW_TOOLS,
        messages,
        sessionId: record.session.id,
        purpose: 'automated-instructions:detached-review',
        signal,
      }))
    }
    if (!primary) {
      throw new Error('no provider/model selection for this session')
    }
    return readReview(llm.stream({
      provider: primary.provider,
      model: primary.model,
      reasoningEffort: selection.reasoningEffort,
      tools: REVIEW_TOOLS,
      messages,
      sessionId: record.session.id,
      purpose: 'automated-instructions:detached-review',
      signal,
    }))
  }

  /** The policy of a reviewer this plugin started. DSH keeps the child id reserved for it. */
  function childToolPolicyForAgent(agent) {
    const id = agent?.id !== undefined && agent?.id !== null ? String(agent.id) : undefined
    const sid = agent?.session?.id !== undefined && agent?.session?.id !== null ? String(agent.session.id) : undefined
    return (id ? childToolPolicies.get(id) : undefined) ?? (sid ? childToolPolicies.get(sid) : undefined)
  }

  /** Apply a reserved child's toolset policy when its agent appears. */
  function applyChildToolPolicy(agent, explicitEntry) {
    const entry = explicitEntry ?? childToolPolicyForAgent(agent)
    if (!entry || entry.applied) return
    entry.applied = true
    const id = agent?.id !== undefined && agent?.id !== null ? String(agent.id) : undefined
    const sid = agent?.session?.id !== undefined && agent?.session?.id !== null ? String(agent.session.id) : undefined
    if (id && !childToolPolicies.has(id)) {
      childToolPolicies.set(id, entry)
      entry.keys.add(id)
    }
    if (sid && !childToolPolicies.has(sid)) {
      childToolPolicies.set(sid, entry)
      entry.keys.add(sid)
    }
    const tools = agent?.ctx?.tools
    let restrictedOk = false
    let guardedOk = false
    if (tools) {
      try {
        const rawAvailable = typeof tools.getAll === 'function'
          ? tools.getAll(agent).map((tool) => tool?.name).filter((name) => typeof name === 'string')
          : []
        const isPtc = rawAvailable.length === 1 && rawAvailable[0] === 'run_code'
        entry.ptc = isPtc
        let available = rawAvailable
        if (isPtc && typeof tools.getRegistration === 'function') {
          const probe = entry.policy === 'readonly'
            ? READONLY_TOOLS
            : Array.isArray(entry.policy?.allow) ? entry.policy.allow : []
          available = probe.filter((name) => {
            try { return tools.getRegistration(name, agent) !== undefined } catch { return false }
          })
        }
        const filter = resolveToolRestriction(entry.policy, available, { ptc: isPtc })
        // DSH preserves the baseline request/header tool declarations via
        // toolHistory and appends developer updates, so scoped tools.restrict()
        // keeps Prefix KV Cache intact on both spawn and fork children.
        if (filter && typeof tools.restrict === 'function') {
          const dispose = tools.restrict(filter)
          if (typeof dispose === 'function') entry.disposers.push(dispose)
          restrictedOk = true
        } else if (!filter && available.length > 0 && available.every((name) => isToolAllowed(entry.policy, name, { allowRunCode: isPtc }))) {
          restrictedOk = true
        }
      } catch (error) {
        log.debug(`child tools.restrict failed for ${id ?? sid ?? 'child'}; falling back to guard: ${String(error)}`)
      }
      if (typeof tools.guard === 'function') {
        try {
          const dispose = tools.guard((exec) => {
            if (isToolAllowed(entry.policy, exec?.name, { allowRunCode: entry.ptc === true })) return undefined
            return {
              reason: `Tool "${exec?.name}" is not permitted by this automated rule's toolset policy.`,
              info: { code: 'AUTOMATED_TOOLSET_DENIED' },
            }
          })
          if (typeof dispose === 'function') entry.disposers.push(dispose)
          guardedOk = true
        } catch (error) {
          log.debug(`child tools.guard registration failed for ${id ?? sid ?? 'child'}: ${String(error)}`)
        }
      }
    }
    entry.enforced = restrictedOk || guardedOk
    if (!entry.enforced) {
      log.warn(`subagent child ${id ?? sid ?? 'unknown'} toolset policy could not be enforced (tools.restrict/guard unavailable); aborting child`)
      entry.controller?.abort(new Error('subagent toolset policy could not be enforced'))
    }
  }

  function releaseChildToolPolicy(childId) {
    const entry = childToolPolicies.get(childId)
    if (!entry) return
    for (const key of entry.keys ?? [childId]) childToolPolicies.delete(key)
    for (const dispose of entry.disposers) {
      try { dispose() } catch { /* teardown must not throw */ }
    }
  }

  function formatSubagentName(base, ordinal) {
    if (ordinal <= 1) return base
    const suffix = `-${ordinal}`
    const stem = base.slice(0, Math.max(1, 32 - suffix.length)).replace(/-+$/, '') || base.slice(0, 1)
    return `${stem}${suffix}`
  }

  async function runSubagent(record, rule, prompt, signal) {
    const subagents = ctx.get('subagents')
    const agent = host.liveAgent(record)
    if (!subagents || !agent) throw new Error('subagents service or agent is absent')
    const prepare = rule.prepare
    const provider = prepare.provider ?? (prepare.kind === 'fork' ? 'fork' : 'spawn')
    const subController = new AbortController()
    const controller = new AbortController()
    const onParentAbort = () => controller.abort(signal.reason)
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener('abort', onParentAbort, { once: true })
    subController.signal.addEventListener('abort', () => controller.abort(subController.signal.reason), { once: true })
    const baseName = prepare.name
    const label = baseName ?? `automation:${rule.id}`
    const policy = effectiveChildPolicy(prepare.tools)
    if (baseName) record.subagentNameSeq ??= new Map()
    let ordinal = baseName ? (record.subagentNameSeq.get(baseName) ?? 0) + 1 : 0
    let childId
    let entry
    let activation
    try {
      for (let attempt = 0; attempt < 64; attempt += 1) {
        controller.signal.throwIfAborted()
        childId = globalThis.crypto.randomUUID()
        entry = {
          policy,
          applied: false,
          enforced: false,
          disposers: [],
          keys: new Set([childId]),
          controller: subController,
        }
        childToolPolicies.set(childId, entry)
        const requestedName = baseName ? formatSubagentName(baseName, ordinal) : undefined
        try {
          activation = await subagents.startActivation({
            provider,
            label,
            name: requestedName,
            childId,
            prompt: [{ type: 'text', text: prompt }],
            parent: agent,
            signal: controller.signal,
            delivery: 'caller',
          })
          if (baseName) record.subagentNameSeq.set(baseName, ordinal)
          break
        } catch (error) {
          releaseChildToolPolicy(childId)
          if (baseName && error?.code === 'DUPLICATE_AGENT_NAME' && attempt < 63) {
            ordinal += 1
            continue
          }
          if (error?.code === 'PROVIDER_NOT_FOUND' || error?.code === 'UNSUPPORTED_CAPABILITY') {
            unavailable.add(`${rule.id}:${provider}`)
          }
          throw error
        }
      }
      let disposePromise = null
      const disposeOnce = () => {
        if (!disposePromise) {
          disposePromise = Promise.resolve(activation.dispose?.()).catch((error) => {
            log.debug(`dispose of ${provider} activation failed: ${String(error)}`)
          })
        }
        return disposePromise
      }
      let rejectAbort
      const onChildAbort = () => {
        void disposeOnce()
        rejectAbort?.(controller.signal.reason ?? new Error('aborted'))
      }
      if (controller.signal.aborted) {
        releaseChildToolPolicy(childId)
        await disposeOnce()
        controller.signal.throwIfAborted()
      }
      controller.signal.addEventListener('abort', onChildAbort, { once: true })
      try {
        if (!entry.applied && activation?.agent) {
          applyChildToolPolicy(activation.agent, entry)
        }
        if (entry.applied && !entry.enforced) {
          throw new Error('subagent toolset policy could not be enforced')
        }
        const result = await new Promise((resolve, reject) => {
          rejectAbort = reject
          Promise.resolve(activation.result).then(resolve, reject)
        })
        controller.signal.throwIfAborted()
        if (entry.applied && !entry.enforced) {
          throw new Error('subagent toolset policy could not be enforced')
        }
        if (!entry.applied) {
          log.warn(`subagent ${provider} (${label}) completed without matching a local child agent; toolset policy was not applied locally`)
        }
        if (result?.stopReason !== 'completed') return ''
        return textOfBlocks(result?.output)
      } finally {
        rejectAbort = undefined
        controller.signal.removeEventListener('abort', onChildAbort)
        releaseChildToolPolicy(childId)
        await disposeOnce()
      }
    } finally {
      signal.removeEventListener('abort', onParentAbort)
    }
  }

  /**
   * `command`: run the operator's command where the session's own shell calls
   * run, under the same sandbox, and speak only when it fails. The verdict is the
   * exit status. The command is never a template: conversation text inserted into
   * it would run as code.
   */
  async function prepareWithCommand(record, rule, externalSignal, outController) {
    const shell = ctx.get('shell')
    if (!shell) throw new Error('shell service is absent')
    const workingDirectory = ctx.get('workingDirectory')
    if (workingDirectory?.host?.(record.session)) {
      throw new Error('this session runs its commands on another host, where a check cannot run')
    }
    const { run, timeoutMs = defaultTimeoutMs(rule.prepare, rule.trigger?.kind) } = rule.prepare
    const controller = outController ?? new AbortController()
    host.addInflight(record, rule.id, controller)
    try {
      const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal
      const execution = await shell.execute(shell.resolve({
        command: run,
        workdir: workingDirectory?.get?.(record.session) ?? (record.state.cwd || record.session.header?.cwd),
        timeoutMs,
        sandboxPolicy: ctx.get('sandboxPolicy')?.resolve?.({ session: record.session }),
        signal,
      }))
      const result = await execution.result()
      signal.throwIfAborted()
      // An empty text, not null: a standing "the check failed" no longer holds.
      if (!runFailed(result)) return { text: '', reason: 'the check passed', wrapped: false }
      const verdict = result.timedOut ? `did not finish within ${Math.round((result.timeoutMs ?? timeoutMs) / 1000)} seconds`
        : result.signal ? `was killed by ${result.signal}` : `exited with code ${result.exitCode}`
      const shown = async (name, stream) => {
        const text = (stream?.text ?? '').trim()
        const end = endOf(text, CHECK_OUTPUT_BYTES)
        if (end === text && stream?.truncated !== true) return text
        // DSH saves a stream only past its own limit; below that, save it here.
        const whole = stream.spillPath ? `(The full ${name} is saved at ${stream.spillPath}.)`
          : await host.spill.notice(record, `check-${name}`, text, Buffer.byteLength(text) - Buffer.byteLength(end))
        return `${end}\n\n${whole}`
      }
      const output = [await shown('stdout', result.stdout), await shown('stderr', result.stderr)].filter(Boolean).join('\n\n')
      return {
        text: modelText([
          `The check \`${run}\` ${verdict}.${output ? ' The end of its output:' : ' It printed nothing.'}`,
          output,
          'Fix what it shows. If it fails for a reason outside this task, say so in your answer instead of working around it.',
        ].filter(Boolean).join('\n\n')),
        wrapped: false,
      }
    } finally {
      host.removeInflight(record, rule.id, controller)
    }
  }

  async function prepareWithModel(record, rule, firing, externalSignal, outController) {
    const prepare = rule.prepare
    const controller = outController ?? new AbortController()
    host.addInflight(record, rule.id, controller)
    try {
      const resolved = fields(record, rule, firing)
      const values = typeof resolved?.then === 'function' ? await resolved : resolved
      const prompt = renderTemplate(prepare.prompt, values)
      const timeoutMs = prepare.timeoutMs ?? defaultTimeoutMs(prepare, rule.trigger?.kind)
      const signals = [controller.signal, AbortSignal.timeout(timeoutMs)]
      if (externalSignal) signals.push(externalSignal)
      const signal = AbortSignal.any(signals)
      signal.throwIfAborted()
      if (prepare.kind === 'spawn' || prepare.kind === 'fork') {
        const output = await runSubagent(record, rule, prompt, signal)
        signal.throwIfAborted()
        return { text: modelText(contractBody(output)), wrapped: false }
      }
      const output = prepare.kind === 'prefix' ? await runStream(record, rule, prompt, signal)
        : prepare.kind === 'detached' ? await runDetached(record, rule, prompt, signal)
        : prepare.kind === 'warmup' ? await runWarmup(record, rule, prompt, signal, firing)
        : await runPreCompactionReview(record, rule, prompt, signal)
      signal.throwIfAborted()
      return { text: modelText(output.text), reason: output.reason, wrapped: false }
    } finally {
      host.removeInflight(record, rule.id, controller)
    }
  }

  /**
   * Produce one firing's text.
   * @returns {{text: string|null, reason?: string, wrapped: boolean} | Promise<{text: string|null, reason?: string, wrapped: boolean}>}
   *   `text: null` is a deliberate no-action; `wrapped` says the rule's own
   *   template already frames the text as a system reminder.
   */
  function prepare(record, rule, firing, externalSignal, outController) {
    const prep = rule.prepare
    if (prep.kind === 'template') {
      const render = (values) => {
        // The TEXT: marker is this plugin's convention, never part of what the
        // model reads. Only the author's template decides whether the text is
        // already a reminder; an inserted value never does.
        const text = stripTextMarker(renderTemplate(prep.template, values))
        return { text, wrapped: insideSystemReminder(stripTextMarker(prep.template)) }
      }
      const values = fields(record, rule, firing, externalSignal)
      return typeof values?.then === 'function' ? values.then(render) : render(values)
    }
    if (prep.kind === 'command') return prepareWithCommand(record, rule, externalSignal, outController)
    return prepareWithModel(record, rule, firing, externalSignal, outController)
  }

  Object.assign(host, { prepare, childToolPolicyForAgent, applyChildToolPolicy, releaseChildToolPolicy })
}
