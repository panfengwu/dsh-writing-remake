import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { apply, TOOL } from './actor-workflow.js'

const WRITER = 'writing-remake', STRUCTURED = 'structured_output'
const scene = { character: '姐姐', situation: '码头，末班渡船停航。她听见弟弟问还等不等。',
  assignedAction: '留在原地，不去问船家。', known: '她平日不愿在弟弟面前认输。' }
const answer = { dialogue: '我去问问。', thought: '她其实不想向船家再开口。', gesture: '攥紧了手里的船票。' }
const text = content => ({ type: 'text', text: content })

function fixture(t, { installGuard = true } = {}) {
  const listeners = new Map(), hostDisposers = [], launches = [], requests = [], disposals = [], scopes = []
  const flags = { output: { stopReason: 'completed', structured: answer } }
  const tools = new Map()
  const registry = { composedPreset: scope => scope.preset }
  const emit = (name, ...args) => listeners.get(name)?.(...args)
  const subagents = {
    rootOf: parent => parent,
    getProvider: () => ({ inheritsParentContext: flags.inherits === true,
      capabilities: { agentPreset: true, outputSchema: true, depthLimit: true } }),
    async startActivation(spec) {
      launches.push(spec)
      await flags.beforeStart?.(spec)
      const scopedDisposers = []
      const acquired = {}
      const definitions = [{ name: 'write' }, { name: TOOL }, { name: STRUCTURED }, { name: 'novel_setting_find' }]
      const child = { id: spec.childId, session: { header: { origin: 'subagent', parentSession: spec.parent.id } },
        ctx: { preset: spec.agentPreset,
          effect(fn) {
            const dispose = fn()
            scopedDisposers.push(dispose)
            return dispose
          },
          tools: {
            setRoot(root) {
              acquired.root = root
              return root.include({ get: name => definitions.find(x => x.name === name), getAll: () => definitions })
            },
            guard(handler) { acquired.guard = handler; return () => {} },
          },
          systemPrompt: {
            section(section) { acquired.boundary = section; return () => {} },
            context(context) { acquired.context = context; return () => {} },
            getSectionOrder: () => 50, getContextOrder: () => 50,
            suppressRuntimeContext() { acquired.suppressed = true; return () => {} },
          },
        } }
      if (!flags.skipChild) emit('agent/created', { agent: child })
      scopes.push(acquired)
      const request = { sessionId: child.id,
        tools: acquired.root?.getAll() ?? [{ name: STRUCTURED }],
        messages: [{ role: 'system', source: { kind: 'system-prompt' }, content: [text(acquired.boundary?.text ?? '')] },
          { role: 'user', source: { kind: 'agent-message', form: 'relay', senderSessionId: spec.parent.id },
            content: [text('Agent lead sent a message: '), ...spec.prompt] }],
      }
      flags.alter?.(request)
      const receive = () => {
        if (!flags.skipCheck) emit('llm/stream', request, () => { requests.push(request) })
      }
      const result = Promise.resolve().then(receive).then(() => flags.resultPromise ?? flags.output)
      return { childId: spec.childId, result, async dispose() {
        disposals.push(spec.childId)
        emit('agent/disposed', { agent: child })
        for (const release of scopedDisposers.splice(0)) release()
      } }
    },
  }
  if (installGuard) apply({ subagents, agentPresets: registry,
    on: (name, fn) => listeners.set(name, fn), effect: fn => hostDisposers.push(fn()),
  }, { mode: 'guard' })
  t.after(() => { for (const close of hostDisposers.splice(0)) close() })
  apply({ subagents, agentPresets: registry, effect: fn => fn(), tools: { register: tool => tools.set(tool.name, tool) } }, { mode: 'writing' })
  const tool = tools.get(TOOL)
  const events = [{ type: 'turn/start', data: { turn: 1 } }]
  const parent = { id: 'writer', ctx: { preset: WRITER }, session: { header: {},
    get seq() { return events.length }, readEvents: async (a, b) => events.slice(a, b),
  } }
  const turn = n => { events.push({ type: 'turn/start', data: { turn: n } }) }
  const execute = (args = scene, extra = {}) => {
    const id = `call-${events.length}`
    const turn = events.findLast(e => e.type === 'turn/start').data.turn
    events.push({ type: 'tool/call', data: { name: TOOL, callId: id, turn } })
    return tool.execute(args, { agent: parent, definition: tool, toolStep: { declares: v => v === tool },
      callId: id, rootCallId: id, signal: new AbortController().signal, ...extra })
  }
  return { flags, subagents, parent, tools, execute, emit, launches, requests, disposals, scopes, turn }
}

