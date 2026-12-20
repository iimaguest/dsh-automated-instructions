/**
 * The firing log: one JSON line per firing, in a file of its own because the
 * host log level can hide info lines. `logFirings` turns on a line for every
 * firing; an `observe` rule's note is always written, since it is that rule's
 * whole output.
 *
 * @module dsh-automated-instructions/lib/host/firing-log
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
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
