/**
 * Placeholder values are bounded the way DSH bounds a tool result. A value
 * over the tool-result budget (`@deepseek-ai/dsh-spill-policy`'s
 * `maxInlineTokens`) keeps its head and tail inline, and its full text is
 * saved through `ctx.spillStore` with the same notice DSH appends, so the
 * agent can read the rest when it needs it.
 *
 * @module dsh-automated-instructions/lib/host/spill
 */
import { liveValue } from './config.js'
import { estimateContent, formatSpillNotice } from './dsh.js'

/** DSH's shipped tool-result budget (the base bundle's spill-policy row). */
export const DEFAULT_MAX_INLINE_TOKENS = 12_500

/** Room kept for the gap marker and the notice itself. */
const NOTICE_TOKENS = 200

/** Below this length no estimate is needed. */
const SHORT_TEXT = 2_000

/**
 * @param {object} host - shared host runtime (ctx, log).
 * @returns {{ bound(record: object, label: string, text: string): Promise<string>, notice(record: object, label: string, text: string, omitted: number): Promise<string>, budget(): number }}
 */
export function createSpill(host) {
  /** The live tool-result budget, or DSH's shipped default. */
  function budget() {
    let configured
    try {
      configured = host.ctx.get('config')?.resolveConfigByPackage?.('@deepseek-ai/dsh-spill-policy')
    } catch {
      configured = undefined
    }
    const value = liveValue(configured?.maxInlineTokens, undefined)
    return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_MAX_INLINE_TOKENS
  }

  function tokens(text) {
    if (estimateContent) {
      try {
        const counted = estimateContent([{ type: 'text', text }])
        if (Number.isFinite(counted)) return counted
      } catch {
        // fall back to the character estimate
      }
    }
    return Math.ceil(text.length / 4)
  }

  /** Save the whole of a shortened text, and say where it is, in DSH's own words. */
  async function notice(record, label, text, omitted) {
    const store = host.ctx.get('spillStore')
    const sessionId = record.session.id
    if (typeof store?.saveText === 'function') {
      try {
        const ref = await store.saveText({
          owner: { sessionId },
          source: { kind: 'session-reference', sessionId, label },
          suggestedName: `${label}.txt`,
          content: text,
        })
        return formatSpillNotice
          ? formatSpillNotice({ kind: 'exact', count: omitted }, ref)
          : `(Omitted ${omitted} bytes. Full formatted result stored at: ${ref.locator}. ${ref.retrievalHint})`
      } catch (error) {
        host.log.debug(`spill of {{${label}}} failed: ${String(error)}`)
      }
    }
    return `(Omitted ${omitted} bytes. The full text could not be saved to a file.)`
  }

  /**
   * Bound one placeholder value. Returns synchronously when the value fits the
   * inline budget, and a Promise only when spilling to `spillStore`.
   * @param {object} record - session record (owner of the spill file).
   * @param {string} label - placeholder name, used for the file name.
   * @param {string} text - rendered value.
   * @returns {string|Promise<string>} the value, or its head and tail plus a spill notice.
   */
  function bound(record, label, text) {
    if (text.length <= SHORT_TEXT) return text
    const max = budget()
    const total = tokens(text)
    if (total <= max) return text
    const keep = Math.max(0, Math.floor(text.length * Math.max(0, max - NOTICE_TOKENS) / total))
    let head = text.slice(0, Math.ceil(keep / 2))
    let tail = text.slice(text.length - Math.floor(keep / 2))
    // Cut at a line boundary when one is near, so a quoted message is whole.
    const headEnd = head.lastIndexOf('\n')
    if (headEnd > head.length / 2) head = head.slice(0, headEnd)
    const tailStart = tail.indexOf('\n')
    if (tailStart >= 0 && tailStart < tail.length / 2) tail = tail.slice(tailStart + 1)
    const omitted = Buffer.byteLength(text, 'utf8') - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8')
    return notice(record, label, text, omitted).then((note) => `${head}\n\n[...]\n\n${tail}\n\n${note}`)
  }

  return { bound, notice, budget }
}