test('a fresh actor sees only one actor packet, submits separate fields and cannot write or delegate', async t => {
  const f = fixture(t)
  assert.deepEqual(await f.execute(), { ok: true, character: '姐姐', ...answer })
  const [spec] = f.launches, [scope] = f.scopes, [request] = f.requests
  assert.equal(spec.provider, 'spawn')
  assert.equal(spec.agentPreset, WRITER)
  assert.equal(spec.delivery, 'caller')
  assert.equal(spec.maxDepth, 1)
  assert.match(scope.boundary.text, /如果安排不去，只可在当前位置表演/u)
  assert.equal(scope.boundary.complete, true)
  assert.equal(scope.suppressed, true)
  assert.equal(scope.context.required, false)
  assert.deepEqual(spec.outputSchema.required, ['dialogue', 'thought', 'gesture'])
  assert.equal(spec.outputSchema.additionalProperties, false)
  assert.deepEqual(JSON.parse(spec.prompt[0].text), { 人物: scene.character, 眼下: scene.situation,
    写手安排的行动: scene.assignedAction, 本人已知: scene.known })
  assert.deepEqual(request.tools.map(x => x.name), [STRUCTURED])
  for (const name of ['write', TOOL, 'read', 'subagent', 'novel_setting_find']) assert.ok(scope.guard({ name }))
  assert.equal(scope.guard({ name: STRUCTURED }), undefined)
  assert.deepEqual(f.disposals, [spec.childId])
  assert.equal(f.emit('llm/stream', { sessionId: 'normal' }, () => 'normal request'), 'normal request')
  assert.throws(() => f.emit('llm/stream', request, () => assert.fail('a reused actor request got through')), /未核对/u)
})

test('silence and a small gesture can coexist; absent, invalid and action-setting outputs are not silence', async t => {
  const f = fixture(t)
  f.flags.output = { stopReason: 'completed', structured: { dialogue: '', thought: '', gesture: '抬眼。' } }
  assert.deepEqual(await f.execute(), { ok: true, character: scene.character, dialogue: '', thought: '', gesture: '抬眼。' })
  f.turn(2)
  f.flags.output = { stopReason: 'completed', structured: { dialogue: '', thought: '', gesture: '' } }
  assert.deepEqual(await f.execute(), { ok: true, character: scene.character, dialogue: '', thought: '', gesture: '' })
  for (const [i, output] of [
    { stopReason: 'completed' },
    { stopReason: 'aborted', structured: answer },
    { stopReason: 'completed', structured: { ...answer, action: '走过去向船家问话' } },
    { stopReason: 'completed', structured: { ...answer, gesture: '太'.repeat(170) } },
  ].entries()) {
    f.turn(3 + i)
    f.flags.output = output
    assert.equal((await f.execute()).code, 'NO_RESPONSE')
  }
})

test('preflight rejects the wrong preset, recursive calls, extra context parameters and fork providers', async t => {
  const f = fixture(t)
  assert.equal((await f.execute({ ...scene, wholeNovel: 'author secret' })).code, 'INVALID_INPUT')
  assert.equal((await f.execute(scene, { parent: {} })).code, 'WRONG_SCOPE')
  assert.equal((await f.execute(scene, { callId: 'unlogged', rootCallId: 'unlogged' })).code, 'WRONG_SCOPE')
  f.parent.ctx.preset = 'novel-setting-remake'
  assert.equal((await f.execute()).code, 'WRONG_SCOPE')
  f.parent.ctx.preset = WRITER
  f.parent.session.header.origin = 'subagent'
  assert.equal((await f.execute()).code, 'WRONG_SCOPE')
  delete f.parent.session.header.origin
  f.flags.inherits = true
  assert.equal((await f.execute()).code, 'ISOLATION')
  assert.equal(f.launches.length, 0)
})

