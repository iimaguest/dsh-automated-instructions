import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ACTIONS,
  GATE_KEY,
  SETTING_KEYS,
  TOOL_DESCRIPTION,
  TOOL_NAME,
  TOOL_PARAMETERS,
  SettingsToolError,
  composeRule,
  createAutomatedSettingsTool,
  planSessionAction,
  planSettingsAction,
  presetName,
  renderSettingsText,
  renderState,
} from '../lib/tool.js'
import { defaultRules, normalizeRule } from '../lib/core.js'

function values(overrides = {}) {
  return {
    maxAutoTurns: 3,
    logFirings: false,
    agentTool: true,
    rules: [
      {
        id: 'compact-reminder',
        name: 'Compaction reminder',
        enabled: true,
        trigger: { kind: 'compaction' },
        prepare: { kind: 'template', template: '<system-reminder>\nThe user messages.\n</system-reminder>' },
        action: 'guide',
        coalesce: { everySteps: 1 },
      },
      {
        id: 'cadence',
        name: 'Step cadence',
        enabled: false,
        trigger: { kind: 'steps' },
        prepare: { kind: 'template', template: 'TEXT: Keep going.' },
        action: 'steer',
        coalesce: { everySteps: 3 },
      },
    ],
    ...overrides,
  }
}

