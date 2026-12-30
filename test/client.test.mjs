import test from 'node:test'
import assert from 'node:assert/strict'

// ---------------------------------------------------------------------------
// A minimal React stand-in: enough hooks to render the dock without a browser.
// ---------------------------------------------------------------------------

let states = []
let refs = []
let effects = []
let cursor = 0
let rerenderRequested = false

function resetRenderState() {
  cursor = 0
}

const React = {
  createElement(type, props, ...children) {
    const flat = children.length <= 1 ? children[0] : children
    return { type, props: { ...(props ?? {}), children: flat } }
  },
  useState(initial) {
    const index = cursor
    cursor += 1
    if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
    const set = (value) => {
      const next = typeof value === 'function' ? value(states[index]) : value
      if (next !== states[index]) {
        states[index] = next
        rerenderRequested = true
      }
    }
    return [states[index], set]
  },
  useRef(initial) {
    const index = cursor
    cursor += 1
    if (!refs[index]) refs[index] = { current: initial }
    return refs[index]
  },
  useEffect(fn, deps) {
    const index = cursor
    cursor += 1
    const previous = effects[index]
    const changed = !previous || !deps || deps.some((value, i) => value !== previous.deps[i])
    if (changed) {
      // Like React: a cleanup returned last time runs before this effect does.
      if (typeof previous?.cleanup === 'function') previous.cleanup()
      effects[index] = { deps: deps ?? [], fn, cleanup: undefined }
    }
  },
  useCallback(fn) {
    cursor += 1
    return fn
  },
}

function renderNode(node) {
  if (node === null || node === undefined || node === false) return null
  if (Array.isArray(node)) return node.map(renderNode)
  if (typeof node !== 'object') return String(node)
  if (typeof node.type === 'function') {
    const saved = cursor
    cursor = 0
    const output = node.type(node.props)
    cursor = saved
    return renderNode(output)
  }
  return {
    type: node.type,
    props: node.props,
    children: renderNode(node.props?.children),
  }
}

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  return textOf(node.children)
}

function walk(node, visit) {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  if (typeof node !== 'object') return
  visit(node)
  walk(node.children, visit)
}