test('a writer cannot start an actor if the host guard is absent', async t => {
  const f = fixture(t, { installGuard: false })
  assert.equal((await f.execute()).code, 'ISOLATION')
  assert.equal(f.launches.length, 0)
})

test('send is denied for inherited dialogue, hidden knowledge, extra tools, or missing isolation receipt', async t => {
  const f = fixture(t)
  for (const [i, alter] of [
    req => req.messages.splice(1, 0, { role: 'assistant', content: [text('last plot')] }),
    req => req.messages[1].content.push(text('another character private thoughts')),
    req => req.tools.push({ name: 'read' }),
    req => { req.messages[1].source.senderSessionId = 'other'; },
    req => { req.messages[0].content[0].text = 'writer persona'; },
  ].entries()) {
    f.turn(i+1)
    f.flags.alter = alter
    assert.equal((await f.execute()).ok, false)
  }
  f.turn(6)
  f.flags.alter = undefined
  f.flags.skipCheck = true
  assert.equal((await f.execute()).code, 'ISOLATION')
  assert.equal(f.requests.length, 0)
  assert.equal(f.disposals.length, 6)
})

test('one attempt per character, bounded per turn; a cancelled caller does not call again', async t => {
  const f = fixture(t)
  assert.equal((await f.execute()).ok, true)
  assert.equal((await f.execute({ ...scene, character: ' 姐姐 ' })).code, 'LIMIT')
  assert.equal((await f.execute({ ...scene, character: '弟弟' })).ok, true)
  assert.equal((await f.execute({ ...scene, character: '船家' })).code, 'LIMIT')
  assert.equal(f.launches.length, 2)
  f.turn(2)
  const control = new AbortController(), started = Promise.withResolvers()
  f.flags.beforeStart = () => { started.resolve(); control.abort() }
  const pending = f.execute(scene, { signal: control.signal })
  await started.promise
  assert.equal((await pending).code, 'CANCELLED')
  assert.equal((await f.execute()).code, 'LIMIT')
  assert.equal(f.requests.length, 2)
})

test('cancelling after the model request stops waiting and disposes the child', async t => {
  const f = fixture(t)
  const controller = new AbortController()
  const received = Promise.withResolvers()
  f.flags.resultPromise = new Promise(() => {})
  f.flags.alter = () => received.resolve()
  const answer = f.execute(scene, { signal: controller.signal })
  await received.promise
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.requests.length, 1)
  controller.abort()
  assert.equal((await answer).code, 'CANCELLED')
  assert.deepEqual(f.disposals, [f.launches[0].childId])
})

test('the bundle still has exactly two user-selectable presets and only writing mounts the actor tool', async () => {
  const [yaml, manifest] = await Promise.all([
    readFile(new URL('./cordis.patch.yml', import.meta.url), 'utf8'),
    readFile(new URL('./package.json', import.meta.url), 'utf8').then(JSON.parse),
  ])
  assert.equal(manifest.exports['./actor-workflow'], './actor-workflow.js')
  assert.equal(manifest.exports['./actor-workflow.js'], './actor-workflow.js')
  assert.equal((await import('@local/dsh-writing-remake/actor-workflow.js')).apply, apply)
  assert.equal([...yaml.matchAll(/^\s+name: '@local\/dsh-writing-remake\/actor-workflow\.js'$/gmu)].length, 2)
  assert.deepEqual([...yaml.matchAll(/^    - id: (preset-\S+)$/gmu)].map(m => m[1]), ['preset-writing-remake', 'preset-novel-setting-remake'])
  const [writing, setting] = yaml.split('    - id: preset-novel-setting-remake')
  assert.match(writing, /mode: guard/u)
  assert.match(writing, new RegExp(`allow: \\[read, novel_setting_find, ${TOOL}\\]`, 'u'))
  assert.match(writing, /叫演员前复用本场已有的检索结果；只在缺少会影响这个人物此刻反应的依据时/u)
  assert.match(writing, /只有作者知道的事实由你留着，不当成人物已知。演员不自行查设定/u)
  assert.ok(!setting.includes(TOOL) && !setting.includes('/actor-workflow'))
})
