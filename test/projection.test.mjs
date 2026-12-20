import test from 'node:test'
import assert from 'node:assert/strict'
import { PROJECTION_KEY, STATE_VERSION, createProjectionDefinition } from '../lib/projection.js'
import { SETTINGS_TOOL_NAME, SOURCE_KIND, createSessionState, foldSessionState, normalizeConfig } from '../lib/core.js'
import { dockView } from '../lib/view.js'

// A stand-in for the schema library: every property is a chainable function
// that returns its argument, so the unit's shape can be exercised without a
// DSH install. The real schemas are exercised by the live registry.
const chainable = () => {
  const fn = () => chainable()
  return new Proxy(fn, { get: () => chainable() })
}
const z = chainable()

const DEFAULTS = normalizeConfig({}).rules
const at = (seq, type, data = {}) => ({ seq, type, data })

function fixture() {
  return {
    defaults: { rules: DEFAULTS, maxAutoTurns: 3 },
    definition: createProjectionDefinition(z),
  }
}

test('the unit is keyed, versioned, and folds with the shared session fold', () => {
  const { definition } = fixture()
  assert.equal(definition.key, PROJECTION_KEY)
  assert.equal(definition.stateVersion, STATE_VERSION)
  const state = definition.init()
  assert.deepEqual(state, createSessionState())
  assert.equal(definition.apply, foldSessionState, 'the host and the dock read model share one fold')
  const idle = definition.apply(state, at(1, 'step/start', {}))
  assert.equal(idle, state, 'unrelated events leave the state reference alone')
})

test('dockView combines pure session facts with live defaults without re-folding defaults', () => {
  const { defaults, definition } = fixture()
  assert.equal(dockView(undefined, definition.wire.view(definition.init())), undefined)
  assert.equal(dockView(defaults, undefined), undefined)

  const run = (id, args) => at(1, 'command/run', { commandId: id, name: 'automated', args, source: { kind: 'user' } })
  const done = (id) => at(2, 'command/done', { commandId: id, kind: 'success' })
  let state = definition.apply(definition.init(), run('c1', ' disable compact-reminder'))
  state = definition.apply(state, done('c1'))
  const view = dockView(defaults, definition.wire.view(state))
  assert.equal(view.maxAutoTurns, 3)
  assert.equal(view.wakes, 0)
  assert.deepEqual(view.rules.map((rule) => [rule.id, rule.enabled, rule.lastDeliveredStep, rule.deliveries]), [
    ['compact-reminder', false, null, 0],
    ['compact-check', DEFAULTS[1].enabled, null, 0],
  ])
  assert.deepEqual(view.rules[0].rule, { ...DEFAULTS[0], enabled: false }, 'the dock receives the whole rule for editing')

  // Editing profile defaults reaches the dock view immediately with no session event.
  const updated = dockView({ rules: DEFAULTS.slice(0, 1), maxAutoTurns: 7 }, definition.wire.view(state))
  assert.equal(updated.maxAutoTurns, 7)
  assert.deepEqual(updated.rules.map((rule) => rule.id), ['compact-reminder'])
})

test('the view keeps its reference when nothing the dock shows moved', () => {
  const { definition } = fixture()
  const state = definition.init()
  const first = definition.wire.view(state)
  assert.equal(definition.wire.view(state), first, 'same state, same view')
  // Staging a command or a tool call changes internal fold state, not what the dock shows.
  const staged = definition.apply(state, at(1, 'command/run', { commandId: 'c1', name: 'automated', args: ' dump', source: { kind: 'user' } }))
  assert.equal(staged, state, 'a read is not even staged')
  const stagedEdit = definition.apply(state, at(1, 'command/run', { commandId: 'c2', name: 'automated', args: ' disable compact-check', source: { kind: 'user' } }))
  assert.notEqual(stagedEdit, state)
  assert.equal(definition.wire.view(stagedEdit), first, 'nothing decided yet: no publication')
  const startedTool = definition.apply(stagedEdit, at(2, 'tool/call', { callId: 't1', name: SETTINGS_TOOL_NAME }))
  assert.equal(definition.wire.view(startedTool), first, 'pending tool call alone changes nothing shown')
  const decided = definition.apply(startedTool, at(3, 'command/done', { commandId: 'c2', kind: 'success' }))
  const next = definition.wire.view(decided)
  assert.notEqual(next, first)
  assert.equal(definition.wire.view(decided), next)
})