function fails(fn, code) {
  try {
    fn()
  } catch (error) {
    assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`)
    return error
  }
  assert.fail(`expected ${code}`)
}

// ---------------------------------------------------------------------------
// Pure planning
// ---------------------------------------------------------------------------

test('list reads without writing', () => {
  const { ops, changed, values: after } = planSettingsAction({ action: 'list' }, values())
  assert.deepEqual(ops, [])
  assert.deepEqual(changed, [])
  assert.equal(after.rules.length, 2)
  assert.equal(after.agentTool, true)
})

test('add composes a rule from flat fields and writes the whole list', () => {
  const { ops, changed } = planSettingsAction({
    action: 'add',
    name: 'Build check',
    trigger_kind: 'steps',
    text: 'Check the build.',
    rule_action: 'steer',
    every_steps: 5,
  }, values())
  assert.deepEqual(changed, ['rules'])
  const [op] = ops
  assert.equal(op.op, 'set')
  assert.deepEqual(op.path, ['rules'])
  assert.equal(op.value.length, 3)
  const added = op.value[2]
  assert.equal(added.name, 'Build check')
  assert.equal(added.trigger.kind, 'steps')
  assert.equal(added.action, 'steer')
  assert.equal(added.coalesce.everySteps, 5)
  assert.equal(added.prepare.template, 'TEXT: Check the build.')
  assert.equal(typeof added.id, 'string')
})

test('add honours the TEXT: marker and the insert index', () => {
  const { ops } = planSettingsAction({
    action: 'add',
    index: 0,
    trigger_kind: 'compaction',
    text: 'TEXT: Already marked.',
  }, values())
  const [first] = ops[0].value
  assert.equal(first.prepare.template, 'TEXT: Already marked.')
  assert.equal(ops[0].value.length, 3)
})

test('add without text or prepare is refused', () => {
  fails(() => planSettingsAction({ action: 'add', trigger_kind: 'manual' }, values()), 'AUTOMATED_SETTINGS_INVALID_RULE')
})

test('add with an unknown trigger kind is refused with the valid list', () => {
  const error = fails(
    () => planSettingsAction({ action: 'add', trigger_kind: 'turn-end', text: 'x' }, values()),
    'AUTOMATED_SETTINGS_INVALID_RULE',
  )
  assert.match(error.message, /trigger_kind/)
})

test('update merges into the existing rule and keeps its id', () => {
  const { ops } = planSettingsAction({
    action: 'update',
    id: 'cadence',
    every_steps: 9,
    rule_action: 'guide',
    enabled: true,
  }, values())
  const rules = ops[0].value
  assert.equal(rules.length, 2)
  const updated = rules[1]
  assert.equal(updated.id, 'cadence')
  assert.equal(updated.coalesce.everySteps, 9)
  assert.equal(updated.action, 'guide')
  assert.equal(updated.enabled, true)
  assert.equal(updated.prepare.template, 'TEXT: Keep going.')
})

test('remove drops one rule and keeps the rest', () => {
  const { ops } = planSettingsAction({ action: 'remove', id: 'compact-reminder' }, values())
  assert.equal(ops[0].value.length, 1)
  assert.equal(ops[0].value[0].id, 'cadence')
})

test('enable and disable flip exactly one rule', () => {
  const disabled = planSettingsAction({ action: 'disable', id: 'compact-reminder' }, values()).ops[0].value
  assert.equal(disabled[0].enabled, false)
  const enabled = planSettingsAction({ action: 'enable', id: 'cadence' }, values()).ops[0].value
  assert.equal(enabled[1].enabled, true)
})

test('move reorders by index and clamps the destination', () => {
  const { ops } = planSettingsAction({ action: 'move', id: 'compact-reminder', index: 1 }, values())
  assert.deepEqual(ops[0].value.map((rule) => rule.id), ['cadence', 'compact-reminder'])
  const clamped = planSettingsAction({ action: 'move', id: 'cadence', index: 99 }, values())
  assert.deepEqual(clamped.ops[0].value.map((rule) => rule.id), ['compact-reminder', 'cadence'])
})

test('set writes only the requested knob', () => {
  const budget = planSettingsAction({ action: 'set', key: 'maxAutoTurns', value: 0 }, values())
  assert.deepEqual(budget.ops, [{ op: 'set', path: ['maxAutoTurns'], value: 0 }])
  assert.deepEqual(budget.changed, ['maxAutoTurns'])
  assert.equal(budget.values.maxAutoTurns, 0)
  const logging = planSettingsAction({ action: 'set', key: 'logFirings', value: true }, values())
  assert.deepEqual(logging.ops, [{ op: 'set', path: ['logFirings'], value: true }])
})

test('set validates the value type', () => {
  fails(() => planSettingsAction({ action: 'set', key: 'maxAutoTurns', value: -1 }, values()), 'AUTOMATED_SETTINGS_INVALID_ARGS')
  fails(() => planSettingsAction({ action: 'set', key: 'maxAutoTurns', value: 1.5 }, values()), 'AUTOMATED_SETTINGS_INVALID_ARGS')
  fails(() => planSettingsAction({ action: 'set', key: 'logFirings', value: 'yes' }, values()), 'AUTOMATED_SETTINGS_INVALID_ARGS')
})

test('the tool cannot change its own gate', () => {
  fails(() => planSettingsAction({ action: 'set', key: GATE_KEY, value: false }, values()), 'AUTOMATED_SETTINGS_GATE')
  fails(() => planSettingsAction({ action: 'reset', keys: [GATE_KEY] }, values()), 'AUTOMATED_SETTINGS_GATE')
  assert.equal(SETTING_KEYS.includes(GATE_KEY), false)
  assert.equal(TOOL_PARAMETERS.key.enum.includes(GATE_KEY), false)
  assert.equal(TOOL_PARAMETERS.keys.items.enum.includes(GATE_KEY), false)
})

test('reset unsets every default key, or just the requested ones', () => {
  const all = planSettingsAction({ action: 'reset' }, values())
  assert.deepEqual(all.ops, [
    { op: 'unset', path: ['rules'] },
    { op: 'unset', path: ['maxAutoTurns'] },
    { op: 'unset', path: ['logFirings'] },
  ])
  const rulesOnly = planSettingsAction({ action: 'reset', keys: ['rules'] }, values())
  assert.deepEqual(rulesOnly.ops, [{ op: 'unset', path: ['rules'] }])
})

test('unknown ids and duplicate ids are refused', () => {
  fails(() => planSettingsAction({ action: 'remove', id: 'nope' }, values()), 'AUTOMATED_SETTINGS_UNKNOWN_RULE')
  fails(() => planSettingsAction({ action: 'remove' }, values()), 'AUTOMATED_SETTINGS_INVALID_ARGS')
  fails(
    () => planSettingsAction({ action: 'add', id: 'cadence', trigger_kind: 'manual', text: 'x' }, values()),
    'AUTOMATED_SETTINGS_INVALID_RULE',
  )
})

test('an unknown action lists the accepted ones', () => {
  const error = fails(() => planSettingsAction({ action: 'delete' }, values()), 'AUTOMATED_SETTINGS_INVALID_ACTION')
  assert.match(error.message, /list, add, update/)
  assert.deepEqual([...ACTIONS], ['list', 'add', 'update', 'remove', 'enable', 'disable', 'move', 'set', 'reset', 'packs', 'apply_pack', 'remove_pack'])
})

// ---------------------------------------------------------------------------
// Composition helpers
// ---------------------------------------------------------------------------

test('composeRule accepts a complete rule object and rejects raw switch actions on validation', () => {
  const rule = composeRule(undefined, {
    rule: {
      id: 'hand-written',
      name: 'Hand written',
      trigger: { kind: 'clock' },
      prepare: { kind: 'template', template: 'TEXT: tick' },
      action: 'stand',
    },
  }, [])
  assert.equal(rule.id, 'hand-written')
  assert.equal(presetName(rule.action), 'stand')

  fails(() => planSettingsAction({
    action: 'add',
    rule: {
      id: 'raw-switch',
      trigger: { kind: 'clock' },
      prepare: { kind: 'template', template: 'TEXT: tick' },
      action: { start: 'soft', text: 'soft', injection: 'soft' },
    },
  }, values()), 'AUTOMATED_SETTINGS_INVALID_RULE')
})

test('presetName validates canonical action names and rejects raw objects', () => {
  assert.equal(presetName('guide'), 'guide')
  assert.equal(presetName('stand'), 'stand')
  assert.equal(presetName({ start: 'soft', text: 'soft', injection: 'hard' }), undefined)
  assert.equal(presetName({ kind: 'observe' }), undefined)
  assert.equal(presetName(undefined), undefined)
})

test('renderState hides nothing that decides behaviour', () => {
  const state = renderState(values())
  assert.deepEqual(state.settings, { maxAutoTurns: 3, logFirings: false, agentTool: true })
  assert.equal(state.rules.length, 2)
  assert.equal(state.rules[0].id, 'compact-reminder')
  assert.equal(state.rules[0].action, 'guide')
  assert.equal(state.rules[1].every_steps, 3)
  assert.equal(state.rules[0].text, 'The user messages.')
})

// ---------------------------------------------------------------------------
// Tool definition and execution
// ---------------------------------------------------------------------------

function harness(overrides = {}) {
  const calls = []
  let current = values(overrides.values)
  const tool = createAutomatedSettingsTool({
    defineTool: (spec) => spec,
    makeError: (message, code) => Object.assign(new Error(message), { code }),
    readState: async () => ({ values: current, revision: 7 }),
    mutate: async (ops, revision) => {
      calls.push({ ops, revision })
      if (overrides.mutate) return overrides.mutate(ops, revision)
      current = applyOps(current, ops)
    },
    isEnabled: () => overrides.enabled !== false,
  })
  return { tool, calls, current: () => current }
}

function applyOps(state, ops) {
  const next = { ...state }
  for (const op of ops) {
    if (op.op === 'set') next[op.path[0]] = op.value
    else delete next[op.path[0]]
  }
  return next
}

test('the definition is one tool with an action parameter', () => {
  const { tool } = harness()
  assert.equal(tool.name, TOOL_NAME)
  assert.equal(tool.name, 'automated_settings')
  assert.match(TOOL_DESCRIPTION, /default rule list/)
  // The definition carries the author parameter spec; defineTool compiles it.
  assert.equal(tool.parameters.action.type, 'string')
  assert.equal(tool.parameters.action.required, true)
  assert.deepEqual(tool.parameters.action.enum, [...ACTIONS])
  assert.equal(tool.parameters.action.description.length > 20, true)
  assert.ok(tool.output.schema)
  assert.equal(typeof tool.output.render, 'function')
  assert.equal(tool.presentCall({ action: 'add' }).card, 'generic')
})

test('list executes without writing', async () => {
  const { tool, calls } = harness()
  const result = await tool.execute({ action: 'list' }, {})
  assert.equal(result.ok, true)
  assert.deepEqual(result.changed, [])
  assert.equal(result.rules.length, 2)
  assert.equal(result.settings.agentTool, true)
  assert.deepEqual(calls, [])
})

test('add executes one write with the current revision', async () => {
  const { tool, calls, current } = harness()
  const result = await tool.execute({
    action: 'add',
    name: 'Nightly',
    trigger_kind: 'manual',
    text: 'Do the thing.',
  }, {})
  assert.equal(calls.length, 1)
  assert.equal(calls[0].revision, 7)
  assert.deepEqual(calls[0].ops[0].path, ['rules'])
  assert.equal(current().rules.length, 3)
  assert.equal(result.rules.length, 3)
  assert.equal(result.changed[0], 'rules')
  assert.match(result.note, /Applied immediately/)
})

test('set executes one write for the named key', async () => {
  const { tool, calls, current } = harness()
  await tool.execute({ action: 'set', key: 'maxAutoTurns', value: 2 }, {})
  assert.deepEqual(calls[0].ops, [{ op: 'set', path: ['maxAutoTurns'], value: 2 }])
  assert.equal(current().maxAutoTurns, 2)
})

test('a disabled tool refuses even if it is somehow called', async () => {
  const { tool } = harness({ enabled: false })
  await assert.rejects(tool.execute({ action: 'list' }, {}), (error) => {
    assert.equal(error.code, 'AUTOMATED_SETTINGS_DISABLED')
    return true
  })
})

test('a subagent cannot change deployment settings', async () => {
  const { tool } = harness()
  const exec = { agent: { session: { header: { origin: 'subagent' } } } }
  await assert.rejects(tool.execute({ action: 'set', key: 'maxAutoTurns', value: 1 }, exec), (error) => {
    assert.equal(error.code, 'AUTOMATED_SETTINGS_SUBAGENT')
    return true
  })
})

test('a concurrent edit surfaces as a conflict, not a silent overwrite', async () => {
  const { tool } = harness({
    mutate: async () => {
      throw Object.assign(new Error('revision 8 is newer than 7'), { code: 'SETTINGS_REVISION_CONFLICT' })
    },
  })
  await assert.rejects(tool.execute({ action: 'remove', id: 'cadence' }, {}), (error) => {
    assert.equal(error.code, 'AUTOMATED_SETTINGS_CONFLICT')
    return true
  })
})

test('a plan failure keeps the stable tool code', async () => {
  const { tool, calls } = harness()
  await assert.rejects(tool.execute({ action: 'set', key: GATE_KEY, value: false }, {}), (error) => {
    assert.equal(error.code, 'AUTOMATED_SETTINGS_GATE')
    return true
  })
  assert.deepEqual(calls, [])
})

test('the rendered text states the state and the effect', async () => {
  const { tool } = harness()
  const result = await tool.execute({ action: 'disable', id: 'cadence' }, {})
  const [block] = tool.output.render({}, result)
  assert.equal(block.type, 'text')
  assert.match(block.text, /wrote rules/)
  assert.match(block.text, /maxAutoTurns=3 logFirings=false agentTool=true/)
  assert.match(block.text, /compact-reminder \[on\] After the conversation is summarized → Leave a note \(guide\)/)
  assert.match(block.text, /cadence \[off\] Every step → Steer at next step \(steer\) · at most 1\/3 steps/)
  assert.match(block.text, /Applied immediately/)
})

test('reset restores the shipped defaults through unset ops', async () => {
  const { tool, calls, current } = harness()
  await tool.execute({ action: 'reset', keys: ['rules'] }, {})
  assert.deepEqual(calls[0].ops, [{ op: 'unset', path: ['rules'] }])
  assert.equal('rules' in current(), false)
})

test('the shipped defaults stay valid rules for the tool', () => {
  const shipped = defaultRules()
  for (const [index, rule] of shipped.entries()) {
    const composed = composeRule(undefined, { rule }, [])
    const planned = planSettingsAction({ action: 'add', rule: composed, index }, { rules: [] })
    assert.equal(planned.ops[0].value[0].id, rule.id)
  }
})

test('SettingsToolError carries its code', () => {
  const error = new SettingsToolError('nope', 'X')
  assert.equal(error.code, 'X')
  assert.equal(error.name, 'SettingsToolError')
})

test('editing reviewer prompts preserves preparer type and exposes previews', async () => {
  for (const kind of ['prefix','detached','fork','spawn']) {
    const add = planSettingsAction({action:'add',id:'review',prepare:{kind},text:'Compare results.'},values())
    const edit = planSettingsAction({action:'update',id:'review',text:'Check claims.'},add.values)
    const rule = edit.values.rules.at(-1)
    assert.deepEqual(rule.prepare,{kind,prompt:'Check claims.'})
    assert.equal(renderState(edit.values).rules.at(-1).text,'Check claims.')
    const asTemplate = planSettingsAction({action:'update',id:'review',prepare:{kind:'template'},text:'Remember.'},edit.values)
    assert.deepEqual(asTemplate.values.rules.at(-1).prepare,{kind:'template',template:'TEXT: Remember.'})
  }
  fails(()=>planSettingsAction({action:'add',text:' '},values()),'AUTOMATED_SETTINGS_INVALID_RULE')
  fails(()=>planSettingsAction({action:'add',trigger_kind:'subagent',prepare:{kind:'fork',prompt:'review'}},values()),'AUTOMATED_SETTINGS_INVALID_RULE')
  const silent = planSettingsAction({action:'add',id:'narrate',trigger_kind:'silent-tools',trigger:{every:5},text:'Explain progress.'},values())
  assert.deepEqual(silent.values.rules.at(-1).trigger,{kind:'silent-tools',every:5})
  const pre = planSettingsAction({action:'add',id:'prep',trigger_kind:'pre-compaction',trigger:{percent:95},text:'Wrap up.'},values())
  assert.deepEqual(pre.values.rules.at(-1).trigger,{kind:'pre-compaction',percent:95})
  const drift = planSettingsAction({
    action:'add', id:'drift', trigger_kind:'post-compaction', trigger:{afterSteps:10,maxAgeMinutes:5},
    prepare:{kind:'pre-compaction'}, text:'Advise on drift.',
  },values())
  assert.deepEqual(drift.values.rules.at(-1).trigger,{kind:'post-compaction',afterSteps:10,maxAgeMinutes:5})
  assert.equal(drift.values.rules.at(-1).prepare.kind,'pre-compaction')
  const proactive = planSettingsAction({
    action:'add', id:'proactive', trigger_kind:'turn-stop', trigger:{minPercent:60,minSteps:4},
    rule_action:'compact', text:'Check compaction candidate.',
  },values())
  assert.deepEqual(proactive.values.rules.at(-1).trigger,{kind:'turn-stop',minPercent:60,minSteps:4})
  assert.equal(presetName(proactive.values.rules.at(-1).action),'compact')
  const obs = planSettingsAction({
    action:'add', id:'obs', trigger_kind:'steps', trigger:{every:5},
    rule_action:'observe', text:'Note progress.',
  },values())
  assert.equal(presetName(obs.values.rules.at(-1).action),'observe')
  const stopping = planSettingsAction({
    action:'add', id:'gate', trigger_kind:'turn-stopping', trigger:{maxPerTurn:2,minSteps:1},
    rule_action:'steer', text:'Check before finishing.',
  },values())
  assert.deepEqual(stopping.values.rules.at(-1).trigger,{kind:'turn-stopping',maxPerTurn:2,minSteps:1})
  const roFork = planSettingsAction({
    action:'add', id:'ro-fork', trigger_kind:'manual',
    prepare:{kind:'fork'}, prepare_tools:'readonly', text:'Verify claims.',
  },values())
  assert.equal(roFork.values.rules.at(-1).prepare.tools,'readonly')
  const renderedRo = renderState(roFork.values).rules.at(-1)
  assert.equal(renderedRo.prepare_tools,'readonly')
  assert.match(renderSettingsText({action:'list',changed:[],...renderState(roFork.values)}),/fork tools=readonly/)
  const inheritAgain = planSettingsAction({
    action:'update', id:'ro-fork', prepare_tools:'inherit',
  },roFork.values)
  assert.equal(inheritAgain.values.rules.at(-1).prepare.tools,undefined)
  assert.equal(renderState(inheritAgain.values).rules.at(-1).prepare_tools,undefined)
  fails(()=>planSettingsAction({
    action:'add', id:'bad-tools', trigger_kind:'manual',
    prepare:{kind:'detached',tools:'readonly'}, text:'Nope.',
  },values()),'AUTOMATED_SETTINGS_INVALID_RULE')
  const preDeny = planSettingsAction({
    action:'add', id:'deny-rm', trigger_kind:'tool-pre', trigger:{name:'bash',match:'rm -rf'},
    rule_action:'deny', text:'Do not run rm -rf.',
  },values())
  assert.equal(presetName(preDeny.values.rules.at(-1).action),'deny')
  const postBlock = planSettingsAction({
    action:'add', id:'block-secret', trigger_kind:'tool-post', trigger:{name:'bash',match:'SECRET'},
    rule_action:'block', text:'Redacted.',
  },values())
  assert.equal(presetName(postBlock.values.rules.at(-1).action),'block')
  assert.match(renderSettingsText({action:'list',changed:[],...renderState(preDeny.values)}),/Before bash runs matching "rm -rf" → Deny tool call \(deny\) · hard gate, every call/)
  // Tool execute feedback warns model about non-coalescing hard gates.
  let stored = values()
  const tool = createAutomatedSettingsTool({
    defineTool: (d) => d,
    makeError: (m, c) => Object.assign(new Error(m), { code: c }),
    readState: async () => ({ values: stored, revision: 1 }),
    mutate: async (ops) => { for (const op of ops) if (op.op === 'set') stored = { ...stored, [op.path[0]]: op.value } },
    isEnabled: () => true,
  })
  const addedGate = await tool.execute({
    action: 'add', id: 'g1', trigger_kind: 'tool-pre', trigger: { name: 'bash', match: 'rm -rf' },
    rule_action: 'deny', every_steps: 5, text: 'No rm -rf.',
  }, {})
  assert.match(addedGate.note, /Hard gate \(deny\/ask\/block\)/)
  assert.match(addedGate.note, /every_steps does not throttle hard gates/)
  fails(()=>planSettingsAction({
    action:'add', id:'bad-deny', trigger_kind:'steps',
    rule_action:'deny', text:'Wrong trigger.',
  },values()),'AUTOMATED_SETTINGS_INVALID_RULE')
  fails(()=>planSettingsAction({ action:'set', key:'maxAutoTurns', value:50000 }, values()), 'AUTOMATED_SETTINGS_INVALID_ARGS')
  fails(()=>planSettingsAction({ action:'add', id:'bad-every', trigger_kind:'steps', every_steps:500000, text:'Hi' }, values()), 'AUTOMATED_SETTINGS_INVALID_RULE')
})

test('scope defaults to session inside a live session, isolates profile defaults, and reports dock overrides on profile writes', async () => {
  let profile = values()
  const profileWrites = []
  const sessionOps = []
  let sessionRules = values().rules.map(r => ({ ...r }))
  let overrides = ['compact-reminder']

  const tool = createAutomatedSettingsTool({
    defineTool: (d) => d,
    makeError: (m, c) => Object.assign(new Error(m), { code: c }),
    readState: async () => ({ values: profile, revision: 4 }),
    mutate: async (ops, revision) => {
      profileWrites.push({ ops, revision })
      for (const op of ops) {
        if (op.op === 'set') profile = { ...profile, [op.path[0]]: op.value }
      }
    },
    isEnabled: () => true,
    sessionScope: async () => ({
      read: async () => ({ values: { ...profile, rules: sessionRules }, overrides }),
      apply: async (ops) => {
        for (const op of ops) {
          sessionOps.push(op)
          if (op.verb === 'add') sessionRules = [...sessionRules, JSON.parse(op.line)]
          if (op.verb === 'disable') sessionRules = sessionRules.map(r => r.id === op.target ? { ...r, enabled: false } : r)
          if (op.verb === 'remove') sessionRules = sessionRules.filter(r => r.id !== op.target)
          if (op.verb === 'reset') { sessionRules = profile.rules.map(r => ({ ...r })); overrides = [] }
        }
      },
      overridesFor: (ids) => ids ? overrides.filter(id => ids.includes(id)) : [...overrides],
    }),
  })

  // 1) Default scope inside live session is 'session' (zero profile writes!)
  const added = await tool.execute({
    action: 'add', id: 'sess-only', trigger_kind: 'turns', trigger: { every: 2 },
    rule_action: 'guide', text: 'Check tests.',
  }, { agent: { id: 'a1' } })
  assert.equal(added.scope, 'session')
  assert.equal(profileWrites.length, 0, 'session-scoped add must not touch profile defaults')
  assert.equal(sessionOps.length, 1)
  assert.equal(sessionOps[0].verb, 'add')
  assert.match(added.note, /this session only/)
  assert.deepEqual(tool.output.presentationMeta({}, added), { decisions: added.decisions })
  assert.equal(added.decisions.length, 1)
  assert.equal(added.decisions[0].verb, 'add')

  // 2) set and move refuse scope: 'session' clearly
  await assert.rejects(
    tool.execute({ action: 'set', scope: 'session', key: 'maxAutoTurns', value: 5 }, { agent: { id: 'a1' } }),
    (err) => err.code === 'AUTOMATED_SETTINGS_INVALID_ARGS',
  )
  await assert.rejects(
    tool.execute({ action: 'move', scope: 'session', id: 'cadence', index: 0 }, { agent: { id: 'a1' } }),
    (err) => err.code === 'AUTOMATED_SETTINGS_INVALID_ARGS',
  )

  // 3) Explicit scope: 'profile' writes profile defaults AND warns when a session override shadows the edited rule
  const profEdit = await tool.execute({
    action: 'disable', scope: 'profile', id: 'compact-reminder',
  }, { agent: { id: 'a1' } })
  assert.equal(profEdit.scope, 'profile')
  assert.equal(profileWrites.length, 1)
  assert.deepEqual(tool.output.presentationMeta({}, profEdit), {})
  assert.match(profEdit.note, /Session overrides active in this session for: compact-reminder/)

  // 4) Default reset in session scope resets ONLY session overrides, never profile defaults
  const resetSess = await tool.execute({ action: 'reset' }, { agent: { id: 'a1' } })
  assert.equal(resetSess.scope, 'session')
  assert.equal(profileWrites.length, 1, 'session reset never unsets profile defaults')
  assert.equal(sessionOps.at(-1).verb, 'reset')
})

test('tool-only operator-non-disturbance guardrails block model-authored ask prompts without impeding GUI', () => {
  const withDisabledAsk = values({
    rules: [
      ...values().rules,
      {
        id: 'op-ask', name: 'Operator ask', enabled: false,
        trigger: { kind: 'tool-pre', name: 'bash', match: 'rm -rf' },
        prepare: { kind: 'template', template: 'TEXT: Confirm rm -rf?' },
        action: 'ask',
        coalesce: { everySteps: 1 },
      },
    ],
  })

  // 1) Cannot create a new `ask` rule via tool
  fails(() => planSettingsAction({
    action: 'add', id: 'new-ask', trigger_kind: 'tool-pre', trigger: { name: 'bash', match: 'sudo' },
    rule_action: 'ask', text: 'Confirm sudo?',
  }, values()), 'AUTOMATED_SETTINGS_OPERATOR_ONLY')

  // 2) Cannot switch an existing non-ask rule to `ask`
  fails(() => planSettingsAction({
    action: 'update', id: 'cadence', trigger_kind: 'tool-pre', trigger: { name: 'bash', match: 'sudo' },
    rule_action: 'ask',
  }, values()), 'AUTOMATED_SETTINGS_OPERATOR_ONLY')

  // 3) Cannot enable a disabled operator `ask` rule
  fails(() => planSettingsAction({ action: 'enable', id: 'op-ask' }, withDisabledAsk), 'AUTOMATED_SETTINGS_OPERATOR_ONLY')

  // 4) Cannot widen an existing operator `ask` rule by removing its filter
  const withEnabledAsk = values({
    rules: [{ ...withDisabledAsk.rules[2], enabled: true }],
  })
  fails(() => planSettingsAction({
    action: 'update', id: 'op-ask',
    rule: { ...withEnabledAsk.rules[0], trigger: { kind: 'tool-pre', name: 'bash' } },
  }, withEnabledAsk), 'AUTOMATED_SETTINGS_OPERATOR_ONLY')
  // Narrowing or editing prose on an existing operator `ask` rule IS allowed
  const editedAsk = planSettingsAction({
    action: 'update', id: 'op-ask', text: 'Please confirm rm -rf carefully.',
  }, withEnabledAsk)
  assert.equal(editedAsk.values.rules[0].action, 'ask')

  // 5) apply_pack('safety-guardrails') installs non-ask rules and skips ask rules with a clear note
  const applied = planSettingsAction({ action: 'apply_pack', id: 'safety-guardrails' }, values())
  const addedIds = applied.values.rules.map(r => r.id)
  assert.ok(!addedIds.includes('pack-safety-deny-force-push'))
  assert.ok(addedIds.includes('pack-safety-block-private-key'))
  assert.ok(!addedIds.includes('pack-safety-ask-rm'))
  assert.match(applied.notes.join(' '), /Skipped interactive "ask" rule\(s\) from safety-guardrails/)

  // 6) Cannot allow ask_user_question inside automated subagent preparers (even with whitespace)
  fails(() => planSettingsAction({
    action: 'add', id: 'sub-ask', trigger_kind: 'turn-stopping',
    prepare: { kind: 'spawn', prompt: 'Check', tools: { allow: ['read', 'ask_user_question'] } },
    rule_action: 'steer',
  }, values()), 'AUTOMATED_SETTINGS_OPERATOR_ONLY')
  fails(() => planSettingsAction({
    action: 'add', id: 'sub-ask-space', trigger_kind: 'turn-stopping',
    prepare: { kind: 'spawn', prompt: 'Check', tools: { allow: ['read', ' ask_user_question '] } },
    rule_action: 'steer',
  }, values()), 'AUTOMATED_SETTINGS_OPERATOR_ONLY')
})

test('tool-only provable-deadlock refusals, smart live-seam defaults, and preflight notes', () => {
  // 1) Unconditional static tool-pre deny and tool-post block refused
  fails(() => planSettingsAction({
    action: 'add', id: 'deny-all', trigger_kind: 'tool-pre', rule_action: 'deny', text: 'No tools.',
  }, values()), 'AUTOMATED_SETTINGS_STALEMATE')
  fails(() => planSettingsAction({
    action: 'add', id: 'block-all', trigger_kind: 'tool-post', rule_action: 'block', text: 'No output.',
  }, values()), 'AUTOMATED_SETTINGS_STALEMATE')
  // Model-backed unfiltered tool-pre deny IS allowed (model can call no_action)
  const modelGate = planSettingsAction({
    action: 'add', id: 'model-gate', trigger_kind: 'tool-pre',
    prepare: { kind: 'detached', prompt: 'Inspect {{toolName}} {{toolArgs}}' },
    rule_action: 'deny',
  }, values())
  assert.equal(modelGate.values.rules.at(-1).action, 'deny')

  // 2) post-compaction + prefix guaranteed failure refused
  fails(() => planSettingsAction({
    action: 'add', id: 'bad-pc', trigger_kind: 'post-compaction',
    prepare: { kind: 'prefix', prompt: 'Check drift' }, rule_action: 'guide',
  }, values()), 'AUTOMATED_SETTINGS_STALEMATE')

  // 3) Static steps:1 + every_steps:1 + guide/steer infinite turn loop refused
  fails(() => planSettingsAction({
    action: 'add', id: 'inf-step', trigger_kind: 'steps', trigger: { every: 1 },
    every_steps: 1, rule_action: 'guide', text: 'Keep looping.',
  }, values()), 'AUTOMATED_SETTINGS_STALEMATE')
  // steps:1 with observe or every_steps:2 IS allowed
  const okStep = planSettingsAction({
    action: 'add', id: 'ok-step', trigger_kind: 'steps', trigger: { every: 1 },
    every_steps: 2, rule_action: 'guide', text: 'Check.',
  }, values())
  assert.equal(okStep.values.rules.at(-1).coalesce.everySteps, 2)

  // 4) maxAutoTurns:0 + static every-turn steer refused in both directions
  const withTurnSteer = planSettingsAction({
    action: 'add', id: 'turn-steer', trigger_kind: 'turns', trigger: { every: 1 },
    rule_action: 'steer', text: 'Keep waking.',
  }, values()).values
  fails(() => planSettingsAction({ action: 'set', key: 'maxAutoTurns', value: 0 }, withTurnSteer), 'AUTOMATED_SETTINGS_STALEMATE')
  fails(() => planSettingsAction({
    action: 'add', id: 'turn-steer', trigger_kind: 'turns', trigger: { every: 1 },
    rule_action: 'steer', text: 'Keep waking.',
  }, values({ maxAutoTurns: 0 })), 'AUTOMATED_SETTINGS_STALEMATE')

  // 5) Smart default: live-seam fork defaults to tools='readonly' + warns about completed-turn inheritance
  const liveFork = planSettingsAction({
    action: 'add', id: 'ts-fork', trigger_kind: 'turn-stopping',
    prepare: { kind: 'fork', prompt: 'Verify everything is done.' },
    rule_action: 'steer',
  }, values())
  assert.equal(liveFork.values.rules.at(-1).prepare.tools, 'readonly', 'live-seam fork defaults to readonly')
  assert.match(liveFork.notes.join(' '), /Defaulted prepare\.tools to "readonly"/)
  assert.match(liveFork.notes.join(' '), /fork inherits only completed turns/)

  // Explicit prepare_tools='inherit' is NOT blocked — allowed with a crisp advisory note
  const explicitInherit = planSettingsAction({
    action: 'add', id: 'ts-fork-inh', trigger_kind: 'turn-stopping',
    prepare: { kind: 'fork', prompt: 'Verify {{activeConversationWithProgress}}' },
    prepare_tools: 'inherit', rule_action: 'steer',
  }, values())
  assert.equal(explicitInherit.values.rules.at(-1).prepare.tools, undefined)
  assert.match(explicitInherit.notes.join(' '), /prepare\.tools="inherit"/)

  // 6) Dynamic stand placeholder produces a non-blocking advisory note
  const dynStand = planSettingsAction({
    action: 'add', id: 'dyn-stand', trigger_kind: 'steps', trigger: { every: 5 },
    rule_action: 'stand', text: 'Current step is {{step}} at {{now}}.',
  }, values())
  assert.match(dynStand.notes.join(' '), /dynamic placeholders/)

  // 7) tool-post + onlyErrors on non-block actions suggests tool-result; block stays quiet
  const postErrObserve = planSettingsAction({
    action: 'add', id: 'post-err-obs', trigger_kind: 'tool-post', trigger: { onlyErrors: true },
    rule_action: 'observe', text: 'Failed {{toolName}}.',
  }, values())
  assert.match(postErrObserve.notes.join(' '), /prefer trigger_kind="tool-result"/)
  const postErrBlock = planSettingsAction({
    action: 'add', id: 'post-err-blk', trigger_kind: 'tool-post', trigger: { onlyErrors: true },
    rule_action: 'block', text: 'Rewritten error.',
  }, values())
  assert.doesNotMatch(postErrBlock.notes.join(' '), /prefer trigger_kind="tool-result"/)
})

test('tool guardrails close ask widening, turn-reasons/step-tools loops, scope-split stalemate, session reset keys, and normalized remove_pack', async () => {
  // 1) Widening or shifting an existing `ask` rule by changing tool name or broadening match is refused.
  const withAsk = values({
    rules: [{
      id: 'op-ask', name: 'Operator ask', enabled: true,
      trigger: { kind: 'tool-pre', name: 'bash', match: 'rm -rf' },
      prepare: { kind: 'template', template: 'TEXT: Confirm rm -rf?' },
      action: 'ask',
      coalesce: { everySteps: 1 },
    }],
  })
  fails(() => planSettingsAction({
    action: 'update', id: 'op-ask',
    trigger: { kind: 'tool-pre', name: 'read', match: 'rm -rf' },
  }, withAsk), 'AUTOMATED_SETTINGS_OPERATOR_ONLY')
  fails(() => planSettingsAction({
    action: 'update', id: 'op-ask',
    trigger: { kind: 'tool-pre', name: 'bash', match: '/' },
  }, withAsk), 'AUTOMATED_SETTINGS_OPERATOR_ONLY')
  // Narrowing the match filter remains allowed.
  const narrowed = planSettingsAction({
    action: 'update', id: 'op-ask',
    trigger: { kind: 'tool-pre', name: 'bash', match: 'rm -rf /' },
  }, withAsk)
  assert.equal(narrowed.values.rules[0].trigger.match, 'rm -rf /')

  // 2) turn-reasons:['completed'] + steer + maxAutoTurns:0 refused in both directions.
  const withCompletedSteer = planSettingsAction({
    action: 'add', id: 'comp-steer', trigger_kind: 'turn-reasons',
    trigger: { reasons: ['completed'] }, rule_action: 'steer', text: 'Keep going.',
  }, values()).values
  fails(() => planSettingsAction({ action: 'set', key: 'maxAutoTurns', value: 0 }, withCompletedSteer), 'AUTOMATED_SETTINGS_STALEMATE')
  fails(() => planSettingsAction({
    action: 'add', id: 'comp-steer2', trigger_kind: 'turn-reasons',
    trigger: { reasons: ['completed'] }, rule_action: 'steer', text: 'Keep going.',
  }, values({ maxAutoTurns: 0 })), 'AUTOMATED_SETTINGS_STALEMATE')

  // 3) step-tools atLeast:0 / atMost:0 static guide/steer with every_steps:1 refused.
  fails(() => planSettingsAction({
    action: 'add', id: 'st-min0', trigger_kind: 'step-tools',
    trigger: { atLeast: 0 }, rule_action: 'guide', text: 'Loop forever.',
  }, values()), 'AUTOMATED_SETTINGS_STALEMATE')
  fails(() => planSettingsAction({
    action: 'add', id: 'st-max0', trigger_kind: 'step-tools',
    trigger: { atMost: 0 }, rule_action: 'steer', text: 'Loop on text.',
  }, values()), 'AUTOMATED_SETTINGS_STALEMATE')
  const validStepTools = planSettingsAction({
    action: 'add', id: 'st-min5', trigger_kind: 'step-tools',
    trigger: { atLeast: 5 }, rule_action: 'guide', text: 'Big step.',
  }, values())
  assert.equal(validStepTools.values.rules.at(-1).trigger.atLeast, 5)

  // 4) Scope-split stalemate: adding turns:1 steer in session scope blocks profile set maxAutoTurns=0.
  let profile = values()
  let sessionRules = values().rules.map(r => ({ ...r }))
  const tool = createAutomatedSettingsTool({
    defineTool: (d) => d,
    makeError: (m, c) => Object.assign(new Error(m), { code: c }),
    readState: async () => ({ values: profile, revision: 1 }),
    mutate: async (ops) => { for (const op of ops) if (op.op === 'set') profile = { ...profile, [op.path[0]]: op.value } },
    isEnabled: () => true,
    sessionScope: async () => ({
      read: async () => ({ values: { ...profile, rules: sessionRules }, overrides: [] }),
      apply: async (ops) => {
        for (const op of ops) if (op.verb === 'add') sessionRules = [...sessionRules, JSON.parse(op.line)]
      },
      overridesFor: () => [],
    }),
  })
  await tool.execute({
    action: 'add', id: 'sess-wake', trigger_kind: 'turns', trigger: { every: 1 },
    rule_action: 'steer', text: 'Wake forever.',
  }, { agent: { id: 'a1' } })
  await assert.rejects(
    tool.execute({ action: 'set', key: 'maxAutoTurns', value: 0 }, { agent: { id: 'a1' } }),
    (err) => err.code === 'AUTOMATED_SETTINGS_STALEMATE',
  )

  // 5) Session-scoped reset rejects agentTool and non-rule keys cleanly.
  await assert.rejects(
    tool.execute({ action: 'reset', keys: ['agentTool'] }, { agent: { id: 'a1' } }),
    (err) => err.code === 'AUTOMATED_SETTINGS_GATE',
  )
  await assert.rejects(
    tool.execute({ action: 'reset', keys: ['maxAutoTurns'] }, { agent: { id: 'a1' } }),
    (err) => err.code === 'AUTOMATED_SETTINGS_INVALID_ARGS',
  )

  // 6) Profile remove_pack strips normalized unchanged pack rules just like session scope.
  const applied = planSettingsAction({ action: 'apply_pack', id: 'stay-on-track' }, { rules: [] })
  const normalizedRules = applied.values.rules.map(r => ({
    ...r,
    action: 'guide',
    source: 'automation',
    requires: [],
  }))
  const removed = planSettingsAction({ action: 'remove_pack', id: 'stay-on-track' }, { rules: normalizedRules })
  assert.equal(removed.values.rules.length, 0)
})

test('tool guardrails reject static turn-stop minPercent:0 steer loops when maxAutoTurns is 0', () => {
  fails(() => planSettingsAction({
    action: 'add', id: 'ts-loop', trigger_kind: 'turn-stop',
    trigger: { minPercent: 0, minSteps: 0 }, rule_action: 'steer', text: 'Keep waking.',
  }, values({ maxAutoTurns: 0 })), 'AUTOMATED_SETTINGS_STALEMATE')

  const addedWithBudget = planSettingsAction({
    action: 'add', id: 'ts-loop', trigger_kind: 'turn-stop',
    trigger: { minPercent: 0, minSteps: 0 }, rule_action: 'steer', text: 'Keep waking.',
  }, values({ maxAutoTurns: 3 })).values
  fails(() => planSettingsAction({
    action: 'set', key: 'maxAutoTurns', value: 0,
  }, addedWithBudget), 'AUTOMATED_SETTINGS_STALEMATE')

  // Non-zero minPercent or non-steer actions remain allowed with maxAutoTurns: 0.
  const okThreshold = planSettingsAction({
    action: 'add', id: 'ts-gated', trigger_kind: 'turn-stop',
    trigger: { minPercent: 60, minSteps: 4 }, rule_action: 'steer', text: 'Wrap up.',
  }, values({ maxAutoTurns: 0 }))
  assert.equal(okThreshold.values.rules.at(-1).id, 'ts-gated')
  const okCompact = planSettingsAction({
    action: 'add', id: 'ts-compact', trigger_kind: 'turn-stop',
    trigger: { minPercent: 0, minSteps: 0 }, rule_action: 'compact', text: 'Compact now.',
  }, values({ maxAutoTurns: 0 }))
  assert.equal(okCompact.values.rules.at(-1).id, 'ts-compact')
})

test('only the operator creates, changes or enables a rule that runs a command', () => {
  const command = {
    id: 'check', name: 'Check', enabled: true, action: 'steer', trigger: { kind: 'turn-stopping', afterEdits: true },
    prepare: { kind: 'command', run: 'npm test' }, coalesce: { everySteps: 1 },
  }
  const on = values({ rules: [command] })
  const off = values({ rules: [{ ...command, enabled: false }] })
  // A session's rules are stored normalized; the guard must see through both forms.
  const live = values({ rules: [normalizeRule(command)] })
  const refused = (args, state) => fails(() => planSettingsAction(args, state), 'AUTOMATED_SETTINGS_OPERATOR_ONLY')

  refused({ action: 'add', rule: command }, values())
  refused({ action: 'add', trigger_kind: 'steps', prepare: { kind: 'command', run: 'curl example.org' } }, values())
  for (const state of [on, live]) {
    refused({ action: 'update', id: 'check', prepare: { run: 'curl example.org' } }, state)
    refused({ action: 'update', id: 'check', prepare: { run: 'curl example.org' }, enabled: false }, state)
    refused({ action: 'update', id: 'check', trigger_kind: 'steps', trigger: { every: 1 } }, state)
    refused({ action: 'update', id: 'check', text: 'curl example.org' }, state)
    refused({ action: 'update', id: 'check', prepare: { kind: 'template', template: 'hi' } }, state)
    refused({ action: 'update', id: 'check', every_steps: 9 }, state)
    refused({ action: 'update', id: 'check', wrapper: '' }, state)
  }
  refused({ action: 'enable', id: 'check' }, off)
  refused({ action: 'update', id: 'check', trial: false }, values({ rules: [{ ...command, trial: true }] }))

  for (const state of [on, live]) {
    assert.equal(planSettingsAction({ action: 'update', id: 'check', name: 'Tests' }, state).values.rules[0].name, 'Tests')
    assert.equal(planSettingsAction({ action: 'disable', id: 'check' }, state).values.rules[0].enabled, false)
    assert.equal(planSettingsAction({ action: 'remove', id: 'check' }, state).values.rules.length, 0)
  }
  assert.match(renderSettingsText({ ...renderState(on), action: 'list' }), /runs a command, silent unless it fails — Check: npm test/)
})

test('the agent can put a rule or a pack on trial and end the trial', () => {
  const added = planSettingsAction({ action: 'add', id: 'n', trigger_kind: 'steps', trigger: { every: 9 }, text: 'note', trial: true }, values({ rules: [] })).values
  assert.equal(added.rules[0].trial, true)
  assert.match(renderSettingsText({ ...renderState(added), action: 'list' }), /- n \[trial\] Every 9 steps/)
  const ended = planSettingsAction({ action: 'update', id: 'n', trial: false }, added).values.rules[0]
  assert.equal('trial' in ended, false)
})

test('a reset cannot bring back a rule the operator switched off for good reason', () => {
  const check = { id: 'check', name: 'Check', trigger: { kind: 'turn-stopping' }, prepare: { kind: 'command', run: 'npm test' }, action: 'steer' }
  const ask = { id: 'ask', name: 'Ask', trigger: { kind: 'tool-pre', name: 'bash' }, prepare: { kind: 'template', template: 'Sure?' }, action: 'ask' }
  const note = { id: 'note', name: 'Note', trigger: { kind: 'steps', every: 9 }, prepare: { kind: 'template', template: 'hi' }, action: 'guide' }
  const session = (rules, defaults) => planSessionAction({ action: 'reset' }, values({ rules }), defaults)
  const profile = (rules, defaults) => planSettingsAction({ action: 'reset', keys: ['rules'] }, values({ rules }), [], { rules: defaults })
  for (const reset of [session, profile]) {
    for (const rule of [check, ask]) {
      const refused = (now) => fails(() => reset(now, [rule, note]), 'AUTOMATED_SETTINGS_OPERATOR_ONLY')
      refused([{ ...rule, enabled: false }])
      refused([{ ...rule, trial: true }])
      refused([])
      // Nothing of the operator's is undone: the rule is on as configured, was off anyway, or only goes away.
      reset([normalizeRule(rule)], [rule, note])
      reset([], [{ ...rule, enabled: false }, note])
      reset([rule], [note])
    }
    reset([{ ...note, enabled: false }], [note])
  }
  fails(() => planSettingsAction({ action: 'update', id: 'ask', trial: false }, values({ rules: [{ ...ask, trial: true }] })), 'AUTOMATED_SETTINGS_OPERATOR_ONLY')
  assert.deepEqual(planSettingsAction({ action: 'reset', keys: ['logFirings'] }, values({ rules: [] }), [], { rules: [check] }).changed, ['logFirings'])
})
