/**
 * Review calls: the two return-channel tools `prefix` and `detached` reviews
 * offer, and the stream readers that turn a review into text or no action.
 * Pure: no host state.
 *
 * @module dsh-automated-instructions/lib/host/review
 */
import { isSilentContract, stripTextMarker } from './text.js'

/** Return-channel schemas only; never registered in ctx.tools or executed. */
export const REVIEW_TOOLS = [
  {
    name: 'no_action',
    description: 'Default choice. Stay silent and do not message the main agent when aligned, uncertain, already addressed, or no concrete correction is needed.',
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'Brief internal reason for not intervening (logged only, never shown to the main agent).' },
      },
      required: ['reason'],
      additionalProperties: false,
    },
  },
  {
    name: 'intervene',
    description: 'Send one concise, evidence-based message to the main agent only for a concrete, material issue requiring action now.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Concise message to deliver to the main agent.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
]

/** The review instruction appended to a rule's prompt. */
export function reviewPrompt(prompt) {
  return `${prompt}\n\nCall either no_action(reason) or intervene(text). Default to no_action when aligned, uncertain, already addressed, or merely suggesting improvements. Only call intervene for a concrete, evidenced problem requiring action now. Do not write praise or status updates in plain text; any plain-text reply without a tool call is forwarded to the main agent.`
}

/** A review's text, or null for an empty, NONE or no_action answer. */
export function cleanReviewText(raw) {
  if (typeof raw !== 'string') return null
  const text = stripTextMarker(raw.trim()).trim()
  return isSilentContract(text, { allowNoAction: true }) ? null : text
}

function joinTexts(texts) {
  return [...texts.entries()].sort((a, b) => a[0] - b[0]).map(([, value]) => value).join('\n').trim()
}

/**
 * Read a `prefix` or `detached` review stream.
 * @returns {Promise<{text: string|null, reason: string|undefined}>}
 * @throws on an incomplete finish, a malformed or unexpected call, or conflicting calls.
 */
export async function readReview(stream) {
  const calls = new Map()
  const texts = new Map()
  for await (const chunk of stream) {
    const idx = chunk.index ?? 0
    if (chunk.type === 'block-start' && chunk.blockType === 'tool-call') calls.set(idx, null)
    if (chunk.type === 'tool-call-delta') {
      const prior = calls.get(idx)
      calls.set(idx, { name: chunk.name || prior?.name, arguments: (prior?.arguments ?? '') + chunk.argumentsDelta })
    }
    if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') calls.set(idx, chunk.block)
    if (chunk.type === 'text-delta') texts.set(idx, (texts.get(idx) ?? '') + (chunk.text ?? ''))
    if (chunk.type === 'block-end' && chunk.block?.type === 'text') texts.set(idx, chunk.block.text ?? '')
    if (chunk.type !== 'finish') continue

    const kind = chunk.reason?.kind
    if (!['tool-calls', 'stop'].includes(kind)) {
      throw new Error(`Review did not finish: ${chunk.reason?.failure?.code ?? kind ?? 'unknown'}`)
    }

    // Clean stop without any tool call: forward whatever the model sent.
    if (calls.size === 0) {
      if (kind === 'tool-calls') throw new Error('Review finished with no tool calls')
      return { text: cleanReviewText(joinTexts(texts)), reason: undefined }
    }

    // One or more tool calls: validate all, never execute, never forward preamble text.
    const noActions = []
    const interventions = []
    const seen = new Set()
    let sawIntervene = false
    for (const call of calls.values()) {
      if (!call || (call.name !== 'no_action' && call.name !== 'intervene')) {
        throw new Error(`Unexpected review tool: ${call?.name ?? 'incomplete'}`)
      }
      let args
      try {
        args = typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments
      } catch {
        throw new Error(`Invalid ${call.name} JSON`)
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error(`Invalid ${call.name} schema`)
      }
      const keys = Object.keys(args)
      if (call.name === 'no_action') {
        if (keys.some(k => k !== 'reason') || (args.reason !== undefined && typeof args.reason !== 'string')) {
          throw new Error('Invalid no_action schema')
        }
        noActions.push(typeof args.reason === 'string' ? args.reason.trim() : '')
      } else {
        sawIntervene = true
        if (keys.length !== 1 || typeof args.text !== 'string') {
          throw new Error('Invalid intervene schema')
        }
        const text = cleanReviewText(args.text)
        if (text && !seen.has(text)) {
          seen.add(text)
          interventions.push(text)
        }
      }
    }
    if (noActions.length > 0 && sawIntervene) {
      throw new Error('Conflicting no_action and intervene calls')
    }
    if (noActions.length > 0) return { text: null, reason: noActions.find(Boolean) }
    if (interventions.length === 0) return { text: null, reason: undefined }
    return { text: interventions.join('\n\n'), reason: undefined }
  }
  throw new Error('Review stream ended without a finish chunk')
}

/**
 * Read a pre-compaction review stream: plain text only, NONE for on track.
 * @returns {Promise<{text: string|null, reason: string|undefined}>}
 */
export async function readPreCompactionReview(stream) {
  const texts = new Map()
  let sawToolCall = false
  for await (const chunk of stream) {
    const idx = chunk.index ?? 0
    if ((chunk.type === 'block-start' && chunk.blockType === 'tool-call')
      || chunk.type === 'tool-call-delta'
      || (chunk.type === 'block-end' && chunk.block?.type === 'tool-call')) {
      sawToolCall = true
    }
    if (chunk.type === 'text-delta') texts.set(idx, (texts.get(idx) ?? '') + (chunk.text ?? ''))
    if (chunk.type === 'block-end' && chunk.block?.type === 'text') texts.set(idx, chunk.block.text ?? '')
    if (chunk.type !== 'finish') continue
    const kind = chunk.reason?.kind
    if (kind !== 'stop') {
      throw new Error(`Pre-compaction review did not finish cleanly: ${chunk.reason?.failure?.code ?? kind ?? 'unknown'}`)
    }
    if (sawToolCall) throw new Error('Pre-compaction review attempted a tool call')
    const cleaned = cleanReviewText(joinTexts(texts))
    return cleaned ? { text: cleaned, reason: undefined } : { text: null, reason: 'post-compaction thread on track' }
  }
  throw new Error('Pre-compaction review stream ended without a finish chunk')
}

/**
 * Read an exact-prefix cache warm-up stream: captures the provider's canonical
 * `TokenUsage` so the caller can self-verify cache hits and halt on misses.
 * Allows both `stop` and `max-tokens` (since warm-up caps output to ~16 tokens).
 * @returns {Promise<{usage: object | null}>}
 */
export async function readWarmup(stream) {
  let usage = null
  for await (const chunk of stream) {
    if (chunk.type === 'usage' && chunk.usage && typeof chunk.usage === 'object') {
      usage = chunk.usage
    }
    if (chunk.type !== 'finish') continue
    const kind = chunk.reason?.kind
    if (kind !== 'stop' && kind !== 'max-tokens') {
      throw new Error(`Cache warm-up did not finish cleanly: ${chunk.reason?.failure?.code ?? kind ?? 'unknown'}`)
    }
    return { usage }
  }
  throw new Error('Cache warm-up stream ended without a finish chunk')
}
