/**
 * Message and text helpers shared by the host modules.
 *
 * @module dsh-automated-instructions/lib/host/text
 */
import { SOURCE_KIND } from '../core.js'
import { createUserMessage } from './dsh.js'

const OUTPUT_CONTRACT = /\bTEXT:\s*([\s\S]*)$/i

/** Build an identified user message, using the framework helper when present. */
export function userMessage(text, source) {
  const content = [{ type: 'text', text }]
  if (typeof createUserMessage === 'function') return createUserMessage({ content, source })
  return Object.freeze({
    role: 'user',
    id: `msg-${globalThis.crypto.randomUUID()}`,
    content,
    source,
  })
}

/** Whether a message is one this plugin delivered. */
export function isOurs(message) {
  return message?.source?.kind === SOURCE_KIND
}

/** Whether text opens with a system-reminder tag. */
export function insideSystemReminder(text) {
  return /^\s*<system-reminder>/i.test(text)
}

/** Remove the `TEXT:` marker the tool and the editor put in front of bare text. */
export function stripTextMarker(text) {
  return typeof text === 'string' ? text.replace(/^\s*TEXT:\s*/i, '') : text
}

/** Extract the contract body: `TEXT: …` or nothing. `NONE` and prose deliver nothing. */
export function contractBody(text) {
  if (typeof text !== 'string') return ''
  const trimmed = text.trim()
  if (trimmed === '' || /^NONE\b/i.test(trimmed)) return ''
  const match = trimmed.match(OUTPUT_CONTRACT)
  if (match) return match[1].trim()
  // Without the marker a model answer is prose, not a contract result.
  return ''
}

/** Pretty JSON for command output. */
export function json(value) {
  return JSON.stringify(value, null, 2)
}
