import { readFileSync, writeFileSync } from 'node:fs'
import { PACKS } from './lib/packs.js'
import { TRIGGER_KINDS, triggerLabel } from './lib/core.js'
import { dockView } from './lib/view.js'

// Verify the spliced helpers are completely self-contained (no closed-over module bindings).
const isolatedTriggerLabel = new Function(`return (${triggerLabel.toString()})`)()
for (const kind of TRIGGER_KINDS) isolatedTriggerLabel({ kind })
const isolatedDockView = new Function(`return (${dockView.toString()})`)()
isolatedDockView({ rules: [], maxAutoTurns: 3 }, { decisions: { order: [], byId: {} }, delivered: {}, deliveries: {}, wakes: 0 })

const file = new URL('./client.js', import.meta.url)
const source = readFileSync(file, 'utf8')
const marker = /^    (?:const PACKS = .* )?\/\/ PACKS_DATA$/m
if (!marker.test(source)) throw Error('Missing client catalog marker')
const sharedMarker = /\/\/ SHARED_CORE_START[\s\S]*?\/\/ SHARED_CORE_END/
if (!sharedMarker.test(source)) throw Error('Missing client shared-core markers')
const shared = `// SHARED_CORE_START\n    const sharedTriggerLabel = ${triggerLabel.toString()}\n    const sharedDockView = ${dockView.toString()}\n    // SHARED_CORE_END`
const next = source.replace(marker, () => `    const PACKS = ${JSON.stringify(PACKS)} // PACKS_DATA`)
  .replace(sharedMarker, () => shared)
if (process.argv.includes('--check')) {
  if (next !== source) throw Error('Run node sync-packs.mjs')
} else writeFileSync(file, next)
