// Run from the checkout with the DSH shell environment. No profile edits,
// network provider, browser, child AI or credentials are required.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, basename } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'

const { DSH_INSTALL_DIR: install, DSH_NODE_EXECUTABLE: exe } = process.env
assert.ok(install && exe, 'Run from a DSH shell with an installation anchor')
const root = realpathSync(tmpdir())
const tmp = mkdtempSync(join(root, 'dsh-automated-contract-'))
const env = { PATH: process.env.PATH, HOME: process.env.HOME, DSH_HOME:tmp, DSH_INSTALL_DIR:install,
  DSH_NODE_EXECUTABLE:exe, ELECTRON_RUN_AS_NODE:'1' }
const opts = { env, cwd:tmp, encoding:'utf8', timeout:30000, stdio:'pipe' }
try {
  const check = `
    const assert = require('node:assert/strict')
    const load = require('node:module').createRequire(process.env.DSH_INSTALL_DIR+'/package.json')
    const llm = load('@deepseek-ai/dsh-llm')
    const session = load('@deepseek-ai/dsh-session')
    const a = { name:'a' }, b = { name:'b' }
    const addition = llm.createDeveloperMessage({ content:[{type:'tool-addition',toolName:'b'}] })
    const removal = llm.createDeveloperMessage({ content:[{type:'tool-removal',toolName:'a'}] })
    function project(mode, tools, message, additions, active) {
      return llm.projectToolUpdates([message], active, mode, { tools, updates:[{messageId:message.id, additions}] })
    }
    for (const mode of ['addition-only','in-history']) {
      const p = project(mode,[a],addition,[b],[a,b])
      assert.equal(p.tools[1].deferLoading,true)
      assert.equal(p.messages[0].id,addition.id)
    }
    assert.deepEqual(project('in-history',[a,b],removal,[],[b]).tools,[a,b])
    assert.deepEqual(project('addition-only',[a,b],removal,[],[b]).tools,[b])
    assert.deepEqual(project('addition-only',[],addition,[b],[b]).messages,[])
    assert.deepEqual(project(undefined,[a],addition,[b],[a,b]).messages,[])
    const message = llm.createToolResultMessage({callId:'rc1',content:[{type:'text',text:'sample'}]})
    const event = {type:'tool/result',seq:1,data:{message,meta:{path:'/project/src/test.js'}}}
    session.validateSessionEventData(event,'fixture')
    assert.equal(session.deriveEventMessage(event).toolCallId,'rc1')
    console.log('PASS: installed projection modes and tool-result factory')`
  console.log(execFileSync(exe,['-e',check],opts).trim())
  const here = dirname(fileURLToPath(import.meta.url))
  // DSH >= 0.4.1-alpha.1 defaults headless to PTC (run_code). Native-tool passes
  // explicitly opt into tool-registry-native; a dedicated PTC pass below tests
  // the default Agent Mode (run_code) path with no override.
  const installRequire = createRequire(join(install, 'package.json'))
  let hasPtcDefault = false
  try {
    const headlessDir = dirname(installRequire.resolve('@deepseek-ai/dsh-headless/package.json'))
    const headlessPatch = readFileSync(join(headlessDir, 'cordis.patch.yml'), 'utf8')
    hasPtcDefault = /id:\s*tool-registry-ptc[\s\S]*?disabled:\s*false/.test(headlessPatch)
  } catch {
    hasPtcDefault = false
  }
  const nativeModePatch = hasPtcDefault
    ? [{ id: 'tool-registry-native', disabled: false }, { id: 'tool-registry-ptc', disabled: true }]
    : []
  const overlay = JSON.parse(execFileSync(process.execPath,[join(here,'../headless.mjs'),'code-quality'],opts))
  const config = overlay[0].insert[0].config
  config.rules.push(
    {id:'history',trigger:{kind:'steps',every:2},action:'guide',prepare:{kind:'template',template:'history-marker {{conversationWithTools}}'}},
    {id:'snapshot',trigger:{kind:'tool',name:'write'},action:'stand',prepare:{kind:'template',template:'standing-marker'}},
    {id:'prefix',trigger:{kind:'tool',name:'write'},action:'guide',prepare:{kind:'prefix',prompt:'prefix-marker'}},
    {id:'pressure',trigger:{kind:'prompt',over:64000},action:'guide',prepare:{kind:'template',template:'pressure-marker'}},
    {id:'proactive',enabled:false,trigger:{kind:'turn-stop',minPercent:60,minSteps:4},action:'compact',prepare:{kind:'template',template:'compact-marker'}},
  )
  // A local stream waterfall returns synthetic chunks even for auxiliary calls.
  // It validates the host request before transport, not a provider's cache hit.
  const fixture = join(tmp,'fixture.mjs')
  writeFileSync(fixture, `
    import {appendFileSync} from 'node:fs'
    import {createRequire} from 'node:module'
    import {pathToFileURL} from 'node:url'
    const load = createRequire(${JSON.stringify(join(install,'package.json'))})
    const {isAgentLoopRequest} = await import(pathToFileURL(load.resolve('@deepseek-ai/dsh-llm')).href)
    export const inject = ['agents','llm']
    export function apply(ctx) {
      let turn = 0
      ctx.on('llm/stream', (options) => (async function* () {
        const text = options.messages.at(-1).content[0]?.text
        const review = text?.startsWith('prefix-marker') === true
        const first = !review && !options.purpose && ++turn === 1
        appendFileSync(${JSON.stringify(join(tmp,'requests.jsonl'))},JSON.stringify({review, main:isAgentLoopRequest(options), purpose:options.purpose, messages:options.messages, tools:options.tools?.map(t=>t.name), history:!!options.toolHistory})+'\\n')
        if (turn > 3) throw Error('Unexpected self-trigger loop')
        const block = first ? {type:'tool-call',id:'fixture-write',name:'write',arguments:JSON.stringify({file_path:'fixture.txt',content:'local test'})}
          : review ? {type:'tool-call',id:'review-answer',name:'intervene',arguments:JSON.stringify({text:'prefix-response'})}
          : {type:'text',text:'fixture-finished'}
        yield {type:'block-start',index:0,blockType:block.type}
        yield first || review ? {type:'tool-call-delta',index:0,id:block.id,name:block.name,argumentsDelta:block.arguments} : {type:'text-delta',index:0,text:block.text}
        yield {type:'block-end',index:0,block}
        yield {type:'usage',usage:{inputTokens:10,cacheReadTokens:64000,cacheWriteTokens:1,outputTokens:5,totalTokens:64016}}
        yield {type:'finish',reason:{kind:first || review?'tool-calls':'stop'}}
      })())
    }`)
  overlay[0].insert.push({id:'local-automation-stream',name:fixture,config:{}})
  overlay.push(...nativeModePatch)
  const patch=join(tmp,'overlay.yml')
  writeFileSync(patch,JSON.stringify(overlay))
  const output=execFileSync(exe,[join(install,'lib/bin.js'),'headless','--patch',patch,'--json','local fixture'],opts)
  const requests = readFileSync(join(tmp,'requests.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line))
  if (process.env.TRACE_TEST) for (const r of requests) console.log(r.main,r.purpose??(r.review?'review':'main'),r.messages.map(m=>m.source?.ruleId??m.source?.kind??m.role).join(','))
  const main = requests.filter(r=>r.main)
  const reviews = requests.filter(r=>r.review)
  assert.match(output,/fixture-finished/)
  assert.equal(readFileSync(join(tmp,'fixture.txt'),'utf8'),'local test')
  assert.equal(main.length,3,'one extra step to consume a guide queued at the second step boundary')
  const history=main[2].messages.find(m=>m.source?.ruleId==='history').content[0].text
  assert.match(history,/User: "local fixture"\nTool: "write"\nAssistant: "fixture-finished"/)
  assert.doesNotMatch(history,/fixture.txt|local test|pressure-marker/)
  assert.equal(reviews.length,1,'one prefix review')
  assert.deepEqual(reviews[0].messages.slice(0,-1),main[0].messages)
  assert.deepEqual(reviews[0].tools,['no_action','intervene'])
  assert.equal(reviews[0].history,false)
  assert.ok(main.every(r=>r.tools.includes('write') && !r.tools.includes('no_action') && !r.tools.includes('intervene')))
  assert.deepEqual(main[1].messages.slice(0,main[0].messages.length),main[0].messages)
  const additions=main[1].messages.slice(main[0].messages.length)
  const body = msg => msg.content.map(c=>c.text??'').join(' ')
  assert.ok(additions.some(m=>m.source?.kind==='runtime-context' && body(m).includes('standing-marker')))
  for (const marker of ['pressure-marker','prefix-response','Run what you changed through the command']) {
    assert.equal(additions.filter(m=>m.source?.kind==='automated-instruction' && body(m).includes(marker)).length,1,marker)
  }
  console.log('PASS: real headless loop, write result, prompt pressure, appended context, prefix review, stop-only history')

  // Second headless pass: verify Tier 2 features (observe, turn-stopping,
  // tool-pre deny, tool-post additionalContexts, fork readonly tools) and
  // byte-for-byte Prefix KV Cache preservation on the live DSH runtime.
  const tmp2 = mkdtempSync(join(root, 'dsh-automated-tier2-'))
  try {
    const env2 = { ...env, DSH_HOME: tmp2 }
    const opts2 = { ...opts, env: env2, cwd: tmp2 }
    const tier2Rules = [
      { id: 'obs-step', name: 'Observe step', enabled: true, trigger: { kind: 'steps', every: 1 }, action: 'observe', prepare: { kind: 'template', template: 'obs-step-{{step}}' }, coalesce: { everySteps: 1 } },
      { id: 'deny-forbidden', name: 'Deny forbidden', enabled: true, trigger: { kind: 'tool-pre', name: 'write', match: 'forbidden' }, action: 'deny', prepare: { kind: 'template', template: 'denied-forbidden-marker' }, coalesce: { everySteps: 1 } },
      { id: 'post-write', name: 'Post write', enabled: true, trigger: { kind: 'tool-post', name: 'write', match: 'allowed.txt' }, action: 'guide', prepare: { kind: 'template', template: 'post-write-marker {{toolName}}' }, coalesce: { everySteps: 1 } },
      { id: 'stop-gate', name: 'Turn stopping gate', enabled: true, trigger: { kind: 'turn-stopping', maxPerTurn: 1, minSteps: 1 }, action: 'steer', prepare: { kind: 'template', template: 'turn-stopping-marker' }, coalesce: { everySteps: 1 } },
      { id: 'ro-fork', name: 'Readonly fork', enabled: true, trigger: { kind: 'turns', every: 1 }, action: 'observe', prepare: { kind: 'fork', name: 'ro-check', tools: 'readonly', prompt: 'fork-readonly-marker verify' }, coalesce: { everySteps: 1 } },
    ]
    const fixture2 = join(tmp2, 'fixture2.mjs')
    writeFileSync(fixture2, `
      import { appendFileSync } from 'node:fs'
      import { createRequire } from 'node:module'
      import { pathToFileURL } from 'node:url'
      const load = createRequire(${JSON.stringify(join(install, 'package.json'))})
      const { isAgentLoopRequest } = await import(pathToFileURL(load.resolve('@deepseek-ai/dsh-llm')).href)
      export const inject = ['agents', 'llm']
      export function apply(ctx) {
        let mainStep = 0
        ctx.on('llm/stream', (options) => (async function* () {
          const isFork = options.messages.some(m => (m.content?.map?.(c => c.text ?? '').join(' ') ?? '').includes('fork-readonly-marker'))
          const isMain = isAgentLoopRequest(options) && !isFork
          appendFileSync(${JSON.stringify(join(tmp2, 'requests2.jsonl'))}, JSON.stringify({
            isMain, isFork,
            system: options.system,
            tools: options.tools?.map(t => t.name),
            toolHistoryTools: options.toolHistory?.tools?.map(t => t.name),
            messages: options.messages,
          }) + '\\n')
          let block
          if (isFork) {
            block = { type: 'text', text: 'TEXT: fork-ok' }
          } else if (isMain) {
            mainStep += 1
            if (mainStep === 1) block = { type: 'tool-call', id: 't1', name: 'write', arguments: JSON.stringify({ file_path: 'forbidden.txt', content: 'no' }) }
            else if (mainStep === 2) block = { type: 'tool-call', id: 't2', name: 'write', arguments: JSON.stringify({ file_path: 'allowed.txt', content: 'yes' }) }
            else if (mainStep === 3) block = { type: 'text', text: 'first-stop' }
            else block = { type: 'text', text: 'final-done' }
          } else {
            block = { type: 'text', text: 'aux' }
          }
          yield { type: 'block-start', index: 0, blockType: block.type }
          yield block.type === 'tool-call'
            ? { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
            : { type: 'text-delta', index: 0, text: block.text }
          yield { type: 'block-end', index: 0, block }
          yield { type: 'usage', usage: { inputTokens: 100, cacheReadTokens: 500, cacheWriteTokens: 10, outputTokens: 20, totalTokens: 630 } }
          yield { type: 'finish', reason: { kind: block.type === 'tool-call' ? 'tool-calls' : 'stop' } }
        })())
      }`)
    const patch2 = join(tmp2, 'overlay2.yml')
    writeFileSync(patch2, JSON.stringify([{
      insert: [
        { id: 'automated-instructions', name: join(here, '../index.js'), config: { rules: tier2Rules, agentTool: false, logFirings: true } },
        { id: 'local-tier2-fixture', name: fixture2, config: {} },
      ],
    }, ...nativeModePatch]))
    const out2 = execFileSync(exe, [join(install, 'lib/bin.js'), 'headless', '--patch', patch2, '--json', 'tier2 fixture'], opts2)
    const reqs2 = readFileSync(join(tmp2, 'requests2.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    const main2 = reqs2.filter(r => r.isMain)
    const forks2 = reqs2.filter(r => r.isFork)
    const turnStarts = out2.trim().split('\n').map(l => JSON.parse(l)).filter(e => e.type === 'status' && e.phase === 'turn_start')

    assert.equal(turnStarts.length, 1, 'turn-stopping keeps continuation in the same turn')
    assert.equal(main2.length, 4, '4 steps in 1 turn')
    assert.equal(existsSync(join(tmp2, 'forbidden.txt')), false, 'tool-pre denied forbidden write')
    assert.equal(existsSync(join(tmp2, 'allowed.txt')), true, 'allowed write succeeded')
    for (let i = 1; i < main2.length; i++) {
      assert.deepEqual(main2[i].system, main2[i - 1].system, 'main system prefix preserved')
      assert.deepEqual(main2[i].tools, main2[i - 1].tools, 'main tools prefix preserved')
      assert.deepEqual(main2[i].toolHistoryTools, main2[i - 1].toolHistoryTools, 'main toolHistory baseline preserved')
      assert.deepEqual(main2[i].messages.slice(0, main2[i - 1].messages.length), main2[i - 1].messages, 'main messages prefix preserved')
    }
    for (const r of main2) assert.ok(!JSON.stringify(r.messages).includes('obs-step-'), 'observe never enters model messages')
    assert.ok(JSON.stringify(main2[1].messages).includes('denied-forbidden-marker'))
    assert.ok(JSON.stringify(main2[2].messages).includes('post-write-marker write'))
    assert.ok(JSON.stringify(main2[3].messages).includes('turn-stopping-marker'))
    assert.equal(forks2.length, 1, 'readonly fork ran after turn 1')
    assert.equal(forks2[0].tools.includes('write'), false, 'readonly fork excludes write')
    assert.equal(forks2[0].tools.includes('read'), true, 'readonly fork includes read')
    assert.deepEqual(forks2[0].toolHistoryTools, main2[0].tools, 'fork preserves parent toolHistory baseline for KV cache')
    assert.deepEqual(forks2[0].system, main2[0].system, 'fork preserves parent system prompt for KV cache')
    assert.deepEqual(forks2[0].messages.slice(0, main2[0].messages.length), main2[0].messages, 'fork preserves parent message prefix for KV cache')

    // Verify observe wrote to the firing log without breaking DSH session persistence.
    const obsLog = readFileSync(join(tmp2, 'logs', 'automated-instructions.log'), 'utf8')
    assert.match(obsLog, /obs-step-/, 'observe note recorded in firing log')
    const loadPersist = createRequire(join(install, 'package.json'))
    const persist = await import(pathToFileURL(loadPersist.resolve('@deepseek-ai/dsh-session-persistence')).href)
    const ws2 = join(tmp2, 'sessions', readdirSync(join(tmp2, 'sessions'))[0])
    const s2 = join(ws2, readdirSync(ws2)[0])
    const lines2 = zstdDecompressSync(readFileSync(join(s2, 'session.v4.jsonl.zstd'))).toString('utf8').trim().split('\n').map(JSON.parse)
    const validated2 = persist.validateStoredEvents(lines2[0].header ?? lines2[0], lines2.slice(1).map(l => l.event ?? l))
    assert.ok(validated2.length > 0, 'persisted Tier 2 session log validates cleanly')

    console.log('PASS: Tier 2 live loop (observe, turn-stopping, tool-pre/post, readonly fork) with 100% Prefix KV Cache preservation')
  } finally {
    rmSync(tmp2, { recursive: true, force: true })
  }

  // Outcomes pass: the plugin reads what DSH reports about each finished call,
  // and a subagent's calls meet the gates of the session that delegated to it.
  const tmp5 = mkdtempSync(join(root, 'dsh-automated-outcomes-'))
  try {
    const note = (outcome) => ({ id: outcome, trigger: { kind: 'tool-result', outcome }, action: 'guide', prepare: { kind: 'template', template: `outcome-${outcome} {{toolName}}` } })
    const outcomeRules = [
      note('failed'), note('partial'), note('empty'), note('overwrote'),
      { id: 'gate', trigger: { kind: 'tool-pre', name: 'bash', match: 'gated-command' }, action: 'deny', prepare: { kind: 'template', template: 'gate-marker' } },
      { id: 'reviewed', trigger: { kind: 'tool-pre', name: 'bash', match: 'reviewed-command' }, action: 'deny', prepare: { kind: 'spawn', prompt: 'review-prompt' } },
    ]
    const steps = [
      ['bash', { command: 'echo "failed [exit code: 1]. Full formatted result stored at: nowhere"', description: 'only mentions a failure' }],
      ['bash', { command: 'exit 3', description: 'fail' }],
      ['bash', { command: 'yes 0123456789012345678901234567890123456789 | head -c 400000', description: 'long output' }],
      ['glob', { pattern: '**/*.absent' }],
      ['write', { file_path: 'a.md', content: 'one' }],
      ['read', { file_path: 'a.md' }],
      ['write', { file_path: 'a.md', content: 'two' }],
      ['bash', { command: 'seq 1 2600 | sed "s/^/line /" > long.txt; yes "$(printf \'"%.0s\' $(seq 1 200))" | head -200 > quotes.txt; mkdir locked; chmod 555 locked', description: 'make files' }],
      ['grep', { pattern: 'line', path: 'long.txt' }],
      ['grep', { pattern: '"', path: 'quotes.txt' }],
      ['apply_patch', { input: '*** Begin Patch\n*** Add File: added.txt\n+one\n*** Add File: locked/refused.txt\n+two\n*** End Patch' }],
      ['bash', { command: 'sleep 0.2; exit 4', description: 'background', run_in_background: true }],
      ['job_output', { wait: true }],
      ['subagent', { description: 'child', prompt: 'child-prompt' }],
    ]
    const fixture5 = join(tmp5, 'fixture5.mjs')
    writeFileSync(fixture5, `
      import { appendFileSync } from 'node:fs'
      import { createRequire } from 'node:module'
      import { pathToFileURL } from 'node:url'
      const load = createRequire(${JSON.stringify(join(install, 'package.json'))})
      const { isAgentLoopRequest } = await import(pathToFileURL(load.resolve('@deepseek-ai/dsh-llm')).href)
      export const inject = ['agents', 'llm']
      export function apply(ctx) {
        const steps = ${JSON.stringify(steps)}
        const count = new Map()
        let root, job
        ctx.on('tools/result', (exec, result) => {
          job = result.value?.jobId ?? job
          appendFileSync(${JSON.stringify(join(tmp5, 'results5.jsonl'))}, JSON.stringify({ name: exec.name, args: exec.arguments, isError: result.isError, meta: result.meta && { truncated: result.meta.truncated, stopped: result.meta.stopped }, text: result.content.map((block) => block.text ?? '').join('') }) + '\\n')
        })
        ctx.on('llm/stream', (options) => (async function* () {
          const id = String(options.sessionId)
          let call
          if (isAgentLoopRequest(options)) {
            root ??= id
            const n = count.get(id) ?? 0
            count.set(id, n + 1)
            const reviewer = JSON.stringify(options.messages).includes('review-prompt')
            const inChild = ['echo gated-command', 'echo reviewed-command > ran.txt'][n]
            call = id === root ? steps[n]
              : reviewer ? (n === 0 ? ['bash', { command: 'echo reviewed-command by the reviewer', description: 'look' }] : undefined)
                : inChild ? ['bash', { command: inChild, description: 'child call' }] : undefined
            if (call?.[0] === 'job_output') call = [call[0], { ...call[1], job_id: job }]
            appendFileSync(${JSON.stringify(join(tmp5, 'requests5.jsonl'))}, JSON.stringify({ root: id === root, reviewer, n, messages: options.messages }) + '\\n')
            const replyText = reviewer ? 'TEXT: review-marker' : 'done'
            const block = call ? { type: 'tool-call', id: 'o' + id.slice(0, 4) + count.get(id), name: call[0], arguments: JSON.stringify(call[1]) } : { type: 'text', text: replyText }
            yield { type: 'block-start', index: 0, blockType: block.type }
            yield call ? { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments } : { type: 'text-delta', index: 0, text: replyText }
            yield { type: 'block-end', index: 0, block }
            yield { type: 'usage', usage: { inputTokens: 50, outputTokens: 5, totalTokens: 55 } }
            yield { type: 'finish', reason: { kind: call ? 'tool-calls' : 'stop' } }
            return
          }
          const block = { type: 'text', text: 'done' }
          yield { type: 'block-start', index: 0, blockType: block.type }
          yield { type: 'text-delta', index: 0, text: 'done' }
          yield { type: 'block-end', index: 0, block }
          yield { type: 'usage', usage: { inputTokens: 50, outputTokens: 5, totalTokens: 55 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })())
      }`)
    const patch5 = join(tmp5, 'overlay5.yml')
    writeFileSync(patch5, JSON.stringify([{
      insert: [
        { id: 'automated-instructions', name: join(here, '../index.js'), config: { rules: outcomeRules, agentTool: false } },
        { id: 'local-outcomes-fixture', name: fixture5, config: {} },
      ],
    }, ...nativeModePatch]))
    execFileSync(exe, [join(install, 'lib/bin.js'), 'headless', '--patch', patch5, '--json', 'outcomes fixture'], { ...opts, env: { ...env, DSH_HOME: tmp5 }, cwd: tmp5, timeout: 60000 })
    const requests5 = readFileSync(join(tmp5, 'requests5.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    const last = requests5.filter(r => r.root).at(-1).messages
    const seen = JSON.stringify(last).match(/outcome-[a-z]+(?: (?:bash|glob|grep|write|job_output|read|apply_patch))?/g)
    assert.deepEqual(seen, [
      'outcome-failed bash', 'outcome-partial bash', 'outcome-empty glob', 'outcome-overwrote write',
      'outcome-partial grep', 'outcome-failed apply_patch', 'outcome-failed job_output',
    ], 'each outcome is noted once, and output that only mentions one is not')
    const results5 = readFileSync(join(tmp5, 'results5.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    const cut = results5.find((r) => r.name === 'grep' && r.args.path === 'quotes.txt')
    assert.equal(cut.meta.truncated, true, 'DSH cut the search card')
    assert.match(cut.text, /^Found 200 matches/, 'and still gave the model every match, so there is nothing to note')
    const patch = results5.find((r) => r.name === 'apply_patch')
    assert.deepEqual([patch.isError, patch.meta.stopped], [false, true], 'a patch that stops partway is a normal result to DSH')

    const child = requests5.filter(r => !r.root && !r.reviewer)
    assert.ok(child.length >= 2, 'the subagent ran')
    assert.match(JSON.stringify(child.at(-1).messages), /gate-marker/, 'the subagent met the gate of its session')
    assert.match(JSON.stringify(child.at(-1).messages), /review-marker/, 'a gate that asks a reviewer holds in the subagent too')
    assert.equal(existsSync(join(tmp5, 'ran.txt')), false, 'the refused command never ran')
    assert.equal(results5.filter((r) => r.args?.command === 'echo reviewed-command by the reviewer').every((r) => r.isError === false), true, 'the reviewer itself is not reviewed')
    assert.equal(requests5.filter((r) => r.reviewer && r.n === 0).length, 1, 'one review, one reviewer')
    assert.doesNotMatch(JSON.stringify(child.at(-1).messages), /outcome-failed/, 'the subagent got no reminders')
    console.log('PASS: tool outcomes come from DSH facts; session gates hold inside a subagent')
  } finally {
    rmSync(tmp5, { recursive: true, force: true })
  }

  // New packs pass: standing text reaches the first request and returns after a
  // compaction, a failing command speaks with its real exit code and a passing one
  // stays silent, and the Fresh Eyes reviewer starts without the agent's reasoning.
  const tmp6 = mkdtempSync(join(root, 'dsh-automated-packs-'))
  try {
    const { PACKS } = await import(pathToFileURL(join(here, '../lib/packs.js')).href)
    const rules6 = [
      ...['hands-off', 'honest-exit', 'fresh-eyes', 'keep-going'].flatMap((id) => PACKS.find((pack) => pack.id === id).rules),
      { id: 'check', name: 'Check', action: 'steer', trigger: { kind: 'turn-stopping', maxPerTurn: 3, afterEdits: true }, prepare: { kind: 'command', run: 'cat a.md; pwd; test "$(cat a.md)" = two' } },
      { id: 'tidy', trigger: { kind: 'steps', every: 4 }, action: 'compact', prepare: { kind: 'template', template: 'compact now' } },
    ]
    const fixture6 = join(tmp6, 'fixture6.mjs')
    writeFileSync(fixture6, `
      import { appendFileSync } from 'node:fs'
      import { createRequire } from 'node:module'
      import { pathToFileURL } from 'node:url'
      const load = createRequire(${JSON.stringify(join(install, 'package.json'))})
      const { isAgentLoopRequest } = await import(pathToFileURL(load.resolve('@deepseek-ai/dsh-llm')).href)
      export const inject = ['agents', 'llm']
      export function apply(ctx) {
        const count = new Map()
        let root
        const rootSteps = [
          { call: ['write', { file_path: 'a.md', content: 'one' }], text: 'REASONING-MARKER I assume one is right.' },
          { text: 'REASONING-MARKER done' },
          { call: ['read', { file_path: 'a.md' }] },
          { call: ['write', { file_path: 'a.md', content: 'two' }] },
          { text: 'All fixed.' },
        ]
        ctx.on('llm/stream', (options) => (async function* () {
          const id = String(options.sessionId)
          const loop = isAgentLoopRequest(options)
          const review = options.tools?.some((tool) => tool.name === 'no_action')
          let step
          if (loop) {
            root ??= id
            const n = count.get(id) ?? 0
            count.set(id, n + 1)
            step = id === root ? rootSteps[n] ?? { text: 'end' }
              : n === 0 ? { call: ['bash', { command: 'cat a.md', description: 'run it' }] }
                : { text: 'TEXT: a.md says one, the request said two' }
          } else step = review ? { call: ['no_action', { reason: 'finished' }] } : { text: 'summary of earlier work' }
          appendFileSync(${JSON.stringify(join(tmp6, 'requests6.jsonl'))}, JSON.stringify({
            who: !loop ? review ? 'keep-going' : 'summary' : id === root ? 'root' : 'reviewer', tools: options.tools?.map((tool) => tool.name), messages: options.messages,
          }) + '\\n')
          const blocks = [
            ...(step.text ? [{ type: 'text', text: step.text }] : []),
            ...(step.call ? [{ type: 'tool-call', id: 'p' + id.slice(0, 4) + count.get(id), name: step.call[0], arguments: JSON.stringify(step.call[1]) }] : []),
          ]
          for (const [index, block] of blocks.entries()) {
            yield { type: 'block-start', index, blockType: block.type }
            yield block.type === 'text' ? { type: 'text-delta', index, text: block.text } : { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments }
            yield { type: 'block-end', index, block }
          }
          yield { type: 'usage', usage: { inputTokens: 500, outputTokens: 5, totalTokens: 505 } }
          yield { type: 'finish', reason: { kind: step.call ? 'tool-calls' : 'stop' } }
        })())
      }`)
    const patch6 = join(tmp6, 'overlay6.yml')
    writeFileSync(patch6, JSON.stringify([{
      insert: [
        { id: 'automated-instructions', name: join(here, '../index.js'), config: { rules: rules6, agentTool: false, logFirings: true } },
        { id: 'local-packs-fixture', name: fixture6, config: {} },
      ],
    }, ...nativeModePatch]))
    execFileSync(exe, [join(install, 'lib/bin.js'), 'headless', '--patch', patch6, '--json', 'write two into a.md'], { ...opts, env: { ...env, DSH_HOME: tmp6 }, cwd: tmp6, timeout: 60000 })
    const requests6 = readFileSync(join(tmp6, 'requests6.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    if (process.env.TRACE_TEST) for (const r of requests6) console.log(r.who, r.messages.map(m => m.source?.ruleId ?? m.source?.kind ?? m.role).join(','))
    const by = (who) => requests6.filter((r) => r.who === who)
    const said = (request) => JSON.stringify(request.messages)
    const roots6 = by('root')
    for (const marker of ['Do not refactor unrelated code', 'stopping is an acceptable result']) assert.ok(said(roots6[0]).includes(marker), `first request: ${marker}`)
    assert.equal(roots6[2].messages.filter((m) => m.source?.kind === 'runtime-context').length, 1, 'standing text is not repeated at every step')

    const feedback = roots6[2].messages.at(-1).content[0].text
    assert.match(feedback, /exited with code 1\. The end of its output:\n\none/)
    assert.ok(feedback.includes(tmp6), 'the check ran in the session folder')
    assert.match(feedback, /a\.md says one, the request said two/)
    assert.equal(roots6.slice(3).some((r) => r.messages.some((m) => m.source?.ruleId === 'check' && m.source.occurrence.endsWith(':2'))), false, 'a passing check is silent')

    const reviewers = by('reviewer')
    assert.deepEqual(reviewers[0].tools.toSorted(), ['bash', 'glob', 'grep', 'read'])
    assert.match(said(reviewers[0]), /write two into a\.md[\s\S]*a\.md/)
    assert.doesNotMatch(said(reviewers[0]), /REASONING-MARKER|Do not refactor unrelated code/, 'the reviewer starts clean')
    assert.match(said(by('keep-going')[0]), /REASONING-MARKER done/)
    assert.doesNotMatch(said(by('keep-going')[0]), /I assume/)

    const compacted = roots6.findIndex((r) => said(r).includes('summary of earlier work'))
    assert.ok(compacted > 0, 'the conversation was compacted')
    assert.ok(said(roots6[compacted]).includes('Do not refactor unrelated code'), 'standing text is restated after compaction')
    console.log('PASS: standing text, command checks and fresh reviewers work in the live loop')
  } finally {
    rmSync(tmp6, { recursive: true, force: true })
  }

  // Third headless pass: verify live automated_settings in flight — control-plane
  // immunity (apply_pack('safety-guardrails') does not self-block on PRIVATE KEY-----),
  // session scope default (skips operator-only ask rules, activates block rule live
  // for ordinary tools), and 100% Prefix KV Cache preservation.
  const tmp3 = mkdtempSync(join(root, 'dsh-automated-tool-'))
  try {
    const env3 = { ...env, DSH_HOME: tmp3 }
    const opts3 = { ...opts, env: env3, cwd: tmp3 }
    writeFileSync(join(tmp3, 'secret.pem'), '-----BEGIN PRIVATE KEY-----\nMIIE...\n-----END PRIVATE KEY-----\n')
    const fixture3 = join(tmp3, 'fixture3.mjs')
    writeFileSync(fixture3, `
      import { appendFileSync } from 'node:fs'
      import { createRequire } from 'node:module'
      import { pathToFileURL } from 'node:url'
      const load = createRequire(${JSON.stringify(join(install, 'package.json'))})
      const { isAgentLoopRequest } = await import(pathToFileURL(load.resolve('@deepseek-ai/dsh-llm')).href)
      export const inject = ['agents', 'llm']
      export function apply(ctx) {
        let mainStep = 0
        ctx.on('llm/stream', (options) => (async function* () {
          const isMain = isAgentLoopRequest(options)
          if (isMain) {
            appendFileSync(${JSON.stringify(join(tmp3, 'requests3.jsonl'))}, JSON.stringify({
              system: options.system,
              tools: options.tools?.map(t => t.name),
              toolHistoryTools: options.toolHistory?.tools?.map(t => t.name),
              messages: options.messages,
            }) + '\\n')
            mainStep += 1
          }
          let block
          if (isMain && mainStep === 1) {
            block = { type: 'tool-call', id: 's1', name: 'automated_settings', arguments: JSON.stringify({ action: 'apply_pack', id: 'safety-guardrails' }) }
          } else if (isMain && mainStep === 2) {
            block = { type: 'tool-call', id: 's2', name: 'automated_settings', arguments: JSON.stringify({ action: 'list' }) }
          } else if (isMain && mainStep === 3) {
            block = { type: 'tool-call', id: 's3', name: 'automated_settings', arguments: JSON.stringify({ action: 'set', key: 'maxAutoTurns', value: 5 }) }
          } else if (isMain && mainStep === 4) {
            block = { type: 'tool-call', id: 's4', name: 'read', arguments: JSON.stringify({ file_path: 'secret.pem' }) }
          } else if (isMain && mainStep === 5) {
            block = { type: 'tool-call', id: 's5', name: 'automated_settings', arguments: JSON.stringify({ action: 'disable', id: 'op-check' }) }
          } else if (isMain && mainStep === 6) {
            block = { type: 'tool-call', id: 's6', name: 'automated_settings', arguments: JSON.stringify({ action: 'reset' }) }
          } else {
            block = { type: 'text', text: 'tool-pass-done' }
          }
          yield { type: 'block-start', index: 0, blockType: block.type }
          yield block.type === 'tool-call'
            ? { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
            : { type: 'text-delta', index: 0, text: block.text }
          yield { type: 'block-end', index: 0, block }
          yield { type: 'usage', usage: { inputTokens: 100, cacheReadTokens: 400, cacheWriteTokens: 10, outputTokens: 20, totalTokens: 530 } }
          yield { type: 'finish', reason: { kind: block.type === 'tool-call' ? 'tool-calls' : 'stop' } }
        })())
      }`)
    const patch3 = join(tmp3, 'overlay3.yml')
    writeFileSync(patch3, JSON.stringify([{
      insert: [
        { id: 'automated-instructions', name: join(here, '../index.js'), config: { rules: [{ id: 'op-check', trigger: { kind: 'manual' }, action: 'guide', prepare: { kind: 'command', run: 'true' } }], agentTool: true, logFirings: false } },
        { id: 'local-tool-fixture', name: fixture3, config: {} },
      ],
    }, ...nativeModePatch]))
    execFileSync(exe, [join(install, 'lib/bin.js'), 'headless', '--patch', patch3, '--json', 'tool flight fixture'], opts3)
    const main3 = readFileSync(join(tmp3, 'requests3.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.equal(main3.length, 7, '7 steps: apply_pack, list, readonly profile set, blocked read, disable, refused reset, final text')
    // Step 2 sees successful apply_pack result (not self-blocked!) with session scope and skipped ask note.
    const step2Text = JSON.stringify(main3[1].messages.at(-1))
    assert.ok(step2Text.includes('apply_pack [session]: wrote rules'), 'apply_pack succeeded in session scope without self-blocking')
    assert.ok(step2Text.includes('pack-safety-block-private-key'), 'non-ask rules installed')
    assert.ok(step2Text.includes('Skipped interactive \\"ask\\" rule(s)'), 'operator-only ask rules skipped cleanly')
    // Step 3 sees successful list result (not self-blocked even though PRIVATE KEY----- is echoed!).
    const step3Text = JSON.stringify(main3[2].messages.at(-1))
    assert.ok(step3Text.includes('list [session]: no change'), 'list succeeded without self-blocking')
    // Step 4 sees clean AUTOMATED_SETTINGS_READONLY guidance when profile write hits headless overlay.
    const step4Text = JSON.stringify(main3[3].messages.at(-1))
    assert.ok(step4Text.includes('read-only in this headless/overlay deployment'), 'profile write in headless overlay returns clear session-scope guidance')
    // Step 5 sees read(secret.pem) BLOCKED by the live session-scoped pack rule.
    const step5Text = JSON.stringify(main3[4].messages.at(-1))
    assert.ok(step5Text.includes('Blocked read output containing private key material'), 'session-scoped tool-post block enforced on ordinary tools')
    // The agent may switch a command rule off, but a reset cannot switch it back on.
    assert.match(JSON.stringify(main3[5].messages.at(-1)), /disable \[session\]: wrote rules/)
    assert.match(JSON.stringify(main3[6].messages.at(-1)), /A reset would bring back/)
    // Byte-for-byte Prefix KV Cache preserved across all steps.
    for (let i = 1; i < main3.length; i++) {
      assert.deepEqual(main3[i].system, main3[i - 1].system, 'tool-pass system prefix preserved')
      assert.deepEqual(main3[i].tools, main3[i - 1].tools, 'tool-pass tools prefix preserved')
      assert.deepEqual(main3[i].toolHistoryTools, main3[i - 1].toolHistoryTools, 'tool-pass toolHistory preserved')
      assert.deepEqual(main3[i].messages.slice(0, main3[i - 1].messages.length), main3[i - 1].messages, 'tool-pass message prefix preserved')
    }

    // Also boot a real overlay generated directly by `node headless.mjs safety-guardrails`
    // and verify adapted ask->deny emits our explicit headless denial reason.
    const genOverlay = JSON.parse(execFileSync(process.execPath, [join(here, '../headless.mjs'), 'safety-guardrails'], { encoding: 'utf8' }))
    const fixture4 = join(tmp3, 'fixture4.mjs')
    writeFileSync(fixture4, `
      import { createRequire } from 'node:module'
      import { pathToFileURL } from 'node:url'
      const load = createRequire(${JSON.stringify(join(install, 'package.json'))})
      const { isAgentLoopRequest } = await import(pathToFileURL(load.resolve('@deepseek-ai/dsh-llm')).href)
      export const inject = ['agents', 'llm']
      export function apply(ctx) {
        let s = 0
        ctx.on('llm/stream', (options) => (async function* () {
          const isMain = isAgentLoopRequest(options)
          if (isMain) s += 1
          const block = (isMain && s === 1)
            ? { type: 'tool-call', id: 'h1', name: 'bash', arguments: JSON.stringify({ command: 'rm -rf /tmp/never-runs' }) }
            : { type: 'text', text: 'headless-gen-ok' }
          yield { type: 'block-start', index: 0, blockType: block.type }
          yield block.type === 'tool-call'
            ? { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
            : { type: 'text-delta', index: 0, text: block.text }
          yield { type: 'block-end', index: 0, block }
          yield { type: 'usage', usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 } }
          yield { type: 'finish', reason: { kind: block.type === 'tool-call' ? 'tool-calls' : 'stop' } }
        })())
      }`)
    genOverlay[0].insert.push({ id: 'local-headless-gen-fixture', name: fixture4, config: {} })
    genOverlay.push(...nativeModePatch)
    const patch4 = join(tmp3, 'overlay4.yml')
    writeFileSync(patch4, JSON.stringify(genOverlay))
    const out4 = execFileSync(exe, [join(install, 'lib/bin.js'), 'headless', '--patch', patch4, '--json', 'headless gen fixture'], opts3)
    const toolRes4 = out4.trim().split('\n').map(l => JSON.parse(l)).find(e => e.type === 'tool_result' && e.callId === 'h1')
    assert.ok(toolRes4, 'bash tool result captured')
    assert.equal(toolRes4.status, 'error')
    assert.match(toolRes4.result, /Blocked: nobody can approve it in headless mode\./, 'headless.mjs ask->deny gives explicit reason instead of generic APPROVAL_UNAVAILABLE')

    // Verify persisted session log from pass 3 passes DSH validateStoredEvents and
    // restores session-scoped automated_settings changes via tool/result meta.decisions.
    const loadPersist = createRequire(join(install, 'package.json'))
    const persist = await import(pathToFileURL(loadPersist.resolve('@deepseek-ai/dsh-session-persistence')).href)
    const { createSessionState, foldSessionState } = await import(pathToFileURL(join(here, '../lib/core.js')).href)
    const ws3 = join(tmp3, 'sessions', readdirSync(join(tmp3, 'sessions'))[0])
    const sessDirs3 = readdirSync(ws3)
    let foundPack = false
    for (const d of sessDirs3) {
      const file = join(ws3, d, 'session.v4.jsonl.zstd')
      const lines = zstdDecompressSync(readFileSync(file)).toString('utf8').trim().split('\n').map(JSON.parse)
      const validated = persist.validateStoredEvents(lines[0].header ?? lines[0], lines.slice(1).map(l => l.event ?? l))
      const folded = validated.reduce(foldSessionState, createSessionState())
      if (folded.decisions.byId['pack-safety-block-private-key']) foundPack = true
    }
    assert.ok(foundPack, 'session-scoped apply_pack survived persistence and restored cleanly via validateStoredEvents + foldSessionState')

    // Verify real Schemastery Config validation rejects unrunnable rules before save.
    const { Config } = await import(pathToFileURL(join(here, '../index.js')).href)
    assert.ok(Config, 'real Config schema loaded')
    const badCfg = Config['~standard'].validate({
      rules: [{ id: 'bad-tool', trigger: { kind: 'tool', name: '  ' }, prepare: { kind: 'template', template: 'x' }, action: 'guide' }],
    })
    assert.ok(Array.isArray(badCfg.issues) && badCfg.issues.length > 0, 'Config rejects blank tool name')
    assert.equal(Config['~standard'].validate({}).issues, undefined, 'default Config validates cleanly')

    console.log('PASS: live automated_settings & headless.mjs overlay (session scope, readonly guidance, ask->deny reason, persisted fold, Config validation, Prefix KV Cache intact)')
  } finally {
    rmSync(tmp3, { recursive: true, force: true })
  }

  // Default Agent Mode (PTC / run_code) pass on DSH >= 0.4.1-alpha.1:
  // runs headless with NO native override so inner tools execute through
  // run_code, verifying tool/ptc-dispatch-start (tool trigger), tool/ptc-dispatch
  // (file trigger, conversationWithTools, automated_settings fold), tool-pre deny,
  // and tool-post guidance.
  if (hasPtcDefault) {
    const tmpPtc = mkdtempSync(join(root, 'dsh-automated-ptc-'))
    try {
      const envPtc = { ...env, DSH_HOME: tmpPtc }
      const optsPtc = { ...opts, env: envPtc, cwd: tmpPtc, timeout: 60000 }
      const ptcRules = [
        { id: 'ptc-deny', name: 'PTC deny', enabled: true, trigger: { kind: 'tool-pre', name: 'write', match: 'blocked.txt' }, action: 'deny', prepare: { kind: 'template', template: 'ptc-denied-marker' }, coalesce: { everySteps: 1 } },
        { id: 'ptc-post', name: 'PTC post', enabled: true, trigger: { kind: 'tool-post', name: 'write', match: 'ok.txt' }, action: 'guide', prepare: { kind: 'template', template: 'ptc-post-marker {{toolName}}' }, coalesce: { everySteps: 1 } },
        { id: 'ptc-tool', name: 'PTC tool', enabled: true, trigger: { kind: 'tool', name: 'write' }, action: 'guide', prepare: { kind: 'template', template: 'ptc-tool-write-marker {{toolCallId}}' }, coalesce: { everySteps: 1 } },
        { id: 'ptc-file', name: 'PTC file', enabled: true, trigger: { kind: 'file' }, action: 'guide', prepare: { kind: 'template', template: 'ptc-file-marker {{conversationWithTools}}' }, coalesce: { everySteps: 1 } },
        { id: 'ptc-ro-fork', name: 'PTC readonly fork', enabled: true, trigger: { kind: 'turns', every: 1 }, action: 'observe', prepare: { kind: 'fork', name: 'ptc-ro', tools: 'readonly', prompt: 'ptc-ro-fork-marker verify ok.txt' }, coalesce: { everySteps: 1 } },
      ]
      const fixturePtc = join(tmpPtc, 'fixture-ptc.mjs')
      writeFileSync(fixturePtc, `
        import { appendFileSync } from 'node:fs'
        import { createRequire } from 'node:module'
        import { pathToFileURL } from 'node:url'
        const load = createRequire(${JSON.stringify(join(install, 'package.json'))})
        const { isAgentLoopRequest } = await import(pathToFileURL(load.resolve('@deepseek-ai/dsh-llm')).href)
        export const inject = ['agents', 'llm']
        export function apply(ctx) {
          let mainStep = 0
          let forkStep = 0
          ctx.on('llm/stream', (options) => (async function* () {
            const isFork = options.messages.some(m => (m.content?.map?.(c => c.text ?? '').join(' ') ?? '').includes('ptc-ro-fork-marker'))
            const isMain = isAgentLoopRequest(options) && !isFork
            appendFileSync(${JSON.stringify(join(tmpPtc, 'requests-ptc.jsonl'))}, JSON.stringify({
              isMain,
              isFork,
              tools: options.tools?.map(t => t.name),
              messages: options.messages,
            }) + '\\n')
            let block
            if (isFork) {
              forkStep += 1
              if (forkStep === 1) {
                const forkCode = [
                  'const r = await tools.read({ file_path: "ok.txt" });',
                  'let writeBlocked = typeof tools.write === "undefined" ? "stripped" : "present";',
                  'if (typeof tools.write === "function") { try { await tools.write({ file_path: "ro-fail.txt", content: "bad" }); writeBlocked = "escaped"; } catch (e) { writeBlocked = "denied:" + String(e); } }',
                  'inspect("READ_OK:" + JSON.stringify(r) + "|WRITE:" + writeBlocked);',
                ].join('\\n')
                block = { type: 'tool-call', id: 'frc1', name: 'run_code', arguments: JSON.stringify({ code: forkCode, description: 'verify readonly fork in PTC' }) }
              } else {
                block = { type: 'text', text: 'TEXT: fork-ptc-verified' }
              }
            } else if (isMain) {
              mainStep += 1
              if (mainStep === 1) {
                const code = [
                  'let denied = "";',
                  'try { await tools.write({ file_path: "blocked.txt", content: "no" }); } catch (e) { denied = String(e.message || e); }',
                  'await tools.write({ file_path: "ok.txt", content: "ptc-ok" });',
                  'await tools.automated_settings({ action: "apply_pack", id: "hands-off" });',
                  'inspect("DENIED:" + denied);',
                ].join('\\n')
                block = { type: 'tool-call', id: 'rc1', name: 'run_code', arguments: JSON.stringify({ code, description: 'verify automated instructions in PTC mode' }) }
              } else {
                block = { type: 'text', text: 'ptc-finished' }
              }
            } else {
              block = { type: 'text', text: 'aux' }
            }
            yield { type: 'block-start', index: 0, blockType: block.type }
            yield block.type === 'tool-call'
              ? { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
              : { type: 'text-delta', index: 0, text: block.text }
            yield { type: 'block-end', index: 0, block }
            yield { type: 'usage', usage: { inputTokens: 100, cacheReadTokens: 200, outputTokens: 20, totalTokens: 320 } }
            yield { type: 'finish', reason: { kind: block.type === 'tool-call' ? 'tool-calls' : 'stop' } }
          })())
        }`)
      const patchPtc = join(tmpPtc, 'overlay-ptc.yml')
      writeFileSync(patchPtc, JSON.stringify([{
        insert: [
          { id: 'automated-instructions', name: join(here, '../index.js'), config: { rules: ptcRules, agentTool: true, logFirings: false } },
          { id: 'local-ptc-fixture', name: fixturePtc, config: {} },
        ],
      }]))
      execFileSync(exe, [join(install, 'lib/bin.js'), 'headless', '--patch', patchPtc, '--json', 'ptc default fixture'], optsPtc)
      const allPtc = readFileSync(join(tmpPtc, 'requests-ptc.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
      const mainPtc = allPtc.filter(r => r.isMain)
      const forkPtc = allPtc.filter(r => r.isFork)
      assert.deepEqual(mainPtc[0].tools, ['run_code'], 'default 0.4.1-alpha.1 headless declares only run_code')
      assert.equal(existsSync(join(tmpPtc, 'blocked.txt')), false, 'tool-pre denied blocked.txt inside run_code')
      assert.equal(readFileSync(join(tmpPtc, 'ok.txt'), 'utf8'), 'ptc-ok', 'allowed write succeeded inside run_code')
      const step2Json = JSON.stringify(mainPtc[1].messages)
      assert.ok(step2Json.includes('ptc-denied-marker'), 'tool-pre deny reason reached run_code caller')
      assert.ok(step2Json.includes('ptc-post-marker write'), 'tool-post additionalContexts reached run_code caller')
      assert.match(step2Json, /ptc-tool-write-marker rc1:ptc:/, 'tool trigger fired on nested write with subCallId')
      assert.ok(step2Json.includes('ptc-file-marker'), 'file trigger fired on nested write via tool/ptc-dispatch')
      assert.ok(step2Json.includes('Tool: \\"write\\"'), 'conversationWithTools included nested PTC write tool')
      assert.equal(forkPtc.length, 2, 'readonly fork executed run_code in PTC mode')
      assert.equal(existsSync(join(tmpPtc, 'ro-fail.txt')), false, 'readonly fork could not write')
      const forkStep2Json = JSON.stringify(forkPtc[1].messages)
      assert.ok(forkStep2Json.includes('ptc-ok'), 'readonly fork read ok.txt via run_code')
      assert.ok(forkStep2Json.includes('WRITE:stripped') || forkStep2Json.includes('WRITE:denied:'), 'readonly fork stripped or denied write tool')
      // Verify automated_settings inside run_code persisted and folds back cleanly.
      const persist = await import(pathToFileURL(installRequire.resolve('@deepseek-ai/dsh-session-persistence')).href)
      const { createSessionState, foldSessionState } = await import(pathToFileURL(join(here, '../lib/core.js')).href)
      const wsPtc = join(tmpPtc, 'sessions', readdirSync(join(tmpPtc, 'sessions'))[0])
      const sPtc = join(wsPtc, readdirSync(wsPtc)[0])
      const linesPtc = zstdDecompressSync(readFileSync(join(sPtc, 'session.v4.jsonl.zstd'))).toString('utf8').trim().split('\n').map(JSON.parse)
      const validatedPtc = persist.validateStoredEvents(linesPtc[0].header ?? linesPtc[0], linesPtc.slice(1).map(l => l.event ?? l))
      const foldedPtc = validatedPtc.reduce(foldSessionState, createSessionState())
      assert.ok(foldedPtc.decisions.byId['pack-hands-off'], 'automated_settings inside run_code folded cleanly from tool/ptc-dispatch')
      console.log('PASS: default 0.4.1 Agent Mode (PTC / run_code) triggers, tool-pre/post, readonly fork, file/tool views, and automated_settings fold')
    } finally {
      rmSync(tmpPtc, { recursive: true, force: true })
    }
  }
} catch(error) {
  if (error.stdout) console.error(error.stdout.slice(-1200))
  if (error.stderr) console.error(error.stderr.slice(0,900))
  throw error
} finally {
  assert.equal(dirname(realpathSync(tmp)),root)
  assert.match(basename(tmp),/^dsh-automated-contract-[a-zA-Z0-9]+$/)
  rmSync(tmp,{recursive:true})
}
