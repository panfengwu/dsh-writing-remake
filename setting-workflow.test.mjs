import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import test from 'node:test'
import { apply, FILE, FIND, SAVE } from './setting-workflow.js'

const SETTING = 'novel-setting-remake', WRITING = 'writing-remake'
const entry = (title, text, extra = {}) => ({ section: '世界与人物', title, text, status: '已定', ...extra })
const contents = text => [{ type: 'text', text }]
const assistant = content => ({ role: 'assistant', source: { kind: 'model' }, content })
const hostError = code => Object.assign(new Error(code), { code })

function fixture() {
  const files = new Map(), io = [], flags = { readonly: false }
  let version = 0
  const put = (cwd, text) => files.set(join(cwd, FILE), { text, version: `v${++version}` })
  const target = path => ({ targetKey: path, displayPath: path })
  const metadata = path => {
    if (files.has(path)) return { version: files.get(path).version, type: files.get(path).type ?? 'file' }
    if (!path.endsWith(FILE)) return { version: 'dir', type: 'directory' }
  }
  const fs = {
    resolve: async (path, options) => target(flags.redirect?.[path] ?? (options.cwd ? join(options.cwd, path) : path)),
    processPath: t => t.targetKey,
    contains: (parent, child) => dirname(child.targetKey) === parent.targetKey,
    lstat: async (name, { cwd }) => metadata(join(cwd, name)),
    stat: async t => metadata(t.targetKey),
    readBytes: async (t, _signal, max) => {
      io.push(['read', t.targetKey, max])
      const value = Buffer.from(files.get(t.targetKey).text)
      if (value.length > max) throw hostError('FS_TOO_LARGE')
      await flags.afterRead?.(t.targetKey)
      return value
    },
    writeText: async (t, text, intent, signal, policy) => {
      io.push(['write', t.targetKey, intent, policy])
      assert.notEqual(policy.mode, 'read-only')
      assert.ok(intent)
      await flags.beforeWrite?.(t.targetKey)
      signal.throwIfAborted()
      const old = files.get(t.targetKey)
      if (intent.kind === 'createIfAbsent' && old) throw hostError('FS_NOT_OBSERVED')
      if (intent.kind === 'replaceIfVersion' && old?.version !== intent.version) throw hostError('FS_STALE_VERSION')
      put(dirname(t.targetKey), text)
      return { version: files.get(t.targetKey).version }
    },
  }
  const register = mode => {
    const tools = new Map()
    apply({ fs, tools: { register: tool => { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
      effect: fn => fn(), workingDirectory: { get: session => session.cwd, host: session => session.remote },
      sandboxPolicy: { resolve: ({ session }) => ({ workspaceRoot: session.cwd, mode: flags.readonly ? 'read-only' : 'workspace-write' }) },
    }, { mode })
    return tools
  }
  const setting = register('setting'), writing = register('writing')
  return { files, io, flags, put, setting, writing }
}

function sessionFor(cwd, preset = SETTING) {
  const log = []
  return {
    header: { cwd, agentPreset: preset, delegationDepth: 0 }, id: cwd,
    cwd, log,
    get seq() { return log.length },
    async readEvents(a, b) { return log.slice(a, b) },
    isOwnSeq: seq => seq >= 0,
    add(type, data) { log.push({ seq: log.length, type, data }) },
  }
}

function modelCall(session, definition, turn, step = 1, id = `call-${session.seq}`) {
  const { name } = definition
  session.add('step/start', { turn, step })
  session.add('assistant/message', { turn, step, message: assistant([{ type: 'tool-call', id, name, arguments: '{}' }]) })
  session.add('tool/call', { turn, step, callId: id, name, arguments: '{}' })
  return { agent: { session }, callId: id, rootCallId: id, definition, toolStep: { declares: tool => tool === definition }, signal: AbortSignal.timeout(5000) }
}

function start(session, definition, { text = '这版定了，保存', recap = '', source = { kind: 'user', rpcId: 'author' }, ending = 'completed', turn = 2 } = {}) {
  if (recap) {
    session.add('turn/start', { turn: turn - 1 })
    session.add('assistant/message', { turn: turn - 1, message: assistant(contents(recap)) })
    session.add('turn/end', { turn: turn - 1, reason: { kind: ending } })
  }
  session.add('turn/start', { turn })
  session.add('user/message', { role: 'user', source, content: contents(text) })
  return modelCall(session, definition, turn)
}

const save = (f, cwd, items, options = {}) => {
  const t = f.setting.get(SAVE)
  const s = sessionFor(cwd)
  return t.execute({ entries: items }, start(s, t, { text: `就按这版，保存\n\n${items.map(i => i.text).join('\n')}`, ...options }))
}
const find = (f, cwd, args, preset = WRITING) => (preset === WRITING ? f.writing : f.setting).get(FIND)
  .execute(args, { agent: { session: sessionFor(cwd, preset) }, signal: AbortSignal.timeout(5000) })

test('registered modes, explicit approved recap, source location, and CWD isolation', async () => {
  const f = fixture(), t = f.setting.get(SAVE)
  assert.deepEqual([...f.setting.keys()], [FIND, SAVE])
  assert.deepEqual([...f.writing.keys()], [FIND])
  const item = entry('门灯', '沈迟只在开篇前七年见过失火的门楼。', { people: ['沈迟'], events: ['失火'], time: '开篇前七年' })
  const exec = start(sessionFor('/works/a'), t, { recap: `## 本版设定\n\n- ${item.text}\n\n## 没选\n另一个人见过。` })
  assert.deepEqual(await t.execute({ entries: [item] }, exec), { ok: true, status: 'saved', path: FILE, changed: 1 })
  assert.equal(f.io.find(i => i[0] === 'write')[2].kind, 'createIfAbsent')
  const a = await find(f, '/works/a', { people: ['沈迟'], time: '开篇前七年' })
  assert.equal(a.hits[0].timeMatch, '对得上')
  assert.equal(a.hits[0].source.heading, '世界与人物 / 门灯')
  assert.equal(f.files.get(`/works/a/${FILE}`).text.split('\n')[a.hits[0].source.line - 1], item.text)
  assert.deepEqual((await find(f, '/works/b', { people: ['沈迟'] })).hits, [])
  assert.equal((await t.execute({ entries: [item] }, { ...exec, agent: { session: sessionFor('/works/a', WRITING) } })).code, 'WRONG_PRESET')
  assert.ok(f.io.every(e => e[1].endsWith(`/${FILE}`)))
})

test('no inferential approval: untrusted source, quote, child, historical, tool context, and forged arguments', async () => {
  const f = fixture(), t = f.setting.get(SAVE), item = entry('事实', '明日开市。')
  for (const options of [
    { text: '如果我说这版定了，保存会怎样？' }, { text: '这版定了，先别保存' }, { text: '这版定了，保存\n明日开市。' },
    { source: { kind: 'user' } }, { source: { kind: 'user', rpcId: 'remote', principal: { kind: 'other' } } }, { source: { kind: 'goal', rpcId: 'agent' } },
    { source: { kind: 'schedule', rpcId: 'scheduler' } },
  ]) assert.equal((await t.execute({ entries: [item], confirmed: true }, start(sessionFor('/works/a'), t, options))).code, 'NO_APPROVAL')
  const child = sessionFor('/works/a'); child.header.origin = 'subagent'
  assert.equal((await t.execute({ entries: [item] }, start(child, t))).code, 'WRONG_PRESET')
  const continuation = sessionFor('/works/a')
  start(continuation, t)
  continuation.add('turn/end', { turn: 2, reason: { kind: 'completed' } })
  assert.equal((await t.execute({ entries: [item] }, start(continuation, t, { text: '接着聊', turn: 3 }))).code, 'NO_APPROVAL')
  const exec = start(sessionFor('/works/a'), t)
  assert.equal((await t.execute({ entries: [item] }, { ...exec, parent: {} })).code, 'NO_APPROVAL')
  assert.equal((await t.execute({ entries: [item] }, { ...exec, toolStep: undefined })).code, 'NO_APPROVAL')
  assert.equal((await t.execute({ entries: [item] }, { ...exec, callId: 'not-logged', rootCallId: 'not-logged' })).code, 'NO_APPROVAL')
  assert.equal(f.io.length, 0)
})

test('does not persist a rejected choice, outside recap, multiple recaps, accidental substring, or fabricated tags', async () => {
  const f = fixture(), t = f.setting.get(SAVE), item = entry('旧户', '旧户收粮。')
  for (const [recap, code] of [
    ['甲：旧户收粮。\n乙：县吏发给迁户。', 'NO_CONFIRMED_TEXT'],
    ['## 本版设定\n旧户收粮。\n## 本版设定\n县吏发给迁户。', 'NO_CONFIRMED_TEXT'],
    ['```md\n## 本版设定\n旧户收粮。\n```', 'NO_CONFIRMED_TEXT'],
    ['## 本版设定\n- 备选：旧户收粮。', 'NO_CONFIRMED_TEXT'],
    ['## 本版设定\n- **方案A：**旧户收粮。', 'NO_CONFIRMED_TEXT'],
    ['## 本版设定\n### 方案 A（旧户）\n旧户收粮。', 'NO_CONFIRMED_TEXT'],
    ['## 本版设定\n### 方案 B｜替代做法\n旧户收粮。', 'NO_CONFIRMED_TEXT'],
    ['## 本版设定\n### 方案 ｃ（迁户）\n旧户收粮。', 'NO_CONFIRMED_TEXT'],
    ['## 本版设定\n粮未发。\n## 备选\n旧户收粮。', 'UNCONFIRMED_ENTRY'],
    ['## 本版设定\n不可以让旧户收粮。', 'UNCONFIRMED_ENTRY'],
  ]) assert.equal((await t.execute({ entries: [item] }, start(sessionFor('/works/a'), t, { recap }))).code, code)
  assert.equal((await save(f, '/works/a', [{ ...item, people: ['虚构姓名'] }])).code, 'UNSOURCED_TAG')
  assert.equal((await t.execute({ entries: [item] }, start(sessionFor('/works/a'), t, { recap: `## 本版设定\n${item.text}`, ending: 'aborted' }))).code, 'NO_CONFIRMED_TEXT')
  assert.equal(f.io.length, 0)
})

test('partial version is not saved or consumed; a complete retry can proceed in the same turn', async () => {
  const f = fixture(), t = f.setting.get(SAVE)
  const one = entry('户册', '旧户收粮。'), two = entry('工钱', '绳工迟两日领工钱。')
  const s = sessionFor('/works/a')
  const exec = start(s, t, { recap: `## 本版设定\n### 户册\n- ${one.text}\n\n---\n\n### 工钱\n${two.text}` })
  assert.equal((await t.execute({ entries: [one] }, exec)).code, 'INCOMPLETE_VERSION')
  assert.equal(f.io.length, 0)
  const retry = modelCall(s, t, 2, 2)
  assert.equal((await t.execute({ entries: [one, two] }, retry)).changed, 2)
  assert.ok(f.files.get(`/works/a/${FILE}`).text.includes(two.text))
})

test('a workspace move after a recap prevents carrying that recap into another work', async () => {
  const f = fixture(), t = f.setting.get(SAVE), item = entry('户册', '旧户收粮。')
  const s = sessionFor('/works/a')
  const exec = start(s, t, { recap: `## 本版设定\n${item.text}` })
  s.add('workspace-root/change', { cwd: '/works/b' })
  s.cwd = '/works/b'
  assert.equal((await t.execute({ entries: [item] }, exec)).code, 'WORKSPACE_CHANGED')
  assert.equal(f.io.length, 0)
})

test('merges an addition, no-op on repeat, blocks conflicting replacement, permits author-confirmed revision', async () => {
  const f = fixture(), a = entry('户册', '旧户领粮。'), b = entry('点名', '工头逐人点名。'), change = entry('户册', '工粮改按新户册发。')
  assert.equal((await save(f, '/works/a', [a])).status, 'saved')
  assert.equal((await save(f, '/works/a', [b])).status, 'saved')
  assert.equal(f.io.filter(i => i[0] === 'write').at(-1)[2].kind, 'replaceIfVersion')
  const before = f.files.get(`/works/a/${FILE}`).text
  assert.equal((await save(f, '/works/a', [a])).status, 'unchanged')
  assert.equal((await save(f, '/works/a', [change])).code, 'ENTRY_CONFLICT')
  assert.equal((await save(f, '/works/a', [{ ...change, previous: a.text }])).code, 'UNCLEAR_REPLACEMENT')
  assert.equal(f.files.get(`/works/a/${FILE}`).text, before)
  assert.equal((await save(f, '/works/a', [{ ...change, previous: a.text }], { text: `这版定了，保存\n\n更正「户册」：${change.text}` })).status, 'saved')
  const after = f.files.get(`/works/a/${FILE}`).text
  assert.ok(after.includes(b.text) && after.includes(change.text) && !after.includes(a.text))
})

test('protects existing non-managed files, symlinks, moved workspaces and read-only permission', async () => {
  const f = fixture(), a = entry('户册', '旧户领粮。')
  f.put('/works/a', '# 作者现有文件\n')
  assert.equal((await save(f, '/works/a', [a])).code, 'NOT_MANAGED')
  assert.equal(f.files.get(`/works/a/${FILE}`).text, '# 作者现有文件\n')
  f.files.set(`/works/b/${FILE}`, { text: 'link', version: 'v2', type: 'symlink' })
  assert.equal((await save(f, '/works/b', [a])).code, 'NOT_A_FILE')
  f.flags.redirect = { [FILE]: `/works/c/other.md` }
  assert.equal((await save(f, '/works/c', [a])).code, 'OUTSIDE_WORKSPACE')
  delete f.flags.redirect
  f.flags.readonly = true
  assert.equal((await save(f, '/works/c', [a])).code, 'READ_ONLY')
  f.flags.readonly = false
  assert.equal((await save(f, '/works/d', [a])).status, 'saved')
  const t = f.setting.get(SAVE), s = sessionFor('/works/d')
  f.flags.afterRead = () => { s.cwd = '/works/e' }
  assert.equal((await t.execute({ entries: [a] }, start(s, t, { text: `这版定了，保存\n\n${a.text}` }))).code, 'WORKSPACE_CHANGED')
  assert.equal(f.files.has(`/works/e/${FILE}`), false)
})

test('search disambiguates source rows, links explicit events, and never supplies a guessed POV or time match', async () => {
  const f = fixture()
  const items = [
    entry('旧都李青', '旧都李青也叫阿青，曾问过旧账。', { people: ['李青', '阿青'], events: ['旧账'] }),
    entry('驿卒李青', '驿卒李青领过口粮。', { people: ['李青'] }),
    entry('旧账手续', '旧账按现存名册领取。', { events: ['旧账'] }),
    entry('白灯', '开篇前七年白灯损坏。', { time: '开篇前七年' }),
    entry('李青空白', '李青见没见过名单尚不清楚。', { status: '未知', people: ['李青'] }),
    entry('李青所知', '开篇前七年李青只见名单封皮。', { status: '人物所知', people: ['李青'], observer: '李青', time: '开篇前七年' }),
    entry('李青未定位所知', '李青后来听闻有一份抄本。', { status: '人物所知', people: ['李青'], observer: '李青' }),
    entry('刘澄所知', '开篇前七年刘澄知道李青的籍贯。', { status: '人物所知', people: ['刘澄', '李青'], observer: '刘澄', time: '开篇前七年' }),
  ]
  assert.equal((await save(f, '/works/a', items)).status, 'saved')
  const a = await find(f, '/works/a', { people: ['李青'], observer: '李青', time: '开篇前七年' })
  const index = new Map(a.hits.map(x => [x.title, x]))
  assert.deepEqual(new Set(index.keys()), new Set(['旧都李青', '驿卒李青', '旧账手续', '李青空白', '李青所知']))
  assert.equal(index.get('旧都李青').timeMatch, '未知')
  assert.equal(index.get('李青所知').use, '所知者称呼与时点吻合；同名须核是不是同一人')
  assert.equal(index.get('李青空白').use, '仍待定')
  assert.equal(index.get('旧账手续').match, '同一事件关联')
  assert.notEqual(index.get('旧都李青').source.line, index.get('驿卒李青').source.line)
  assert.equal(a.withheld, 2)
  const alias = await find(f, '/works/a', { people: ['阿青'] })
  assert.equal(alias.hits[0].title, '旧都李青')
  assert.ok(!alias.hits.some(x => x.title === '驿卒李青'))
  const wrong = await find(f, '/works/a', { observer: '李青', time: '开篇' })
  assert.ok(!wrong.hits.some(x => x.status === '人物所知'))
  assert.equal((await find(f, '/works/a', { people: ['不存在的人'] })).status, 'unknown')
})

test('guarded concurrency prevents lost updates and does not repeat a used authorization', async () => {
  const f = fixture(), left = entry('甲', '甲说的是实话。'), right = entry('乙', '乙听到钟响。')
  let atWrite = 0, release
  const both = new Promise(resolve => { release = resolve })
  f.flags.beforeWrite = async () => { if (++atWrite === 2) release(); await both }
  const results = await Promise.all([save(f, '/works/a', [left]), save(f, '/works/a', [right])])
  assert.equal(results.filter(x => x.status === 'saved').length, 1)
  assert.equal(results.filter(x => x.code === 'STALE_FILE').length, 1)
  const text = f.files.get(`/works/a/${FILE}`).text
  assert.equal(Number(text.includes(left.text)) + Number(text.includes(right.text)), 1)
  delete f.flags.beforeWrite
  const t = f.setting.get(SAVE), s = sessionFor('/works/b')
  const exec = start(s, t, { text: `这版定了，保存\n\n${left.text}` })
  const result2 = await Promise.all([t.execute({ entries: [left] }, exec), t.execute({ entries: [left] }, exec)])
  assert.equal(result2.filter(x => x.status === 'saved').length, 1)
  assert.equal(result2.filter(x => x.code === 'ALREADY_SAVED').length, 1)
  f.flags.beforeWrite = () => f.put('/works/b', '# external')
  assert.equal((await save(f, '/works/b', [right])).code, 'STALE_FILE')
  assert.equal(f.files.get(`/works/b/${FILE}`).text, '# external')
})

test('the author can look up and correct character knowledge with no scene timestamp; the writer cannot use it', async () => {
  const f = fixture(), cwd = '/works/a'
  const a = entry('名册见闻', '沈迟见过名册封皮。', { status: '人物所知', people: ['沈迟'], observer: '沈迟' })
  assert.equal((await save(f, cwd, [a])).status, 'saved')
  const query = { people: ['沈迟'], observer: '沈迟', time: '开篇' }
  const writer = await find(f, cwd, query)
  assert.deepEqual(writer.hits, [])
  assert.equal(writer.withheld, 1)
  const author = await find(f, cwd, { events: ['名册见闻'] }, SETTING)
  assert.equal(author.hits.length, 1)
  const [old] = author.hits
  assert.equal(old.text, a.text)
  assert.equal(old.timeMatch, '未知')
  assert.equal(old.use, '作者核对用；无依据认定人物在本场已知')
  const newer = '开篇时沈迟只见过名册封皮。'
  assert.equal((await save(f, cwd, [{ ...a, text: newer, time: '开篇', previous: old.text }], {
    text: '这版定了，保存', recap: `## 本版设定\n\n更正「${old.title}」：${newer}`,
  })).status, 'saved')
  const writes = f.io.filter(i => i[0] === 'write').length
  f.flags.readonly = true
  assert.equal((await find(f, cwd, query)).hits[0].text, newer)
  assert.equal(f.io.filter(i => i[0] === 'write').length, writes)
})

test('package locates the local module, presets retain separate roots and the complete local mother prompt', async () => {
  const config = await readFile(new URL('./cordis.patch.yml', import.meta.url), 'utf8')
  const packageInfo = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'))
  assert.equal(packageInfo.exports['./setting-workflow'], './setting-workflow.js')
  assert.equal(packageInfo.exports['./setting-workflow.js'], './setting-workflow.js')
  assert.equal((await import('@local/dsh-writing-remake/setting-workflow.js')).apply, apply)
  assert.equal([...config.matchAll(/^\s+name: '@local\/dsh-writing-remake\/setting-workflow\.js'$/gmu)].length, 2)
  const [writing, setting] = config.split(/^    - id: preset-novel-setting-remake$/mu)
  assert.ok(writing.includes('偷懒') && writing.includes('世界观语态'))
  assert.ok(writing.includes('allow: [read, novel_setting_find, novel_actor_response]') && !writing.includes(SAVE))
  assert.ok(setting.includes('allow: [read, novel_setting_find, novel_setting_save]'))
  const body = setting.split('              prefix: |-\n')[1].split('\n\n                ## 在重制版里保存')[0]
  const embedded = body.split('\n').map(x => x.startsWith(' '.repeat(16)) ? x.slice(16) : x).join('\n').trimEnd()
  try {
    const source = await readFile(new URL('../小说设定提示词.md', import.meta.url), 'utf8')
    assert.equal(embedded, source.trimEnd())
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    // A standalone checkout does not include the workspace's separate original.
    assert.equal(createHash('sha256').update(embedded).digest('hex'), '9b3d166e614c0aec74fd44590c1cc3ef695679fd54b2641dff82c3f67d408e03')
  }
})