test('deliveries reach the view as last step, count, and spent wakes', () => {
  const { defaults, definition } = fixture()
  const message = (seq, source) => at(seq, 'user/message', { source: { kind: SOURCE_KIND, ...source } })
  let state = definition.apply(definition.init(), message(1, { ruleId: 'compact-check', occurrence: 'step:4', deliveredStep: 4, delivery: 'steer' }))
  state = definition.apply(state, message(2, { ruleId: 'compact-check', occurrence: 'step:9', deliveredStep: 9, delivery: 'steer' }))
  const view = dockView(defaults, definition.wire.view(state))
  assert.equal(view.wakes, 2)
  assert.equal(view.rules.find((rule) => rule.id === 'compact-check').lastDeliveredStep, 9)
  assert.equal(view.rules.find((rule) => rule.id === 'compact-check').deliveries, 2)
})

test('session-scoped automated_settings tool results fold into the dock projection without custom events', () => {
  const { defaults, definition } = fixture()
  const addedRule = {
    id: 'session-note',
    name: 'Session note',
    enabled: true,
    trigger: { kind: 'turns', every: 2 },
    prepare: { kind: 'template', template: 'TEXT: Check progress.' },
    action: 'guide',
    coalesce: { everySteps: 1 },
  }
  let state = definition.apply(definition.init(), at(1, 'tool/call', { callId: 'tc-1', name: SETTINGS_TOOL_NAME }))
  state = definition.apply(state, at(2, 'tool/result', {
    message: { role: 'tool', toolCallId: 'tc-1', isError: false, content: [] },
    meta: {
      decisions: [
        { verb: 'add', line: JSON.stringify(addedRule) },
        { verb: 'disable', target: 'compact-reminder' },
      ],
    },
  }))
  const view = dockView(defaults, definition.wire.view(state))
  assert.equal(view.rules.find((r) => r.id === 'compact-reminder').enabled, false)
  assert.equal(view.rules.find((r) => r.id === 'session-note').name, 'Session note')

  // Failed tool results and PTC sub-call errors never apply decisions.
  state = definition.apply(state, at(3, 'tool/call', { callId: 'tc-err', name: SETTINGS_TOOL_NAME }))
  state = definition.apply(state, at(4, 'tool/result', {
    message: { role: 'tool', toolCallId: 'tc-err', isError: true, content: [] },
    meta: { decisions: [{ verb: 'reset' }] },
  }))
  state = definition.apply(state, at(5, 'tool/ptc-dispatch', {
    name: SETTINGS_TOOL_NAME,
    isError: true,
    meta: { decisions: [{ verb: 'reset' }] },
  }))
  assert.equal(dockView(defaults, definition.wire.view(state)).rules.find((r) => r.id === 'compact-reminder').enabled, false)

  // A successful PTC sub-call applies its meta decisions cleanly.
  state = definition.apply(state, at(6, 'tool/ptc-dispatch', {
    name: SETTINGS_TOOL_NAME,
    isError: false,
    meta: { decisions: [{ verb: 'reset' }] },
  }))
  const resetView = dockView(defaults, definition.wire.view(state))
  assert.equal(resetView.rules.find((r) => r.id === 'compact-reminder').enabled, true)
  assert.equal(resetView.rules.find((r) => r.id === 'session-note'), undefined)
})

test('concurrent sessions keep independent memoized view references without cache thrashing', () => {
  const { definition } = fixture()
  const stateA = definition.init()
  const stateB = definition.init()
  const viewA = definition.wire.view(stateA)
  const viewB = definition.wire.view(stateB)
  assert.notEqual(viewA, viewB)

  // Session A receives a non-display event (staged command / tool call) after Session B updated.
  const stagedA = definition.apply(stateA, at(1, 'command/run', { commandId: 'c1', name: 'automated', args: ' disable compact-reminder', source: { kind: 'user' } }))
  assert.notEqual(stagedA, stateA)
  assert.equal(definition.wire.view(stagedA), viewA, 'Session B never evicts Session A memoized view')
  assert.equal(definition.wire.view(stateB), viewB)
})
