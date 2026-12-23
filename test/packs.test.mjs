import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { PACKS } from '../lib/packs.js'
import { normalizeConfig, defaultRules } from '../lib/core.js'
import { planSettingsAction, createAutomatedSettingsTool } from '../lib/tool.js'

test('all packs compose, reapplying preserves edits, removing protects edits', () => {
  // GUI / profile normalizer accepts every rule in every pack (including operator-only `ask` rules).
  const allPackRules = PACKS.flatMap(p => p.rules)
  assert.equal(normalizeConfig({ rules: defaultRules().concat(allPackRules) }).rules.length, defaultRules().length + allPackRules.length)

  // Model tool `apply_pack` installs all non-interactive pack rules and skips operator-only `ask` rules.
  let state = { rules: defaultRules() }
  for (const {id} of PACKS) {
    state = planSettingsAction({action:'apply_pack',id},state).values
    assert.equal(planSettingsAction({action:'apply_pack',id},state).ops.length,0)
  }
  const nonAskPackRules = allPackRules.filter(r => r.action !== 'ask').length
  assert.equal(normalizeConfig(state).rules.length, defaultRules().length + nonAskPackRules)
  state.rules[2].name = 'my edit'
  for (const {id} of PACKS) state = planSettingsAction({action:'remove_pack',id},state).values
  assert.equal(state.rules.length,3)
  assert.equal(state.rules[2].name,'my edit')
})

test('read-only model catalog renders ids and cost without mutating settings', async () => {
  const tool = createAutomatedSettingsTool({defineTool:t=>t,readState:async()=>({values:{rules:[]}})})
  assert.equal(tool.host,'independent')
  const args = {action:'packs'}
  const text = tool.output.render(args,await tool.execute(args))[0].text
  for (const {id} of PACKS) assert.ok(text.includes(id))
  assert.match(text,/COSTLY/)
})

test('headless overlay keeps profile editing off, requires opt-in for paid calls, and adapts ask/observe packs cleanly', () => {
  const render = (...args) => JSON.parse(execFileSync(process.execPath,['headless.mjs',...args],{stdio:'pipe'}))[0].insert[0].config
  assert.throws(()=>render('independent-reviewer'),/--allow-model/)
  assert.throws(()=>render('final-auditor'),/interactive/)
  const config = render('--allow-model','independent-reviewer','stay-on-track','stay-on-track')
  assert.equal(config.agentTool,false)
  assert.equal(config.logFirings,false)
  assert.equal(config.rules.length,4)

  // safety-guardrails adapts interactive `ask` rules to `deny` with a clear headless reason.
  const safety = render('safety-guardrails')
  assert.equal(safety.agentTool,false)
  assert.equal(safety.rules.some(r => r.action === 'ask'), false, 'headless overlay converts ask rules to deny')
  const rmRule = safety.rules.find(r => r.id === 'pack-safety-ask-rm')
  assert.equal(rmRule.action, 'deny')
  assert.match(rmRule.prepare.template, /headless mode/i)

  // silent-audit-trail auto-enables firing log so observations are visible without a dock.
  const audit = render('--allow-model', 'silent-audit-trail')
  assert.equal(audit.logFirings, true)

  // --allow-tool explicitly opts into session-scoped automated_settings in headless.
  const withTool = render('--allow-tool', 'safety-guardrails')
  assert.equal(withTool.agentTool, true)

  // Every non-manual pack composes cleanly into a single headless overlay.
  const nonManual = PACKS.filter(p => !p.rules.every(r => r.trigger.kind === 'manual')).map(p => p.id)
  const all = render('--allow-model', ...nonManual)
  assert.equal(normalizeConfig(all).rules.length, all.rules.length)

  // silent-audit-trail turn compliance auditor includes {{extracts}} in its prompt.
  const compliance = PACKS.find(p => p.id === 'silent-audit-trail').rules.find(r => r.id === 'pack-audit-turn-compliance')
  assert.match(compliance.prepare.prompt, /\{\{extracts\}\}/)
})

test('nothing in the catalog is on by default, and packs do not guess from output text', () => {
  const shipped = new Set(defaultRules().map(rule => rule.id))
  for (const pack of PACKS) {
    for (const rule of pack.rules) {
      assert.equal(shipped.has(rule.id), false, `${rule.id} ships only in its pack`)
      assert.notEqual(rule.prepare.kind, 'command', 'a pack never brings a command to run')
      if (rule.trigger.match !== undefined) assert.equal(pack.id, 'safety-guardrails', `${rule.id} matches wording`)
    }
  }
  const key = PACKS.find(p => p.id === 'safety-guardrails').rules.find(r => r.id === 'pack-safety-block-private-key').trigger.match
  for (const type of ['', 'RSA ', 'EC ', 'DSA ', 'OPENSSH ', 'ENCRYPTED ']) assert.ok(`-----BEGIN ${type}PRIVATE KEY-----`.includes(key), type)
  assert.equal('-----BEGIN PUBLIC KEY-----'.includes(key), false)
})

test('a pack added on trial is removed like an unedited one', () => {
  const rules = planSettingsAction({ action: 'apply_pack', id: 'partial-view', trial: true }, { rules: [] }).values.rules
  assert.deepEqual(rules.map(rule => rule.trial), [true, true])
  rules[1].name = 'mine'
  assert.deepEqual(planSettingsAction({ action: 'remove_pack', id: 'partial-view' }, { rules }).values.rules.map(rule => rule.name), ['mine'])
})
