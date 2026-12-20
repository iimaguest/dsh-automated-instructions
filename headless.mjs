// Generate a one-run overlay. No profile edits or additional dependencies.
import { fileURLToPath } from 'node:url'
import { defaultRules, normalizeConfig } from './lib/core.js'
import { PACKS } from './lib/packs.js'

function adaptRuleForHeadless(rule) {
  const copy = JSON.parse(JSON.stringify(rule))
  // Headless has no interactive approval channel: `ask` would degrade to generic
  // APPROVAL_UNAVAILABLE and discard the rule's message. Convert to `deny` so
  // the agent sees the exact reason while still failing closed.
  if (copy.action === 'ask') {
    copy.action = 'deny'
    if (copy.prepare?.kind === 'template' && typeof copy.prepare.template === 'string') {
      const base = copy.prepare.template
      copy.prepare.template = /please confirm before execution\.?/i.test(base)
        ? base.replace(/please confirm before execution\.?/i, 'Blocked in headless mode (no approval channel).')
        : `${base} (Blocked in headless mode: no approval channel.)`
    }
  }
  return copy
}

const args = new Set(process.argv.slice(2))
if (!args.size || args.has('--list')) {
  for (const pack of PACKS) {
    const tags = []
    if (pack.rules.every(r => r.trigger.kind === 'manual')) tags.push('INTERACTIVE ONLY: manual trigger.')
    if (pack.rules.some(r => r.prepare.kind !== 'template')) tags.push('COSTLY: model call; requires --allow-model.')
    if (pack.rules.some(r => r.action === 'ask')) tags.push('HEADLESS: ask rules run as deny (no approval channel).')
    if (pack.rules.some(r => r.action === 'observe')) tags.push('OBSERVE: auto-enables firing log.')
    console.log(`${pack.id} — ${pack.description}${tags.length ? ` ${tags.join(' ')}` : ''}`)
  }
} else {
  const allowModel = args.delete('--allow-model')
  const allowTool = args.delete('--allow-tool')
  let logFirings = args.delete('--log')
  const rules = defaultRules()
  for (const id of args) {
    const pack = PACKS.find(p => p.id === id)
    if (!pack) throw Error(`Unknown pack ${id}; use --list`)
    if (pack.rules.some(r => r.prepare.kind !== 'template') && !allowModel) throw Error('Extra model requests require --allow-model')
    if (pack.rules.every(r => r.trigger.kind === 'manual')) throw Error(`${id} requires an interactive /automated run command`)
    if (pack.rules.some(r => r.action === 'observe')) logFirings = true
    rules.push(...pack.rules.map(adaptRuleForHeadless))
  }
  const config = { rules, agentTool: allowTool, logFirings }
  normalizeConfig(config)
  console.log(JSON.stringify([{ insert: [{ id: 'automated-instructions', name: fileURLToPath(new URL('./index.js', import.meta.url)), config }] }], null, 2))
}
