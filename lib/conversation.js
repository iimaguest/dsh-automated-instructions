// Read original log entries or active-surface entries. Never stringify events.
export const views = [
  'shortConversation',
  'conversationWithTools',
  'conversationWithProgress',
  'activeShortConversation',
  'activeConversationWithTools',
  'activeConversationWithProgress',
]

const ACTIVE_BASE = {
  activeShortConversation: 'shortConversation',
  activeConversationWithTools: 'conversationWithTools',
  activeConversationWithProgress: 'conversationWithProgress',
}

function finishKind(data) {
  const stream = data?.stream ?? []
  for (let i = stream.length - 1; i >= 0; i--) {
    const entry = stream[i]
    if (entry?.type === 'chunk' && entry.chunk?.type === 'finish') return entry.chunk.reason?.kind
  }
  return data?.finishReason?.kind ?? data?.finishReason
}

function toolLabel(data) {
  const name = data.name
  if (name !== 'bash' && name !== 'pwsh' && name !== 'powershell') return name
  try {
    const args = typeof data.arguments === 'string' ? JSON.parse(data.arguments) : data.arguments
    const label = args?.description
    if (typeof label === 'string' && label.trim()) return `${name} — ${label.trim().replace(/\s+/g, ' ').slice(0, 160)}`
  } catch { /* malformed arguments: name only */ }
  return name
}

function compactionFloor(events) {
  let afterCompaction = 0
  const summarized = new Set()
  for (const event of events) {
    if (event.type === 'compaction/start') {
      summarized.delete(event.data?.compactionId ?? '')
    } else if (event.type === 'compaction/summary') {
      summarized.add(event.data?.compactionId ?? '')
    } else if (event.type === 'compaction/end') {
      const id = event.data?.compactionId ?? ''
      const hadSummary = summarized.delete(id)
      if (event.data?.error === undefined && hadSummary) {
        afterCompaction = Math.max(afterCompaction, (event.seq ?? 0) + 1)
      }
    }
  }
  return afterCompaction
}

function activeSurfaceInfo(events, surface) {
  const afterCompaction = compactionFloor(events)
  if (!(surface instanceof Set)) {
    return { minActiveSeq: afterCompaction, activeCallIds: new Set() }
  }
  let minSeq = Infinity
  const activeCallIds = new Set()
  for (const event of events) {
    if (!surface.has(event.seq)) continue
    if (event.type === 'system/message') continue
    if (event.seq < minSeq) minSeq = event.seq
    if (event.type === 'assistant/message') {
      const blocks = Array.isArray(event.data?.message?.content) ? event.data.message.content : []
      for (const block of blocks) {
        if (block?.type !== 'tool-call') continue
        const id = block.id ?? block.callId
        if (id) activeCallIds.add(id)
      }
    } else if (event.type === 'tool/result') {
      const msg = event.data?.message ?? event.data
      const id = msg?.toolCallId ?? msg?.source?.callId ?? event.data?.callId
      if (id) activeCallIds.add(id)
    }
  }
  return { minActiveSeq: Math.max(minSeq, afterCompaction), activeCallIds }
}

export function conversation(events, view, surface) {
  const activeOnly = Object.hasOwn(ACTIVE_BASE, view)
  const baseView = activeOnly ? ACTIVE_BASE[view] : view
  const { minActiveSeq, activeCallIds } = activeOnly
    ? activeSurfaceInfo(events, surface)
    : { minActiveSeq: -Infinity, activeCallIds: new Set() }
  const seenCallIds = new Set()
  const lines = []
  function add(role, text) {
    if (text) lines.push(`${role}: ${JSON.stringify(text).replaceAll('<', '\\u003c')}`)
  }
  const isActiveNode = (event) => {
    if (!activeOnly) return true
    if (surface instanceof Set) return surface.has(event.seq)
    return (event.seq ?? 0) >= minActiveSeq
  }
  for (const event of events) {
    const { type, data, surfaceOp } = event
    if (type === 'tool/call' || type === 'tool/ptc-dispatch') {
      if (baseView === 'shortConversation') continue
      const callId = type === 'tool/ptc-dispatch' ? data?.subCallId : data?.callId
      if (activeOnly) {
        if (callId && seenCallIds.has(callId)) continue
        const onSurface = surface instanceof Set && surface.has(event.seq)
        const activeCall = Boolean(
          (callId && activeCallIds.has(callId))
          || (type === 'tool/ptc-dispatch' && (activeCallIds.has(data?.rootCallId) || activeCallIds.has(data?.parentCallId))),
        )
        if (!onSurface && !activeCall && (event.seq ?? -1) < minActiveSeq) continue
      }
      if (callId) seenCallIds.add(callId)
      add('Tool', toolLabel(data))
      continue
    }
    if (surfaceOp !== undefined && surfaceOp !== 'append') continue
    if (!isActiveNode(event)) continue
    if (type === 'user/message' && data?.source?.kind === 'user') {
      const content = data.content
      const text = Array.isArray(content)
        ? content.map(b => (b && typeof b === 'object' ? (b.type === 'text' ? b.text : `[${b.type}]`) : String(b ?? ''))).join('\n')
        : typeof content === 'string' ? content : ''
      add('User', text)
    } else if (type === 'assistant/message') {
      const kind = finishKind(data)
      const final = kind === 'stop'
      const blocks = Array.isArray(data?.message?.content) ? data.message.content : []
      if (final || (baseView === 'conversationWithProgress' && kind === 'tool-calls')) {
        const text = blocks.filter(b => b && typeof b === 'object' && b.type === 'text').map(b => b.text ?? '').join('\n')
        add(final ? 'Assistant' : 'Progress', text)
      }
      if (activeOnly && baseView !== 'shortConversation') {
        for (const block of blocks) {
          if (block?.type !== 'tool-call') continue
          const id = block.id ?? block.callId
          if (id && seenCallIds.has(id)) continue
          if (id) seenCallIds.add(id)
          add('Tool', toolLabel(block))
        }
      }
    }
  }
  return lines.join('\n') || '(no matching messages yet)'
}
