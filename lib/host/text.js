/**
 * Message and text helpers shared by the host modules.
 *
 * @module dsh-automated-instructions/lib/host/text
 */
import { SOURCE_KIND } from '../core.js'
import { createUserMessage } from './dsh.js'

const OUTPUT_CONTRACT = /^[ \t]*(?:[-*][ \t]+)?(\*\*)?TEXT:(\*\*)?[ \t]*([\s\S]*)$/m
const SILENT_CONTRACT = /^(?:\*\*)?NONE\.?(?:\*\*)?$/i
const SILENT_REVIEW = /^(?:\*\*)?(?:NONE\.?|no_action\.?)(?:\*\*)?$/i

/** Whether a reviewer's answer explicitly signals silence (`NONE`, `NONE.`, `**NONE**`, or `no_action`). */
export function isSilentContract(text, { allowNoAction = false } = {}) {
  if (typeof text !== 'string') return true
  const trimmed = text.trim()
  if (trimmed === '') return true
  return allowNoAction ? SILENT_REVIEW.test(trimmed) : SILENT_CONTRACT.test(trimmed)
}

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

/** Extract the contract body: line-leading `TEXT: …` (optional indent/bullet/bold) or nothing. `NONE` and prose deliver nothing. */
export function contractBody(text) {
  if (typeof text !== 'string') return ''
  const trimmed = text.trim()
  if (isSilentContract(trimmed)) return ''
  const match = trimmed.match(OUTPUT_CONTRACT)
  if (!match) return ''
  let body = match[3].trim()
  if (match[1] && !match[2] && body.endsWith('**')) body = body.slice(0, -2).trim()
  if (isSilentContract(body)) return ''
  return body
}

/** Pretty JSON for command output. */
export function json(value) {
  return JSON.stringify(value, null, 2)
}