function findAll(node, predicate, out = []) {
  if (node === null || node === undefined) return out
  if (typeof node === 'string') return out
  if (Array.isArray(node)) { for (const child of node) findAll(child, predicate, out); return out }
  if (typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  const children = node.children
  if (Array.isArray(children)) for (const child of children) findAll(child, predicate, out)
  else if (children && typeof children === 'object') findAll(children, predicate, out)
  return out
}

function find(node, predicate) {
  let found = null
  walk(node, (candidate) => {
    if (!found && predicate(candidate)) found = candidate
  })
  return found
}

async function renderLoop(Root, props) {
  let tree = null
  for (let pass = 0; pass < 12; pass += 1) {
    rerenderRequested = false
    resetRenderState()
    tree = renderNode(React.createElement(Root, props))
    for (const effect of effects) {
      if (effect && typeof effect.fn === 'function') {
        const run = effect.fn
        effect.fn = undefined
        const cleanup = run()
        if (typeof cleanup === 'function') effect.cleanup = cleanup
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 0))
    if (!rerenderRequested) break
  }
  return tree
}

// ---------------------------------------------------------------------------
// Load the client half through the real module-loader shape.
// ---------------------------------------------------------------------------

let loaded = null
globalThis.window = {
  __ModuleLoader__: {
    load(specification) { loaded = specification },
  },
}
await import('../client.js')

const SETTINGS_SCHEMA = {
  type: 'object',
  dict: {
    maxAutoTurns: { type: 'number', meta: { default: 3, step: 1, min: 0, description: 'How many times a session may wake an idle agent.' } },
    logFirings: { type: 'boolean', meta: { default: false, description: 'Log every firing at info level.' } },
    rules: { type: 'array', meta: { description: 'Per-session default rules.' }, inner: { type: 'object', dict: {} } },
  },
}

const RULE_A = {
  id: 'compact-reminder',
  name: 'Compaction reminder',
  enabled: true,
  trigger: { kind: 'compaction' },
  prepare: { kind: 'template', template: 'TEXT: These are the user messages, verbatim.' },
  action: 'guide',
  coalesce: { everySteps: 1 },
}
const RULE_B = {
  id: 'cadence',
  name: 'Step cadence',
  enabled: false,
  trigger: { kind: 'steps' },
  prepare: { kind: 'template', template: 'TEXT: Keep going.' },
  action: 'steer',
  coalesce: { everySteps: 3 },
}

/** Shape of a rehydrated schemastery node, as the settings schema service returns it. */
function liveSchema(extra = {}) {
  return {
    type: 'object',
    dict: {
      maxAutoTurns: { type: 'number', meta: { default: 3, step: 1, min: 0, description: 'How many times a session may wake an idle agent.' } },
      logFirings: { type: 'boolean', meta: { default: false, description: 'Log every firing at info level.' } },
      rules: { type: 'array', meta: { description: 'Per-session default rules.' }, inner: { type: 'object', dict: {} } },
      ...extra,
    },
  }
}

function settingsHarness(overrides = {}) {
  const view = {
    autoGenerate: true,
    ns: 'automated-instructions',
    schema: SETTINGS_SCHEMA,
    value: { maxAutoTurns: 3, logFirings: false, rules: [RULE_A, RULE_B] },
    base: {},
    user: {},
    applies: 'live',
    secrets: [],
    revision: 7,
    ...overrides.view,
  }
  const writes = []
  const revisions = []
  const form = {
    // Exact rc.4 ConfigPageForm shape. Only the service controller below is
    // observable; the page owner refreshes `state` before each render.
    get state() {
      return {
        status: overrides.status ?? 'ready', value: view.value, base: view.base, user: view.user,
        revision: view.revision, writable: overrides.writable !== false,
      }
    },
    mutate: async (ops, revision) => {
      writes.push(ops)
      revisions.push(revision)
      if (overrides.mutate) return overrides.mutate(ops, revision)
      if (overrides.accepted === false) return false
      const defaults = { maxAutoTurns: 3, logFirings: false, agentTool: true, rules: [RULE_A, RULE_B], ...view.base }
      view.user = { ...view.user }
      view.value = { ...view.value }
      for (const op of ops) {
        const key = op.path[0]
        if (op.op === 'unset') {
          delete view.user[key]
          if (key in defaults) view.value[key] = defaults[key]
          else delete view.value[key]
        } else view.value[key] = view.user[key] = op.value
      }
      view.revision += 1
      return true
    },
  }
  const controller = { getSnapshot: () => form.state, subscribe: () => () => {}, mutate: form.mutate }
  const registered = []
  const contexts = []
  const configForms = {
    get: () => controller,
    describe: () => ({
      getSnapshot: () => ({ status: overrides.mirrorStatus ?? 'ready', view: { writable: overrides.writable !== false, namespaces: overrides.noNamespace ? [] : [view] }, error: overrides.mirrorError ?? null }),
      subscribe: () => () => {},
    }),
    whileServed: (namespaces, callback) => callback(new Set(namespaces)),
  }
  const rehydrated = []
  const settingsSchema = {
    rehydrate: (serialized) => { rehydrated.push(serialized); return liveSchema(overrides.extraSchema) },
    validate: () => overrides.invalidDraft,
  }
  return { view, form, controller, writes, revisions, registered, configForms, settingsSchema, rehydrated, contexts, overrides }
}

function mount(remote, settings) {
  settings ??= settingsHarness()
  assert.ok(loaded, 'client.js registered with the module loader')
  assert.equal(loaded.id, 'dsh-automated-instructions')
  const portals = []
  const plugin = loaded.factory((id) => {
    if (id === 'react') return React
    if (id === 'react-dom') {
      return { createPortal: (node, container) => { portals.push(container); return node } }
    }
    throw new Error(`unexpected require ${id}`)
  })
  let component = null
  const translations = settings.translations ??= {}
  const disposers = []
  const withHooks = (definition, value) => props => {
    const hooks = Object.fromEntries(Object.entries(definition.inject?.().hooks ?? {}).map(([key, source]) => [
      `use${key[0].toUpperCase()}${key.slice(1)}`, selector => selector(source.getSnapshot()),
    ]))
    return value({ ...hooks, ...(definition.locale ? { t: key => translations[definition.locale][key] } : {}), ...props })
  }
  const ctx = {
    remote,
    locale: { register: (key, dictionaries) => {
      assert.equal(translations[key], undefined, 'a namespace may have only one live registration')
      translations[key] = dictionaries.en
      return () => { delete translations[key] }
    } },
    configForms: settings?.configForms,
    settingsSchema: settings?.settingsSchema,
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    // Cordis fork: the callback runs only where every declared service exists.
    inject(deps, callback) {
      settings.injectedDeps ??= []
      settings.injectedDeps.push(deps)
      const missing = deps.some((dep) => dep.split(/[:.]/).reduce((value, key) => value?.[key], ctx) === undefined)
      if (!missing) callback(ctx)
      return { dispose() {} }
    },
    ...(settings.reflect ? { reflect: settings.reflect } : {}),
    slots: {
      inject(name, fn) { return fn() },
      register(definition, value) {
        if (definition.name === 'plugins.row.config') {
          const registration = { definition, value: withHooks(definition, value) }
          settings.registered.push(registration)
          return () => { settings.registered.splice(settings.registered.indexOf(registration), 1) }
        }
        assert.equal(definition.name, 'conversation.composer.dock')
        assert.equal(definition.id, 'automated-instructions')
        component = withHooks(definition, value)
        return () => {}
      },
    },
  }
  plugin.apply(ctx)
  settings.dispose = () => { for (const dispose of disposers.splice(0).reverse()) dispose() }
  // null when the command channel is absent: the dock is then not mounted.
  return component
}

// The document as the dialog hook uses it: listeners it can press, a body to
// portal into.
const documentListeners = new Map()
globalThis.document = {
  body: { name: 'body' },
  addEventListener(type, fn) { documentListeners.set(type, [...(documentListeners.get(type) ?? []), fn]) },
  removeEventListener(type, fn) {
    documentListeners.set(type, (documentListeners.get(type) ?? []).filter((held) => held !== fn))
  },
}

function pressKey(key) {
  for (const fn of documentListeners.get('keydown') ?? []) fn({ key })
}

/** What the host projection serves the dock: the effective list, from the log. */
const VIEW = {
  decisions: { order: [], byId: {} },
  delivered: { 'compact-reminder': 4 },
  deliveries: { 'compact-reminder': 1 },
  wakes: 0,
}

/** The session slot's useProjection, reading the given view. */
function projectionOf(view) {
  return (key) => {
    assert.equal(key, 'automatedInstructions')
    return view
  }
}

const PROPS = { sessionId: 's1', useProjection: projectionOf(VIEW) }

function commandRemote(lines) {
  return {
    commands: {
      async execute(sessionId, line) {
        lines.push([sessionId, line])
        return { ok: true, value: { result: { kind: 'success', text: 'Compaction reminder switched off for this session.' } } }
      },
    },
  }
}

async function openDock(Dock, props = PROPS) {
  let tree = await renderLoop(Dock, props)
  find(tree, (node) => node.props?.title === 'Open automated instructions').props.onClick()
  return renderLoop(Dock, props)
}

test('the dock renders collapsed without touching the host', async () => {
  states = []
  refs = []
  effects = []
  const Dock = mount({
    commands: { execute: async () => { throw new Error('must not fetch while collapsed') } },
  })
  const tree = await renderLoop(Dock, PROPS)
  const text = textOf(tree)
  assert.match(text, /Automated instructions/)
  assert.match(text, /1 on/)
  assert.doesNotMatch(text, /Compaction reminder/)
})

test('opening the dock reads the projection and writes nothing to the transcript', async () => {
  states = []
  refs = []
  effects = []
  const lines = []
  const Dock = mount(commandRemote(lines))
  const tree = await openDock(Dock)
  assert.deepEqual(lines, [], 'opening and reading send no command')
  const text = textOf(tree)
  assert.match(text, /Compaction reminder/)
  assert.match(text, /After the conversation is summarized → Leave a note · delivered · after step 4/)
  assert.match(text, /Step cadence/)
  assert.match(text, /Every step → Steer at next step · at most 1\/3 steps · off/)
  assert.match(text, /1 on/)
  assert.match(text, /0 of 3 wake-ups used/)
  assert.doesNotMatch(text, /JSON/)
  assert.doesNotMatch(text, /dump/)
})

test('the open panel is a dialog on the document body, anchored to the bar, and Escape closes it', async () => {
  states = []
  refs = []
  effects = []
  documentListeners.clear()
  const lines = []
  const Dock = mount(commandRemote(lines))
  const tree = await openDock(Dock)
  const panel = find(tree, (node) => node.props?.role === 'dialog')
  assert.ok(panel, 'the open panel is a dialog')
  assert.equal(panel.props.className, 'ai-dock-panel', 'placed by the anchored fixed-panel rules')
  assert.match(panel.props.style.positionAnchor, /^--ai-dock-/)
  assert.equal(panel.props['aria-label'], 'Automated instructions')
  const bar = find(tree, (node) => typeof node.props?.style?.anchorName === 'string')
  assert.equal(bar.props.style.anchorName, panel.props.style.positionAnchor, 'the panel names its anchor')
  assert.equal(bar.props.style.position, undefined, 'nothing is positioned inside the docked composer')
  const style = find(panel, (node) => node.type === 'style')
  assert.match(style.props.children, /position: fixed/)
  assert.match(style.props.children, /bottom: calc\(anchor\(top\) \+ 8px\)/)
  assert.match(style.props.children, /@position-try --ai-dock-opposite/)
  assert.equal(documentListeners.get('keydown')?.length, 1, 'listening for Escape while open')

  pressKey('Escape')
  const closed = await renderLoop(Dock, PROPS)
  assert.equal(find(closed, (node) => node.props?.role === 'dialog'), null, 'Escape closes the panel')
  assert.equal(documentListeners.get('keydown')?.length ?? 0, 0, 'and stops listening')
  assert.deepEqual(lines, [])
})

test('a pointer press outside the panel closes it', async () => {
  states = []
  refs = []
  effects = []
  const Dock = mount(commandRemote([]))
  await openDock(Dock)
  // No `Node` global in this harness, so every click target counts as a node
  // outside both roots.
  for (const fn of documentListeners.get('click') ?? []) fn({ target: {} })
  const closed = await renderLoop(Dock, PROPS)
  assert.equal(find(closed, (node) => node.props?.role === 'dialog'), null)
})

test('row actions call the host command surface and nothing else', async () => {
  states = []
  refs = []
  effects = []
  const lines = []
  const Dock = mount(commandRemote(lines))
  let tree = await openDock(Dock)

  const disable = find(tree, (node) => node.props?.title === 'Disable' && node.props?.['aria-label'] === 'Disable')
  assert.ok(disable, 'disable button exists')
  disable.props.onClick()
  tree = await renderLoop(Dock, PROPS)

  const run = find(tree, (node) => node.props?.['aria-label'] === 'Run now')
  assert.ok(run, 'run button exists')
  run.props.onClick()
  tree = await renderLoop(Dock, PROPS)

  const remove = find(tree, (node) => node.props?.['aria-label'] === 'Remove')
  remove.props.onClick()
  await renderLoop(Dock, PROPS)

  const sent = lines.map(([, line]) => line)
  assert.deepEqual(sent, [
    '/automated disable "compact-reminder"',
    '/automated run "compact-reminder"',
    '/automated remove "compact-reminder"',
  ], 'no status read follows a write')
})

test('without the projection the panel says so instead of guessing', async () => {
  states = []
  refs = []
  effects = []
  const lines = []
  const Dock = mount(commandRemote(lines))
  let tree = await openDock(Dock, { sessionId: 's1' })
  assert.match(textOf(tree), /no live view of the rules/)
  assert.doesNotMatch(textOf(tree), /Compaction reminder/)
  states = []
  refs = []
  effects = []
  const waiting = await openDock(Dock, { sessionId: 's1', useProjection: () => undefined })
  assert.match(textOf(waiting), /Reading this session…/)
  assert.deepEqual(lines, [])
})

test('without the command channel the dock is not registered at all', async () => {
  states = []
  refs = []
  effects = []
  const settings = settingsHarness()
  const component = mount(undefined, settings)
  assert.equal(component, null, 'no dock without remote:commands')
  assert.equal(settings.registered.length, 1, 'the settings page does not need the channel')
})

test('dock injects remote:commands on DSH 0.4+ and falls back to remote.commands on DSH 0.3 (even when mounted late)', () => {
  const s04 = settingsHarness()
  s04.reflect = { props: { 'remote:commands': true } }
  assert.ok(mount(commandRemote([]), s04), 'dock mounts on DSH 0.4+')
  assert.deepEqual(s04.injectedDeps, [['slots', 'remote', 'remote:commands']])

  const s03 = settingsHarness()
  s03.reflect = { props: { 'remote.commands': true } }
  assert.ok(mount(commandRemote([]), s03), 'dock mounts on DSH 0.3')
  assert.deepEqual(s03.injectedDeps, [['slots', 'remote', 'remote.commands']])

  const s03Late = settingsHarness()
  s03Late.reflect = { props: {} }
  assert.ok(mount(commandRemote([]), s03Late), 'dock mounts once even if reflect.props has neither key yet')
  assert.deepEqual(s03Late.injectedDeps, [
    ['slots', 'remote', 'remote:commands'],
    ['slots', 'remote', 'remote.commands'],
  ])
})

test('dock shows a visible Warm-up on badge and notice when Cache Keep-Warm is enabled', async () => {
  states = []
  refs = []
  effects = []
  const Dock = mount(commandRemote([]))
  const warmRule = {
    id: 'pack-cache-keep-warm',
    name: 'Cache Keep-Warm',
    enabled: true,
    action: 'observe',
    trigger: { kind: 'idle', afterMinutes: 4, maxPings: 3, minTokens: 50000 },
    prepare: { kind: 'warmup', prompt: 'Cache keep-alive. Reply OK and nothing else.', maxTokens: 16, timeoutMs: 30000 },
    coalesce: { everySteps: 1 },
  }
  const warmProps = {
    ...PROPS,
    useProfileDefaults: (sel) => sel({ status: 'ready', value: { rules: [warmRule], maxAutoTurns: 3 } }),
  }
  // Collapsed dock header already displays the visible badge.
  const collapsed = await renderLoop(Dock, warmProps)
  assert.match(textOf(collapsed), /Warm-up on/, 'visible badge shown even while dock is collapsed')
  // Opening the dock shows the warning callout explaining how to stop and inspect pings.
  const expanded = await openDock(Dock, warmProps)
  assert.match(textOf(expanded), /Cache warm-up is armed for this session/)
})

test('warmup rule without prompt does not block saving settings, and editor hides extracts checkboxes for warmup', async () => {
  states = []
  refs = []
  effects = []
  const promptlessWarmup = {
    id: 'warm-no-prompt',
    name: 'Warmup default prompt',
    enabled: true,
    action: 'observe',
    trigger: { kind: 'idle', afterMinutes: 4, maxPings: 3, minTokens: 50000 },
    prepare: { kind: 'warmup', maxTokens: 16, timeoutMs: 30000 },
    coalesce: { everySteps: 1 },
  }
  const settings = settingsHarness({ view: { value: { rules: [promptlessWarmup], maxAutoTurns: 3, logFirings: false, agentTool: true } } })
  mount(undefined, settings)
  const Card = settings.registered[0].value
  const props = {
    view: 'page',
    form: settings.form,
    useFormMirror: () => settings.configForms.describe().getSnapshot(),
  }
  let tree = await renderLoop(Card, props)
  // Expand the promptless warmup rule: extracts checkboxes must NOT appear, and Save must NOT be blocked.
  const expandBtn = find(tree, (node) => node.props?.title === 'Edit rule')
  assert.ok(expandBtn, 'edit button exists for warmup rule')
  expandBtn.props.onClick()
  tree = await renderLoop(Card, props)
  assert.doesNotMatch(textOf(tree), /Include at \{\{extracts\}\}/, 'extracts checkboxes hidden for warmup preparer')
  assert.doesNotMatch(textOf(tree), /Write the message first/, 'promptless warmup rule is valid')
  // Edit an unrelated setting (maxAutoTurns) and click Save — must succeed cleanly!
  const wakeInput = find(tree, (node) => node.props?.id === 'automated-maxAutoTurns')
  wakeInput.props.onChange({ target: { value: '5' } })
  tree = await renderLoop(Card, props)
  const saveBtn = find(tree, (node) => node.type === 'button' && textOf(node) === 'Save')
  assert.ok(saveBtn && !saveBtn.props.disabled, 'Save is enabled even with a promptless warmup rule in the draft')
  saveBtn.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(settings.writes.length, 1, 'unrelated settings save succeeded')
})
test('adding a rule from the dock sends a finished rule, never typed JSON', async () => {
  states = []
  refs = []
  effects = []
  const lines = []
  const Dock = mount(commandRemote(lines))
  let tree = await openDock(Dock)
  assert.doesNotMatch(textOf(tree), /JSON/)
  find(tree, (node) => node.type === 'button' && textOf(node) === '+ Add a rule for this session').props.onClick()
  tree = await renderLoop(Dock, PROPS)

  const message = find(tree, (node) => node.props?.id === 'dock-new-message')
  assert.ok(message, 'message box rendered')
  message.props.onChange({ target: { value: 'Run the tests before you finish.' } })
  tree = await renderLoop(Dock, PROPS)
  find(tree, (node) => node.props?.id === 'dock-new-when').props.onChange({ target: { value: 'steps' } })
  tree = await renderLoop(Dock, PROPS)
  find(tree, (node) => node.type === 'input' && node.props?.['aria-label'] === 'Every steps').props.onChange('5')
  tree = await renderLoop(Dock, PROPS)
  find(tree, (node) => node.type === 'input' && node.props?.type === 'radio' && node.props?.value === 'steer').props.onChange()
  tree = await renderLoop(Dock, PROPS)

  find(tree, (node) => node.type === 'button' && textOf(node) === 'Add rule').props.onClick()
  await renderLoop(Dock, PROPS)

  const line = lines.map(([, sent]) => sent).find((sent) => sent.startsWith('/automated add '))
  assert.ok(line, lines.map(([, sent]) => sent).join(', '))
  const rule = JSON.parse(line.slice('/automated add '.length))
  assert.equal(rule.trigger.kind, 'steps')
  assert.equal(rule.trigger.every, 5)
  assert.equal(rule.action, 'steer')
  assert.equal(rule.prepare.kind, 'template')
  assert.equal(rule.prepare.template, 'Run the tests before you finish.')
  assert.equal(rule.name, 'Run the tests before you finish.')
  assert.equal(rule.enabled, true)
  assert.deepEqual(rule.coalesce, { everySteps: 1 })
})

test('a rule without a message cannot be added', async () => {
  states = []
  refs = []
  effects = []
  const lines = []
  const Dock = mount(commandRemote(lines))
  let tree = await openDock(Dock)
  find(tree, (node) => node.type === 'button' && textOf(node) === '+ Add a rule for this session').props.onClick()
  tree = await renderLoop(Dock, PROPS)
  const submit = find(tree, (node) => node.type === 'button' && textOf(node) === 'Add rule')
  assert.equal(submit.props.disabled, true)
  assert.match(textOf(tree), /Write the message first/)
  assert.equal(lines.filter(([, sent]) => sent.startsWith('/automated add')).length, 0)
})

test('editing a rule from the dock keeps its stored text until the message changes', async () => {
  states = []
  refs = []
  effects = []
  const lines = []
  const Dock = mount(commandRemote(lines))
  let tree = await openDock(Dock)
  const edits = findAll(tree, (node) => node.props?.['aria-label'] === 'Edit')
  assert.equal(edits.length, 2)
  edits[0].props.onClick()
  tree = await renderLoop(Dock, PROPS)

  const message = find(tree, (node) => node.props?.id === 'dock-compact-reminder-message')
  assert.equal(message.props.value, 'These are the user messages, verbatim.', 'marker is not shown')
  find(tree, (node) => node.type === 'input' && node.props?.type === 'radio' && node.props?.value === 'stand').props.onChange()
  tree = await renderLoop(Dock, PROPS)
  find(tree, (node) => node.type === 'button' && textOf(node) === 'Save changes').props.onClick()
  await renderLoop(Dock, PROPS)

  const line = lines.map(([, sent]) => sent).find((sent) => sent.startsWith('/automated edit "compact-reminder" '))
  assert.ok(line, lines.map(([, sent]) => sent).join(', '))
  const rule = JSON.parse(line.slice('/automated edit "compact-reminder" '.length))
  assert.equal(rule.action, 'stand')
  assert.equal(rule.prepare.template, RULE_A.prepare.template, 'untouched text is stored as it was')
})

test('a literal reminder envelope in the text is hidden from the message box and kept when untouched', async () => {
  states = []
  refs = []
  effects = []
  const lines = []
  const wrapped = '<system-reminder>\nBody text\n</system-reminder>'
  const settings = settingsHarness({ view: { value: { rules: [{ ...RULE_A, prepare: { kind: 'template', template: wrapped } }, RULE_B] } } })
  const remote = {
    commands: {
      async execute(sessionId, line) {
        lines.push(line)
        return { ok: true, value: { result: { kind: 'success', text: 'Saved.' } } }
      },
    },
  }
  const Dock = mount(remote, settings)
  const props = PROPS
  const edits = () => lines.filter((sent) => sent.startsWith('/automated edit "compact-reminder" '))
    .map((sent) => JSON.parse(sent.slice('/automated edit "compact-reminder" '.length)))

  // Saved without changes: stored exactly as it was.
  let tree = await openDock(Dock, props)
  findAll(tree, (node) => node.props?.['aria-label'] === 'Edit')[0].props.onClick()
  tree = await renderLoop(Dock, props)
  assert.equal(find(tree, (node) => node.props?.id === 'dock-compact-reminder-message').props.value, 'Body text')
  assert.equal(findAll(tree, (node) => node.type === 'input' && node.props?.type === 'checkbox')[0].props.checked, true, 'the envelope counts as a reminder')
  find(tree, (node) => node.type === 'button' && textOf(node) === 'Save changes').props.onClick()
  await renderLoop(Dock, props)
  assert.equal(edits()[0].prepare.template, wrapped)

  // Reminder switched off: the envelope goes and the message stays.
  tree = await renderLoop(Dock, props)
  findAll(tree, (node) => node.props?.['aria-label'] === 'Edit')[0].props.onClick()
  tree = await renderLoop(Dock, props)
  findAll(tree, (node) => node.type === 'input' && node.props?.type === 'checkbox')[0].props.onChange({ target: { checked: false } })
  tree = await renderLoop(Dock, props)
  assert.equal(find(tree, (node) => node.props?.id === 'dock-compact-reminder-message').props.value, 'Body text')
  find(tree, (node) => node.type === 'button' && textOf(node) === 'Save changes').props.onClick()
  await renderLoop(Dock, props)
  assert.equal(edits()[1].wrapper, '')
  assert.equal(edits()[1].prepare.template, 'Body text')
})

test('the settings page registers under Configure for this bundle row', async () => {
  states = []
  refs = []
  effects = []
  const settings = settingsHarness()
  mount(undefined, settings)
  assert.equal(settings.registered.length, 1)
  const { definition, value } = settings.registered[0]
  assert.equal(definition.name, 'plugins.row.config')
  assert.equal(definition.key, 'dsh-automated-instructions#automated-instructions')
  assert.equal(definition.locale, 'automatedInstructions')
  assert.equal(typeof value, 'function')
})

test('the settings page renders dedicated controls for the known keys', async () => {
  states = []
  refs = []
  effects = []
  const settings = settingsHarness()
  mount(undefined, settings)
  const Card = settings.registered[0].value
  const props = {
    view: 'page',
    form: settings.form,
    useFormMirror: () => settings.configForms.describe().getSnapshot(),
  }
  const tree = await renderLoop(Card, props)
  const number = find(tree, (node) => node.props?.id === 'automated-maxAutoTurns')
  const toggle = find(tree, (node) => node.props?.id === 'automated-logFirings')
  assert.ok(number, 'wake budget rendered')
  assert.equal(number.props.value, '3')
  assert.ok(toggle, 'firing log rendered')
  assert.equal(toggle.props.checked, false)
  const text = textOf(tree)
  assert.match(text, /Default rules/)
  assert.match(text, /Compaction reminder/)
  assert.match(text, /Step cadence/)
  assert.match(text, /once per 3 steps/)
  assert.match(text, /2 total · 1 enabled/)
  assert.ok(find(tree, (node) => node.type === 'button' && textOf(node) === '+ Add rule'), 'add button rendered')
  assert.deepEqual(settings.rehydrated.at(-1), settings.view.schema)
})

test('the summary view reports counts without a form', async () => {
  states = []
  refs = []
  effects = []
  const settings = settingsHarness()
  mount(undefined, settings)
  const Card = settings.registered[0].value
  const tree = await renderLoop(Card, {
    view: 'summary',
    useFormMirror: () => settings.configForms.describe().getSnapshot(),
  })
  assert.match(textOf(tree), /2 rules · 1 enabled · wake budget 3/)
})

test('adding a rule stages the whole list once it has a message', async () => {
  states = []
  refs = []
  effects = []
  const settings = settingsHarness()
  mount(undefined, settings)
  const Card = settings.registered[0].value
  const props = {
    view: 'page',
    form: settings.form,
    useFormMirror: () => settings.configForms.describe().getSnapshot(),
  }
  let tree = await renderLoop(Card, props)
  find(tree, (node) => node.type === 'button' && textOf(node) === '+ Add rule').props.onClick()
  tree = await renderLoop(Card, props)
  assert.match(textOf(tree), /Only when I run it/, 'a new rule fires nothing until a "when" is chosen')

  find(tree, (node) => node.type === 'button' && textOf(node) === 'Save').props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  tree = await renderLoop(Card, props)
  assert.equal(settings.writes.length, 0, 'a rule without a message is not saved')
  assert.match(textOf(tree), /Rule 3: Write the message first/)

  const message = 'Current counts: turn {{turn}}, step {{step}}.'
  find(tree, (node) => node.props?.id === 'rule-2-message').props.onChange({ target: { value: `  ${message}  ` } })
  tree = await renderLoop(Card, props)
  find(tree, (node) => node.props?.id === 'rule-2-when').props.onChange({ target: { value: 'tools' } })
  tree = await renderLoop(Card, props)
  find(tree, (node) => node.props?.['aria-label'] === 'Every tool calls').props.onChange('60')
  tree = await renderLoop(Card, props)
  find(tree, (node) => node.props?.['aria-label'] === 'Repeat at most once every N steps').props.onChange('3')
  tree = await renderLoop(Card, props)
  find(tree, (node) => node.type === 'button' && textOf(node) === 'Save').props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(settings.writes.length, 1)
  const [ops] = settings.writes
  assert.equal(ops.length, 1)
  assert.deepEqual(ops[0].path, ['rules'])
  assert.equal(ops[0].value.length, 3)
  assert.deepEqual(ops[0].value[0], RULE_A, 'an untouched rule is stored exactly as it was')
  assert.deepEqual(ops[0].value[1], RULE_B)
  assert.equal(ops[0].value[2].action, 'guide')
  assert.equal(ops[0].value[2].prepare.template, message)
  assert.deepEqual(ops[0].value[2].trigger, { kind: 'tools', every: 60 })
  assert.deepEqual(ops[0].value[2].coalesce, { everySteps: 3 })
})

test('removing a rule stages the shorter list', async () => {
  states = []
  refs = []
  effects = []
  const settings = settingsHarness()
  mount(undefined, settings)
  const Card = settings.registered[0].value
  const props = {
    view: 'page',
    form: settings.form,
    useFormMirror: () => settings.configForms.describe().getSnapshot(),
  }
  let tree = await renderLoop(Card, props)
  const removes = findAll(tree, (node) => node.type === 'button' && textOf(node) === 'Remove')
  assert.equal(removes.length, 2)
  removes[0].props.onClick()
  tree = await renderLoop(Card, props)
  find(tree, (node) => node.type === 'button' && textOf(node) === 'Save').props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  const [ops] = settings.writes
  assert.equal(ops[0].value.length, 1)
  assert.equal(ops[0].value[0].id, 'cadence')
})

test('an unknown Config key falls back to a generated control that rejects bad JSON', async () => {
  states = []
  refs = []
  effects = []
  const settings = settingsHarness({
    extraSchema: { extra: { type: 'object', meta: { description: 'Something new.' }, dict: {} } },
  })
  settings.view.value = { ...settings.view.value, extra: { a: 1 } }
  mount(undefined, settings)
  const Card = settings.registered[0].value
  const props = {
    view: 'page',
    form: settings.form,
    useFormMirror: () => settings.configForms.describe().getSnapshot(),
  }
  let tree = await renderLoop(Card, props)
  const area = find(tree, (node) => node.props?.id === 'automated-extra')
  assert.ok(area, 'fallback control rendered')
  area.props.onChange({ target: { value: '{nope' } })
  tree = await renderLoop(Card, props)
  assert.match(textOf(tree), /This value is not valid JSON/)
  assert.equal(settings.writes.length, 0)
})

test('saving writes only the changed paths', async () => {
  states = []
  refs = []
  effects = []
  const settings = settingsHarness()
  mount(undefined, settings)
  const Card = settings.registered[0].value
  const props = {
    view: 'page',
    form: settings.form,
    useFormMirror: () => settings.configForms.describe().getSnapshot(),
  }
  let tree = await renderLoop(Card, props)
  const number = find(tree, (node) => node.props?.id === 'automated-maxAutoTurns')
  number.props.onChange({ target: { value: '5' } })
  tree = await renderLoop(Card, props)
  const save = find(tree, (node) => node.type === 'button' && textOf(node) === 'Save')
  assert.ok(save, 'save button exists')
  assert.equal(save.props.disabled, false)
  save.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(settings.writes, [[{ op: 'set', path: ['maxAutoTurns'], value: 5 }]])
})

test('a missing namespace degrades to an explanatory line', async () => {
  states = []
  refs = []
  effects = []
  const settings = settingsHarness({ noNamespace: true })
  mount(undefined, settings)
  const Card = settings.registered[0].value
  const tree = await renderLoop(Card, {
    view: 'page',
    form: settings.form,
    useFormMirror: () => settings.configForms.describe().getSnapshot(),
  })
  assert.match(textOf(tree), /no settings surface/)
})

test('a schema validation failure blocks the write', async () => {
  states = []
  refs = []
  effects = []
  const settings = settingsHarness({ invalidDraft: 'rules[0].trigger missing required value' })
  mount(undefined, settings)
  const Card = settings.registered[0].value
  const props = {
    view: 'page',
    form: settings.form,
    useFormMirror: () => settings.configForms.describe().getSnapshot(),
  }
  let tree = await renderLoop(Card, props)
  find(tree, (node) => node.props?.id === 'automated-maxAutoTurns').props.onChange({ target: { value: '4' } })
  tree = await renderLoop(Card, props)
  find(tree, (node) => node.type === 'button' && textOf(node) === 'Save').props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  tree = await renderLoop(Card, props)
  assert.match(textOf(tree), /trigger missing required value/)
  assert.equal(settings.writes.length, 0)
})

test('a read-only profile disables the controls', async () => {
  states = []
  refs = []
  effects = []
  const settings = settingsHarness({ writable: false })
  mount(undefined, settings)
  const Card = settings.registered[0].value
  const tree = await renderLoop(Card, {
    view: 'page',
    form: settings.form,
    useFormMirror: () => settings.configForms.describe().getSnapshot(),
  })
  assert.match(textOf(tree), /does not accept configuration writes/)
  assert.equal(find(tree, (node) => node.props?.id === 'automated-maxAutoTurns').props.disabled, true)
})

test('profile pack preview, apply and removal stage only rule changes and preserve other defaults', async () => {
  states = []; refs = []; effects = []
  const settings = settingsHarness()
  mount(undefined, settings)
  const Card = settings.registered[0].value
  const props = { view: 'page', useFormMirror: () => settings.configForms.describe().getSnapshot() }
  const render = () => renderLoop(Card, props)
  let tree = await render()
  const button = label => find(tree, node => node.type === 'button' && textOf(node) === label)
  find(tree, node => node.props?.['data-pack'] === 'stay-on-track').props.onClick()
  tree = await render()
  assert.match(textOf(tree), /Every 12 steps/)
  assert.match(textOf(tree), /No extra model call/)
  assert.match(textOf(tree), /0 means unlimited/)
  assert.match(textOf(tree), /DSH tracks tool changes in session history/)
  assert.doesNotMatch(textOf(tree), /tool list can invalidate|Costly: changing the tool/i)
  button('Add to draft').props.onClick()
  tree = await render()
  assert.equal(button('Add to draft').props.disabled, true)
  assert.equal(button('Remove pack').props.disabled, false)
  button('Remove pack').props.onClick()
  tree = await render()
  assert.equal(button('Save').props.disabled, true)
  button('Add to draft').props.onClick()
  tree = await render()
  assert.deepEqual(settings.writes, [])
  await button('Save').props.onClick()
  assert.equal(settings.writes.length, 1)
  assert.equal(settings.writes[0].length, 1)
  assert.deepEqual(settings.writes[0][0].path, ['rules'])
  assert.deepEqual(settings.writes[0][0].value.slice(0, 2), [RULE_A, RULE_B])
  assert.equal(settings.writes[0][0].value[2].id, 'pack-stay-on-track')
})

test('a customized pack is neither overwritten nor silently removed', async () => {
  states = []; refs = []; effects = []
  const settings = settingsHarness({ view: { value: { rules: [{ ...RULE_A, id: 'pack-stay-on-track' }] } } })
  mount(undefined, settings)
  const Card = settings.registered[0].value
  const props = { view: 'page', useFormMirror: () => settings.configForms.describe().getSnapshot() }
  let tree = await renderLoop(Card, props)
  find(tree, node => node.props?.['data-pack'] === 'stay-on-track').props.onClick()
  tree = await renderLoop(Card, props)
  assert.match(textOf(tree), /Customized rules are kept/)
  for (const label of ['Add to draft', 'Remove pack']) {
    assert.equal(find(tree, node => node.type === 'button' && textOf(node) === label).props.disabled, true)
  }
})

test('pack preview warns when an overlapping pack is already active in the draft', async () => {
  states = []; refs = []; effects = []
  const settings = settingsHarness({ view: { value: { rules: [{ ...RULE_A, id: 'pack-code-quality' }] } } })
  mount(undefined, settings)
  const Card = settings.registered[0].value
  const props = { view: 'page', useFormMirror: () => settings.configForms.describe().getSnapshot() }
  let tree = await renderLoop(Card, props)
  find(tree, node => node.props?.['data-pack'] === 'verified-delivery').props.onClick()
  tree = await renderLoop(Card, props)
  assert.match(textOf(tree), /Overlaps with Code Quality/)
})

test('the session panel explains cache, model and wake costs, and honors reduced motion', async () => {
  states = []; refs = []; effects = []
  const rules = ['prefix', 'detached', 'spawn', 'fork'].map((kind, index) => ({
    ...RULE_A, action: index === 0 ? 'stand' : 'steer', prepare: { kind, prompt: 'Review.' },
    id: kind, name: kind, enabled: true,
  }))
  const Dock = mount(commandRemote([]), settingsHarness({ view: { value: { rules, maxAutoTurns: 0 } } }))
  const tree = await openDock(Dock)
  const text = textOf(tree)
  for (const pattern of [/Only no_action and intervene are offered/, /Separate model call/, /New subagent/, /Forked subagent/,
    /runtime context appends a snapshot/, /History replacement can be costly/, /wake an idle agent/, /unlimited wake-ups/, /prefers-reduced-motion:no-preference/]) {
    assert.match(text, pattern)
  }
  assert.doesNotMatch(text, /system prefix can invalidate/)
})

test('the operator switch is on the page and stages its own write', async () => {
  states = []
  refs = []
  effects = []
  const settings = settingsHarness()
  mount(undefined, settings)
  const Card = settings.registered[0].value
  const props = {
    view: 'page',
    form: settings.form,
    useFormMirror: () => settings.configForms.describe().getSnapshot(),
  }
  let tree = await renderLoop(Card, props)
  const toggle = find(tree, (node) => node.props?.id === 'automated-agentTool')
  assert.ok(toggle, 'agent tool switch rendered')
  assert.equal(toggle.props.checked, true)
  assert.match(textOf(tree), /Only you can change this switch/)
  toggle.props.onChange({ target: { checked: false } })
  tree = await renderLoop(Card, props)
  assert.match(textOf(tree), /not registered at all/)
  find(tree, (node) => node.type === 'button' && textOf(node) === 'Save').props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(settings.writes, [[{ op: 'set', path: ['agentTool'], value: false }]])
})

test('the rule editor exposes observe, turn-stopping, subagent toolsets, and tool-pre/post in-seam controls', async () => {
  states = []
  refs = []
  effects = []
  const settings = settingsHarness()
  mount(undefined, settings)
  const Card = settings.registered[0].value
  const props = {
    view: 'page',
    form: settings.form,
    useFormMirror: () => settings.configForms.describe().getSnapshot(),
  }
  let tree = await renderLoop(Card, props)
  // Add a new rule (index 2) and expand it.
  find(tree, (node) => node.type === 'button' && textOf(node) === '+ Add rule').props.onClick()
  tree = await renderLoop(Card, props)
  const when = () => find(tree, (node) => node.props?.id === 'rule-2-when')
  const actionRadio = (value) => find(tree, (node) => node.type === 'input' && node.props?.type === 'radio' && node.props?.name === 'rule-2-action' && node.props?.value === value)

  // Default trigger is manual -> deny/ask/block hidden, observe visible.
  assert.ok(actionRadio('observe'), 'observe action is available')
  assert.equal(actionRadio('deny'), null, 'deny is hidden outside tool-pre')
  assert.equal(actionRadio('block'), null, 'block is hidden outside tool-post')

  // Switch to tool-pre -> deny & ask appear.
  when().props.onChange({ target: { value: 'tool-pre' } })
  tree = await renderLoop(Card, props)
  assert.ok(actionRadio('deny'), 'deny appears on tool-pre')
  assert.ok(actionRadio('ask'), 'ask appears on tool-pre')
  actionRadio('deny').props.onChange()
  tree = await renderLoop(Card, props)
  assert.match(textOf(tree), /Hard gate: synchronously denies every matching tool call/)
  assert.match(textOf(tree), /step coalescing is not applied/)

  // Switching from tool-pre to tool-post resets incompatible deny action back to guide and exposes block + onlyErrors.
  when().props.onChange({ target: { value: 'tool-post' } })
  tree = await renderLoop(Card, props)
  assert.equal(actionRadio('deny'), null)
  assert.ok(actionRadio('block'), 'block appears on tool-post')
  assert.equal(actionRadio('guide').props.checked, true, 'incompatible deny reset to guide')
  const onlyErr = find(tree, (node) => node.type === 'input' && node.props?.type === 'checkbox' && node.props?.['aria-label'] === 'Only when the tool failed')
  assert.ok(onlyErr, 'onlyErrors checkbox rendered for tool-post')
  onlyErr.props.onChange({ target: { checked: true } })
  tree = await renderLoop(Card, props)

  // Switch to turn-stopping and fork preparer with readonly toolset.
  when().props.onChange({ target: { value: 'turn-stopping' } })
  tree = await renderLoop(Card, props)
  const prep = find(tree, (node) => node.props?.id === 'rule-2-preparer')
  prep.props.onChange({ target: { value: 'fork' } })
  tree = await renderLoop(Card, props)
  const toolset = find(tree, (node) => node.props?.id === 'rule-2-prepare-tools')
  assert.ok(toolset, 'subagent toolset selector rendered for fork')
  toolset.props.onChange({ target: { value: 'readonly' } })
  tree = await renderLoop(Card, props)
  assert.match(textOf(tree), /Restricted to readonly tools/)
})

// ---------------------------------------------------------------------------
// Regression coverage for the client fixes: lifecycle, live defaults, command
// encoding, and draft preservation over the real rc.4 form shape.
// ---------------------------------------------------------------------------

const pageProps = (settings) => ({
  view: 'page',
  form: settings.form,
  useFormMirror: () => settings.configForms.describe().getSnapshot(),
})
const buttonIn = (tree, label) => find(tree, (node) => node.type === 'button' && textOf(node) === label)
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

test('the locale dictionary is disposed with the plugin scope and can be registered again', () => {
  states = []; refs = []; effects = []
  const settings = settingsHarness()
  mount(undefined, settings)
  assert.ok(settings.translations.automatedInstructions, 'registered while the plugin is live')
  settings.dispose()
  assert.equal(settings.translations.automatedInstructions, undefined, 'the registration disposer ran')
  // A reload re-applies the plugin; a leaked registration would trip the
  // single-live-registration assertion in the harness.
  mount(undefined, settings)
  assert.ok(settings.translations.automatedInstructions)
  settings.dispose()
})

test('dock commands JSON-encode rule ids, including spaces and quotes', async () => {
  states = []; refs = []; effects = []
  const lines = []
  const id = 'my rule "one"'
  const rule = { ...RULE_A, id, name: 'Spaced rule' }
  const view = { ...VIEW, decisions: { order: [id], byId: { [id]: { rule, enabled: true } } } }
  const props = { sessionId: 's1', useProjection: projectionOf(view) }
  const Dock = mount(commandRemote(lines))
  let tree = await openDock(Dock, props)
  assert.match(textOf(tree), /Spaced rule/)
  const rowButton = (label) => findAll(tree, (node) => node.props?.['aria-label'] === label).at(-1)
  rowButton('Disable').props.onClick()
  tree = await renderLoop(Dock, props)
  rowButton('Run now').props.onClick()
  tree = await renderLoop(Dock, props)
  rowButton('Remove').props.onClick()
  await renderLoop(Dock, props)
  assert.deepEqual(lines.map(([, line]) => line), [
    `/automated disable ${JSON.stringify(id)}`,
    `/automated run ${JSON.stringify(id)}`,
    `/automated remove ${JSON.stringify(id)}`,
  ])
})

test('a refused dock edit keeps the editor open with the host error', async () => {
  states = []; refs = []; effects = []
  const lines = []
  const remote = {
    commands: {
      async execute(sessionId, line) {
        lines.push(line)
        return { ok: true, value: { result: { kind: 'error', text: 'rule rejected by host' } } }
      },
    },
  }
  const Dock = mount(remote)
  let tree = await openDock(Dock)
  findAll(tree, (node) => node.props?.['aria-label'] === 'Edit')[0].props.onClick()
  tree = await renderLoop(Dock, PROPS)
  const save = buttonIn(tree, 'Save changes')
  assert.ok(save, 'editor is open')
  await save.props.onClick()
  tree = await renderLoop(Dock, PROPS)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /^\/automated edit "compact-reminder" \{/)
  assert.match(textOf(tree), /Command failed: rule rejected by host/)
  assert.ok(buttonIn(tree, 'Save changes'), 'the draft stays open for a retry')
})

test('the dock follows accepted profile defaults live and separates empty from unavailable', async () => {
  states = []; refs = []; effects = []
  const settings = settingsHarness()
  const Dock = mount(commandRemote([]), settings)
  let tree = await openDock(Dock)
  assert.match(textOf(tree), /Compaction reminder/)
  assert.match(textOf(tree), /0 of 3 wake-ups used/)

  // A settings save elsewhere publishes a new accepted value; no session
  // event and no command is involved.
  settings.view.value = {
    ...settings.view.value, maxAutoTurns: 5,
    rules: [RULE_A, RULE_B, { ...RULE_A, id: 'later', name: 'Added in settings' }],
  }
  settings.view.revision += 1
  tree = await renderLoop(Dock, PROPS)
  assert.match(textOf(tree), /Added in settings/)
  assert.match(textOf(tree), /0 of 5 wake-ups used/)

  settings.view.value = { ...settings.view.value, rules: [] }
  tree = await renderLoop(Dock, PROPS)
  assert.match(textOf(tree), /No rules in this session\./, 'valid empty list')

  settings.overrides.status = 'loading'
  tree = await renderLoop(Dock, PROPS)
  assert.match(textOf(tree), /Reading this session…/)
  assert.doesNotMatch(textOf(tree), /No rules in this session/)

  settings.overrides.status = 'unavailable'
  tree = await renderLoop(Dock, PROPS)
  assert.match(textOf(tree), /no live view of the rules/)
  assert.doesNotMatch(textOf(tree), /No rules in this session/)
})

test('a refused settings save keeps the draft and sends the revision it was edited at', async () => {
  states = []; refs = []; effects = []
  const settings = settingsHarness({ accepted: false })
  mount(undefined, settings)
  const Card = settings.registered[0].value
  const props = pageProps(settings)
  let tree = await renderLoop(Card, props)
  find(tree, (node) => node.props?.id === 'automated-maxAutoTurns').props.onChange({ target: { value: '5' } })
  tree = await renderLoop(Card, props)
  await buttonIn(tree, 'Save').props.onClick()
  tree = await renderLoop(Card, props)
  assert.deepEqual(settings.revisions, [7])
  assert.match(textOf(tree), /did not accept these changes/)
  assert.equal(find(tree, (node) => node.props?.id === 'automated-maxAutoTurns').props.value, '5')
  assert.equal(buttonIn(tree, 'Save').props.disabled, false, 'the user can retry')
})

test('a failed settings transport keeps the draft and reports the cause', async () => {
  states = []; refs = []; effects = []
  const settings = settingsHarness({ mutate: async () => { throw new Error('socket closed') } })
  mount(undefined, settings)
  const Card = settings.registered[0].value
  const props = pageProps(settings)
  let tree = await renderLoop(Card, props)
  find(tree, (node) => node.props?.id === 'automated-maxAutoTurns').props.onChange({ target: { value: '6' } })
  tree = await renderLoop(Card, props)
  await buttonIn(tree, 'Save').props.onClick()
  tree = await renderLoop(Card, props)
  assert.match(textOf(tree), /Command failed: socket closed/)
  assert.equal(find(tree, (node) => node.props?.id === 'automated-maxAutoTurns').props.value, '6')
})

test('an accepted save adopts the published revision without a false conflict', async () => {
  states = []; refs = []; effects = []
  const settings = settingsHarness()
  mount(undefined, settings)
  const Card = settings.registered[0].value
  const props = pageProps(settings)
  let tree = await renderLoop(Card, props)
  find(tree, (node) => node.props?.id === 'automated-maxAutoTurns').props.onChange({ target: { value: '4' } })
  tree = await renderLoop(Card, props)
  await buttonIn(tree, 'Save').props.onClick()
  tree = await renderLoop(Card, props)
  assert.equal(settings.view.revision, 8)
  assert.doesNotMatch(textOf(tree), /changed elsewhere/)
  assert.equal(find(tree, (node) => node.props?.id === 'automated-maxAutoTurns').props.value, '4')
  assert.equal(buttonIn(tree, 'Save').props.disabled, true, 'nothing left to save')
})

test('a remote update refreshes a clean page and preserves a dirty draft as a conflict', async () => {
  states = []; refs = []; effects = []
  const settings = settingsHarness()
  mount(undefined, settings)
  const Card = settings.registered[0].value
  const props = pageProps(settings)
  let tree = await renderLoop(Card, props)

  // Clean: the new accepted value simply replaces the page.
  settings.view.value = { ...settings.view.value, maxAutoTurns: 9 }
  settings.view.revision += 1
  tree = await renderLoop(Card, props)
  assert.equal(find(tree, (node) => node.props?.id === 'automated-maxAutoTurns').props.value, '9')
  assert.doesNotMatch(textOf(tree), /changed elsewhere/)

  // Dirty: the user's edit survives and saving is held until they choose.
  find(tree, (node) => node.props?.id === 'automated-maxAutoTurns').props.onChange({ target: { value: '2' } })
  tree = await renderLoop(Card, props)
  settings.view.value = { ...settings.view.value, logFirings: true }
  settings.view.revision += 1
  tree = await renderLoop(Card, props)
  assert.match(textOf(tree), /Settings changed elsewhere\. Your unsaved draft has been kept/)
  assert.equal(find(tree, (node) => node.props?.id === 'automated-maxAutoTurns').props.value, '2')
  assert.equal(buttonIn(tree, 'Save').props.disabled, true)

  buttonIn(tree, 'Keep my changed fields').props.onClick()
  tree = await renderLoop(Card, props)
  assert.doesNotMatch(textOf(tree), /changed elsewhere/)
  assert.equal(find(tree, (node) => node.props?.id === 'automated-logFirings').props.checked, true, 'remote change kept')
  await buttonIn(tree, 'Save').props.onClick()
  assert.deepEqual(settings.writes.at(-1), [{ op: 'set', path: ['maxAutoTurns'], value: 2 }])
  assert.equal(settings.revisions.at(-1), 9, 'the rebased draft is saved against the latest revision')
})

test('reloading after a conflict discards the draft for the saved settings', async () => {
  states = []; refs = []; effects = []
  const settings = settingsHarness()
  mount(undefined, settings)
  const Card = settings.registered[0].value
  const props = pageProps(settings)
  let tree = await renderLoop(Card, props)
  find(tree, (node) => node.props?.id === 'automated-maxAutoTurns').props.onChange({ target: { value: '2' } })
  tree = await renderLoop(Card, props)
  settings.view.value = { ...settings.view.value, maxAutoTurns: 11 }
  settings.view.revision += 1
  tree = await renderLoop(Card, props)
  buttonIn(tree, 'Reload saved settings').props.onClick()
  tree = await renderLoop(Card, props)
  assert.equal(find(tree, (node) => node.props?.id === 'automated-maxAutoTurns').props.value, '11')
  assert.doesNotMatch(textOf(tree), /changed elsewhere/)
  assert.deepEqual(settings.writes, [])
})

test('Dock resets open editor draft on sessionId switches and renders session rules when configForms is absent', async () => {
  states = []; refs = []; effects = []
  const lines = []
  const Dock = mount(commandRemote(lines))
  let tree = await openDock(Dock, PROPS)
  findAll(tree, (node) => node.props?.['aria-label'] === 'Edit')[0].props.onClick()
  tree = await renderLoop(Dock, PROPS)
  assert.ok(buttonIn(tree, 'Save changes'), 'editor open in session s1')

  // Switch to session s2 -> editor must close and discard Session s1's draft.
  const propsS2 = { sessionId: 's2', useProjection: projectionOf(VIEW) }
  tree = await renderLoop(Dock, propsS2)
  assert.equal(buttonIn(tree, 'Save changes'), null, 'session switch closes open rule editor')

  // Without configForms (no useProfileDefaults), Dock still registers and renders session-added rules.
  states = []; refs = []; effects = []
  const DockNoForms = mount(commandRemote(lines), { configForms: undefined })
  assert.ok(DockNoForms, 'dock mounts even when configForms is absent')
  const sessionRule = { ...RULE_A, id: 'sess-only', name: 'Session Only' }
  const sessionOnlyView = {
    decisions: { order: ['sess-only'], byId: { 'sess-only': { id: 'sess-only', added: true, rule: sessionRule, enabled: true, removed: false } } },
    delivered: {},
    deliveries: {},
    wakes: 0,
  }
  const treeNoForms = await openDock(DockNoForms, { sessionId: 's3', useProjection: projectionOf(sessionOnlyView) })
  assert.match(textOf(treeNoForms), /Session Only/)
})

test('rule editor validates subagent+spawn/fork, whitespace tool-pre/post filters, clock.at, and keeps withPreparer clean', async () => {
  states = []; refs = []; effects = []
  const settings = settingsHarness()
  mount(undefined, settings)
  const Card = settings.registered[0].value
  const props = pageProps(settings)
  let tree = await renderLoop(Card, props)

  // Add rule 2 and test subagent + fork validation.
  buttonIn(tree, '+ Add rule').props.onClick()
  tree = await renderLoop(Card, props)
  find(tree, (node) => node.props?.id === 'rule-2-message').props.onChange({ target: { value: 'Check child' } })
  tree = await renderLoop(Card, props)
  find(tree, (node) => node.props?.id === 'rule-2-when').props.onChange({ target: { value: 'subagent' } })
  tree = await renderLoop(Card, props)
  find(tree, (node) => node.props?.id === 'rule-2-preparer').props.onChange({ target: { value: 'fork' } })
  tree = await renderLoop(Card, props)
  assert.match(textOf(tree), /child reviewer would trigger its own rule/)

  // Switch preparer back to template -> requires is omitted cleanly (no `requires: []`).
  find(tree, (node) => node.props?.id === 'rule-2-preparer').props.onChange({ target: { value: 'template' } })
  tree = await renderLoop(Card, props)
  find(tree, (node) => node.props?.id === 'rule-2-when').props.onChange({ target: { value: 'manual' } })
  tree = await renderLoop(Card, props)
  await buttonIn(tree, 'Save').props.onClick()
  assert.equal('requires' in settings.writes.at(-1)[0].value[2], false)

  // Whitespace-only tool-pre filters are stripped cleanly instead of reaching Host validation.
  find(tree, (node) => node.props?.id === 'rule-2-when').props.onChange({ target: { value: 'tool-pre' } })
  tree = await renderLoop(Card, props)
  find(tree, (node) => node.props?.['aria-label'] === 'Tool name').props.onChange('   ')
  tree = await renderLoop(Card, props)
  await buttonIn(tree, 'Save').props.onClick()
  const savedPre = settings.writes.at(-1)[0].value[2]
  assert.equal(savedPre.trigger.name, undefined)

  // Clearing daily clock time keeps the input visible and blocks saving empty time.
  states = []; refs = []; effects = []
  const clockSettings = settingsHarness({
    view: { value: { rules: [{ ...RULE_A, id: 'daily', trigger: { kind: 'clock', at: '09:30' } }] } },
  })
  mount(undefined, clockSettings)
  const ClockCard = clockSettings.registered[0].value
  const clockProps = pageProps(clockSettings)
  let clockTree = await renderLoop(ClockCard, clockProps)
  find(clockTree, (node) => node.props?.title === 'Edit rule').props.onClick()
  clockTree = await renderLoop(ClockCard, clockProps)
  const timeInput = find(clockTree, (node) => node.props?.type === 'time')
  assert.ok(timeInput)
  timeInput.props.onChange({ target: { value: '' } })
  clockTree = await renderLoop(ClockCard, clockProps)
  assert.ok(find(clockTree, (node) => node.props?.type === 'time'), 'time input stays visible when cleared')
  assert.match(textOf(clockTree), /Enter a valid daily time/)
})

test('SettingsPage awaitingRevision micro-window edit does not trigger a false conflict when own save lands', async () => {
  states = []; refs = []; effects = []
  let delayedMutateResolve
  const baseSettings = settingsHarness({
    mutate: async (ops) => {
      await new Promise((resolve) => { delayedMutateResolve = resolve })
      for (const op of ops) if (op.op === 'set') baseSettings.view.value[op.path[0]] = op.value
      return true
    },
  })
  mount(undefined, baseSettings)
  const Card = baseSettings.registered[0].value
  const props = pageProps(baseSettings)
  let tree = await renderLoop(Card, props)
  find(tree, (node) => node.props?.id === 'automated-maxAutoTurns').props.onChange({ target: { value: '5' } })
  tree = await renderLoop(Card, props)
  const savePromise = buttonIn(tree, 'Save').props.onClick()
  await settle()
  // Mutate resolves before view.revision bumps (awaitingRevision = true).
  delayedMutateResolve()
  await savePromise
  tree = await renderLoop(Card, props)
  // User edits another field in the micro-window before revision bumps.
  find(tree, (node) => node.props?.id === 'automated-logFirings').props.onChange({ target: { checked: true } })
  tree = await renderLoop(Card, props)
  // Own save's bumped revision arrives.
  baseSettings.view.revision += 1
  tree = await renderLoop(Card, props)
  assert.doesNotMatch(textOf(tree), /changed elsewhere/)
  assert.equal(find(tree, (node) => node.props?.id === 'automated-logFirings').props.checked, true)
})

test('SettingsPage revert()/unset micro-window avoids false conflicts and clears Saved on remote updates', async () => {
  // 1) revert() resolving before revision bumps does not false-conflict when user edits in the micro-window.
  states = []; refs = []; effects = []
  let releaseRevert
  const revertSettings = settingsHarness({
    view: {
      value: { rules: [RULE_A], maxAutoTurns: 9, logFirings: false, agentTool: true },
      user: { maxAutoTurns: 9 },
    },
    mutate: async (ops) => {
      await new Promise((resolve) => { releaseRevert = resolve })
      // Do NOT update view.value or view.revision yet (simulates delayed host mirror).
      assert.deepEqual(ops, [{ op: 'unset', path: ['maxAutoTurns'] }])
      return true
    },
  })
  mount(undefined, revertSettings)
  const RevertCard = revertSettings.registered[0].value
  const revertProps = pageProps(revertSettings)
  let tree = await renderLoop(RevertCard, revertProps)
  const revPromise = buttonIn(tree, 'Revert').props.onClick()
  await settle()
  releaseRevert()
  await revPromise
  tree = await renderLoop(RevertCard, revertProps)
  // User edits logFirings in the micro-window before host publishes reverted defaults.
  find(tree, (node) => node.props?.id === 'automated-logFirings').props.onChange({ target: { checked: true } })
  tree = await renderLoop(RevertCard, revertProps)
  // Host publishes reverted defaults (maxAutoTurns: 3) with bumped revision.
  revertSettings.view.value = { rules: [RULE_A], maxAutoTurns: 3, logFirings: false, agentTool: true }
  revertSettings.view.user = {}
  revertSettings.view.revision += 1
  tree = await renderLoop(RevertCard, revertProps)
  assert.doesNotMatch(textOf(tree), /changed elsewhere/)
  assert.equal(find(tree, (node) => node.props?.id === 'automated-maxAutoTurns').props.value, '3')
  assert.equal(find(tree, (node) => node.props?.id === 'automated-logFirings').props.checked, true)

  // 2) save() unsetting maxAutoTurns does not false-conflict when host fills schema default 3 in micro-window.
  states = []; refs = []; effects = []
  let releaseUnset
  const unsetOkSettings = settingsHarness({
    mutate: async () => {
      await new Promise((resolve) => { releaseUnset = resolve })
      return true
    },
  })
  mount(undefined, unsetOkSettings)
  const UnsetOkCard = unsetOkSettings.registered[0].value
  const unsetOkProps = pageProps(unsetOkSettings)
  tree = await renderLoop(UnsetOkCard, unsetOkProps)
  find(tree, (node) => node.props?.id === 'automated-maxAutoTurns').props.onChange({ target: { value: '' } })
  tree = await renderLoop(UnsetOkCard, unsetOkProps)
  const saveUnset = buttonIn(tree, 'Save').props.onClick()
  await settle()
  releaseUnset()
  await saveUnset
  tree = await renderLoop(UnsetOkCard, unsetOkProps)
  // User edits logFirings before bumped revision arrives with host-filled default maxAutoTurns: 3.
  find(tree, (node) => node.props?.id === 'automated-logFirings').props.onChange({ target: { checked: true } })
  tree = await renderLoop(UnsetOkCard, unsetOkProps)
  unsetOkSettings.view.value = { ...unsetOkSettings.view.value, maxAutoTurns: 3 }
  unsetOkSettings.view.revision += 1
  tree = await renderLoop(UnsetOkCard, unsetOkProps)
  assert.doesNotMatch(textOf(tree), /changed elsewhere/)
  assert.equal(find(tree, (node) => node.props?.id === 'automated-maxAutoTurns').props.value, '3')
  assert.equal(find(tree, (node) => node.props?.id === 'automated-logFirings').props.checked, true)

  // 3) Real remote update arriving while awaitingOps is active clears "Saved" (clean and dirty-conflict).
  states = []; refs = []; effects = []
  let releaseSave
  const unsetSettings = settingsHarness({
    mutate: async () => {
      await new Promise((resolve) => { releaseSave = resolve })
      return true
    },
  })
  mount(undefined, unsetSettings)
  const UnsetCard = unsetSettings.registered[0].value
  const unsetProps = pageProps(unsetSettings)
  tree = await renderLoop(UnsetCard, unsetProps)
  find(tree, (node) => node.props?.id === 'automated-maxAutoTurns').props.onChange({ target: { value: '' } })
  tree = await renderLoop(UnsetCard, unsetProps)
  const save1 = buttonIn(tree, 'Save').props.onClick()
  await settle()
  releaseSave()
  await save1
  tree = await renderLoop(UnsetCard, unsetProps)
  assert.match(textOf(tree), /Saved/)
  // Real remote update (different field changed!) arrives while awaitingOps is active -> clears "Saved".
  unsetSettings.view.value = { ...unsetSettings.view.value, maxAutoTurns: 3, logFirings: true }
  unsetSettings.view.revision += 1
  tree = await renderLoop(UnsetCard, unsetProps)
  assert.doesNotMatch(textOf(tree), /Saved/, 'real remote update clears sticky Saved')
  assert.equal(find(tree, (node) => node.props?.id === 'automated-logFirings').props.checked, true)
})

test('Dock isolates in-flight commands across session switches and keeps + Add when configForms is unavailable', async () => {
  // 1) In-flight command from Session A cannot display errors or close Session B editor after switching.
  states = []; refs = []; effects = []
  let rejectSessionA
  let resolveSessionA
  let callNum = 0
  const remote = {
    commands: {
      async execute(sessionId, line) {
        callNum += 1
        if (callNum === 1) {
          await new Promise((_, reject) => { rejectSessionA = reject })
          return { ok: true, value: { result: { kind: 'success', text: 'ok' } } }
        }
        if (callNum === 2) {
          await new Promise((resolve) => { resolveSessionA = resolve })
          return { ok: true, value: { result: { kind: 'success', text: 'ok' } } }
        }
        return { ok: true, value: { result: { kind: 'success', text: 'ok' } } }
      },
    },
  }
  const Dock = mount(remote)
  let tree = await openDock(Dock, { sessionId: 'sA', useProjection: projectionOf(VIEW) })
  // Start a failing command in Session A.
  const p1 = findAll(tree, (node) => node.props?.['aria-label'] === 'Disable')[0].props.onClick()
  // Switch to Session B before Session A's command settles.
  const propsB = { sessionId: 'sB', useProjection: projectionOf(VIEW) }
  tree = await renderLoop(Dock, propsB)
  rejectSessionA(new Error('Session A blew up'))
  await p1
  tree = await renderLoop(Dock, propsB)
  assert.doesNotMatch(textOf(tree), /Session A blew up/, 'Session A error does not bleed into Session B')

  // Start an edit save in Session B, switch to Session C, open editor in Session C, then resolve Session B's save.
  findAll(tree, (node) => node.props?.['aria-label'] === 'Edit')[0].props.onClick()
  tree = await renderLoop(Dock, propsB)
  const p2 = buttonIn(tree, 'Save changes').props.onClick()
  const propsC = { sessionId: 'sC', useProjection: projectionOf(VIEW) }
  tree = await renderLoop(Dock, propsC)
  findAll(tree, (node) => node.props?.['aria-label'] === 'Edit')[0].props.onClick()
  tree = await renderLoop(Dock, propsC)
  assert.ok(buttonIn(tree, 'Save changes'), 'Session C editor is open')
  resolveSessionA()
  await p2
  tree = await renderLoop(Dock, propsC)
  assert.ok(buttonIn(tree, 'Save changes'), 'late resolve from Session B does not close Session C editor')

  // 2) Removing the sole session rule when configForms is unavailable shows unavailable notice yet keeps + Add.
  states = []; refs = []; effects = []
  const settings = settingsHarness()
  settings.overrides.status = 'unavailable'
  const DockUnavail = mount(commandRemote([]), settings)
  const emptySessionView = { decisions: { order: [], byId: {} }, delivered: {}, deliveries: {}, wakes: 0 }
  const treeUnavail = await openDock(DockUnavail, { sessionId: 'sU', useProjection: projectionOf(emptySessionView) })
  assert.match(textOf(treeUnavail), /no live view of the rules/)
  assert.doesNotMatch(textOf(treeUnavail), /No rules in this session/)
  assert.ok(buttonIn(treeUnavail, '+ Add a rule for this session'), '+ Add remains available when session projection is live')
})

test('RuleEditor/RuleCard fixes: clearing TEXT: message keeps reminder on, clock everyMinutes+invalid at stays fixable, chips carry React keys', async () => {
  // 1) Clearing a TEXT: message preserves reminderOn (wrapper stays undefined).
  states = []; refs = []; effects = []
  const settings = settingsHarness()
  mount(undefined, settings)
  const Card = settings.registered[0].value
  const props = pageProps(settings)
  let tree = await renderLoop(Card, props)

  // Verify RuleCard chips carry explicit React keys.
  const cardSpans = findAll(tree, (node) => node.type === 'span' && node.props?.style?.borderRadius === 999)
  assert.ok(cardSpans.length >= 2, 'rule card chips rendered')
  for (const span of cardSpans) assert.ok(span.props?.key !== undefined, 'every chip has a React key')

  // Open rule 0 (RULE_A, which has TEXT: marker), clear message, then type replacement.
  findAll(tree, (node) => node.props?.title === 'Edit rule')[0].props.onClick()
  tree = await renderLoop(Card, props)
  const msgBox = () => find(tree, (node) => node.props?.id === 'rule-0-message')
  msgBox().props.onChange({ target: { value: '' } })
  tree = await renderLoop(Card, props)
  msgBox().props.onChange({ target: { value: 'Fresh reminder text' } })
  tree = await renderLoop(Card, props)
  await buttonIn(tree, 'Save').props.onClick()
  const savedRule = settings.writes.at(-1)[0].value[0]
  assert.equal(savedRule.wrapper, undefined, 'clearing and replacing TEXT: message must not set wrapper: ""')
  assert.equal(savedRule.prepare.template, 'Fresh reminder text')

  // 2) Clock rule with both everyMinutes and invalid at keeps time input visible and drops invalid at when everyMinutes is edited.
  states = []; refs = []; effects = []
  const badClockSettings = settingsHarness({
    view: { value: { rules: [{ ...RULE_A, id: 'both-clock', trigger: { kind: 'clock', everyMinutes: 15, at: '' } }] } },
  })
  mount(undefined, badClockSettings)
  const ClockCard = badClockSettings.registered[0].value
  const clockProps = pageProps(badClockSettings)
  let clockTree = await renderLoop(ClockCard, clockProps)
  find(clockTree, (node) => node.props?.title === 'Edit rule').props.onClick()
  clockTree = await renderLoop(ClockCard, clockProps)
  assert.ok(find(clockTree, (node) => node.props?.type === 'time'), 'time input is visible when at is invalid alongside everyMinutes')
  assert.match(textOf(clockTree), /Enter a valid daily time/)
  // Editing everyMinutes drops the stale invalid at and allows saving.
  const everyInput = find(clockTree, (node) => node.props?.['aria-label'] === 'Every minutes')
  assert.ok(everyInput)
  everyInput.props.onChange({ target: { value: '20' } })
  clockTree = await renderLoop(ClockCard, clockProps)
  assert.doesNotMatch(textOf(clockTree), /Enter a valid daily time/)
  await buttonIn(clockTree, 'Save').props.onClick()
  assert.deepEqual(badClockSettings.writes.at(-1)[0].value[0].trigger, { kind: 'clock', everyMinutes: 20 })
})

test('the editor offers standing text, commands and trials without mixing up what a rule needs', async () => {
  states = []
  refs = []
  effects = []
  const settings = settingsHarness()
  mount(undefined, settings)
  const Card = settings.registered[0].value
  const props = pageProps(settings)
  let tree = await renderLoop(Card, props)
  const act = async (fn) => { fn(); tree = await renderLoop(Card, props) }
  const field = (name) => find(tree, (node) => node.props?.id === `rule-2-${name}`)
  const radio = (value) => find(tree, (node) => node.props?.type === 'radio' && node.props?.name === 'rule-2-action' && node.props?.value === value)
  const check = (label) => find(tree, (node) => node.props?.type === 'checkbox' && node.props?.['aria-label'] === label)
  const saved = () => settings.writes.at(-1)[0].value[2]
  await act(() => buttonIn(tree, '+ Add rule').props.onClick())
  await act(() => field('message').props.onChange({ target: { value: 'Keep it small.' } }))

  // A standing rule is complete as soon as it is chosen.
  await act(() => field('when').props.onChange({ target: { value: 'always' } }))
  assert.equal(radio('stand').props.checked, true)
  assert.equal(field('message').props.value, 'Keep it small.')
  await act(() => radio('guide').props.onChange())
  assert.match(textOf(tree), /needs Keep in context and a fixed text/)

  // An outcome only some tools can have needs one of them, or none.
  await act(() => field('when').props.onChange({ target: { value: 'tool-result' } }))
  const inputNamed = (label) => find(tree, (node) => node.props?.['aria-label'] === label)
  await act(() => inputNamed('Outcome').props.onChange({ target: { value: 'empty' } }))
  await act(() => inputNamed('Tool name').props.onChange({ target: { value: 'bash' } }))
  assert.match(textOf(tree), /Only grep and glob can have this outcome/)
  await act(() => inputNamed('Tool name').props.onChange({ target: { value: '' } }))
  assert.doesNotMatch(textOf(tree), /can have this outcome/)

  // A message never turns into a command, nor a command into a message.
  await act(() => field('when').props.onChange({ target: { value: 'turn-stopping' } }))
  await act(() => check('Only if files were saved since the last time').props.onChange({ target: { checked: true } }))
  await act(() => field('preparer').props.onChange({ target: { value: 'command' } }))
  assert.equal(field('message').props.value, '')
  assert.match(textOf(tree), /Write the command first\./)
  assert.match(textOf(tree), /Command to run/)
  await act(() => field('message').props.onChange({ target: { value: 'npm test' } }))
  await act(() => check('On trial').props.onChange({ target: { checked: true } }))
  assert.match(textOf(tree), /On trial: it is recorded, not delivered/)
  buttonIn(tree, 'Save').props.onClick()
  await settle()
  const { id, name, ...rule } = saved()
  assert.deepEqual(rule, {
    enabled: true, trigger: { kind: 'turn-stopping', afterEdits: true }, prepare: { kind: 'command', run: 'npm test', timeoutMs: 120000 },
    action: 'guide', coalesce: { everySteps: 1 }, trial: true,
  })
})

test('a pack can be added on trial and still counts as unedited', async () => {
  states = []
  refs = []
  effects = []
  const settings = settingsHarness()
  mount(undefined, settings)
  const Card = settings.registered[0].value
  const props = pageProps(settings)
  let tree = await renderLoop(Card, props)
  find(tree, (node) => node.props?.['data-pack'] === 'hands-off').props.onClick()
  tree = await renderLoop(Card, props)
  buttonIn(tree, 'Add on trial').props.onClick()
  tree = await renderLoop(Card, props)
  assert.equal(buttonIn(tree, 'Add on trial').props.disabled, true)
  assert.equal(buttonIn(tree, 'Remove pack').props.disabled, false)
  assert.match(textOf(tree), /on trial/)
  buttonIn(tree, 'Save').props.onClick()
  await settle()
  const added = settings.writes.at(-1)[0].value.at(-1)
  assert.equal(added.id, 'pack-hands-off')
  assert.equal(added.trial, true)
})
