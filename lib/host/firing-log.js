/**
 * The firing log: one JSON line per firing, in a file of its own because the
 * host log level can hide info lines. `logFirings` turns on a line for every
 * firing; the note of an `observe` rule, or of a rule on trial, is always
 * written, since it is that rule's whole output.
 *
 * @module dsh-automated-instructions/lib/host/firing-log
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const MAX_FIRING_LOG_BYTES = 5 * 1024 * 1024

/** Where the firing log is written. */
export function firingLogPath() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'logs', 'automated-instructions.log')
}

let readyDir = ''
let writes = 0

/**
 * Append one entry, rotating the file at 5 MiB. Never throws: logging must
 * never break a firing.
 * @param {object} entry - JSON-serializable record.
 */
export function appendFiring(entry) {
  try {
    const file = firingLogPath()
    const dir = dirname(file)
    if (dir !== readyDir) {
      mkdirSync(dir, { recursive: true })
      readyDir = dir
      writes = 0
    }
    if (writes % 64 === 0) {
      try {
        if (statSync(file).size >= MAX_FIRING_LOG_BYTES) renameSync(file, `${file}.1`)
      } catch {
        // the file does not exist yet
      }
    }
    appendFileSync(file, `${JSON.stringify(entry)}\n`)
    writes += 1
  } catch {
    // logging must never break a firing
  }
}

/**
 * How often each rule on trial would have acted, across sessions, from the
 * firing log and the file it was last rotated to. One occurrence counts once: a
 * restart records an `always` rule again.
 * @returns {Promise<{rule: string, name: string, count: number, sessions: number, since: string, last: object}[]>}
 */
export async function readTrials() {
  const byRule = new Map()
  for (const file of [`${firingLogPath()}.1`, firingLogPath()]) {
    let text
    try {
      text = await readFile(file, 'utf8')
    } catch {
      continue // not written yet
    }
    for (const line of text.split('\n')) {
      let entry
      try {
        entry = JSON.parse(line)
      } catch {
        continue // the blank last line
      }
      if (entry?.trial !== true) continue
      const seen = byRule.get(entry.rule) ?? { rule: entry.rule, occurrences: new Set(), sessions: new Set(), since: entry.at }
      seen.name = entry.name ?? entry.rule
      seen.occurrences.add(`${entry.session}\u0000${entry.occurrence}`)
      seen.sessions.add(entry.session)
      seen.last = entry
      byRule.set(entry.rule, seen)
    }
  }
  return [...byRule.values()].map(({ occurrences, ...seen }) => ({ ...seen, count: occurrences.size, sessions: seen.sessions.size }))
}
