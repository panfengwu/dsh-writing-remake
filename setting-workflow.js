import { isAbsolute, join } from 'node:path'

export const FILE = '作品设定.md'
export const SAVE = 'novel_setting_save'
export const FIND = 'novel_setting_find'
const MARK = '<!-- dsh-novel-setting:v1 -->\n# 作品设定\n'
const META = '<!-- setting: '
const MAX_BYTES = 512 * 1024
const MAX_ENTRIES = 800
const BUTTON = /^(?:(?:这版定了|这版确定|就按这版|这版确认)[，,、。\s]+(?:请)?保存|(?:请)?保存(?:这版|已定设定|设定))[。！!]?$/u
const NOT_FINAL = /^\s*(?:(?:[-*+]\s+|#{1,6}\s+|\d+[.)、]\s*|>\s*)+)?(?:\*\*|【)?(?:备选|待选|未采用|候选|未选|未确认|未来情节|大纲草案|方案\s*[甲乙丙丁一二三四A-Z0-9]+)(?=\s|[:】()|]|\*|$)/iu
const scope = Object.freeze({ setting: 'novel-setting-remake', writing: 'writing-remake' })
const statuses = ['已定', '人物所知', '未知']
export const inject = ['tools', 'fs', 'workingDirectory', 'sandboxPolicy']

class SettingError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}
const fail = (code, message) => { throw new SettingError(code, message) }
const detail = (s, max = 90) => typeof s === 'string' && !!s && s.length <= max && s === s.trim() && !/[\u0000-\u001f\u007f<>]/u.test(s)
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const only = (value, keys) => object(value) && Object.keys(value).every(k => keys.includes(k))
const key = text => text.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ')
const identity = ({ section, title }) => `${key(section)}\n${key(title)}`
const list = items => items === undefined || Array.isArray(items) && items.length <= 12 && items.every(v => detail(v, 50))
const unique = items => [...new Map(items.map(t => [key(t), t])).values()]
const length = value => Buffer.byteLength(value, 'utf8')

function record(input) {
  const fields = ['section', 'title', 'text', 'status', 'people', 'events', 'time', 'observer']
  if (!only(input, fields) || !detail(input.section) || !detail(input.title)
    || !statuses.includes(input.status) || !list(input.people) || !list(input.events)
    || typeof input.text !== 'string' || !input.text.trim() || input.text !== input.text.trim()
    || length(input.text) > 6000 || /[\u0000\r]|<!--|-->/u.test(input.text) || /^#{1,6}\s/mu.test(input.text)
    || input.time !== undefined && !detail(input.time, 50)
    || input.observer !== undefined && (!detail(input.observer, 50) || input.status !== '人物所知')) {
    fail('INVALID_ENTRY', '设定条目格式不清；正文须来自可保存原文，段落里不用嵌套标题。')
  }
  const out = {
    section: input.section, title: input.title, text: input.text, status: input.status,
    people: unique(input.people ?? []), events: unique(input.events ?? []),
    ...(input.time === undefined ? {} : { time: input.time }),
    ...(input.observer === undefined ? {} : { observer: input.observer }),
  }
  const text = key(out.text)
  if ([...out.people, ...out.events, out.time, out.observer].some(term => term !== undefined && !text.includes(key(term)))) {
    fail('UNSOURCED_TAG', '人物、事件、时点和所知者只能标已经写在该条原文里的词，未写的省略。')
  }
  return out
}

function render(items) {
  const groups = new Map()
  for (const entry of items) {
    const k = key(entry.section)
    const group = groups.get(k) ?? []
    group.push(entry)
    groups.set(k, group)
  }
  const chunks = [MARK]
  for (const group of groups.values()) {
    chunks.push(`\n## ${group[0].section}\n`)
    for (const { title, text, status, people, events, time, observer } of group) {
      const meta = { status, people, events, ...(time === undefined ? {} : { time }), ...(observer === undefined ? {} : { observer }) }
      const json = JSON.stringify(meta).replace(/--/gu, '\\u002d\\u002d')
      chunks.push(`\n### ${title}\n${META}${json} -->\n${text}\n`)
    }
  }
  return chunks.join('')
}

function parse(text) {
  if (!text.startsWith(MARK)) fail('NOT_MANAGED', `${FILE} 已存在，但不是此工具整理的文件；未改动原文件。`)
  const items = [], ids = new Set()
  const lines = text.split('\n')
  let section
  for (let i = 2; i < lines.length;) {
    const line = lines[i++]
    if (!line) continue
    if (line.startsWith('## ')) { section = line.slice(3); continue }
    if (!line.startsWith('### ') || !section || !lines[i]?.startsWith(META) || !lines[i].endsWith(' -->')) {
      fail('UNRECOGNIZED', `${FILE} 有无法识别的手改格式；未改动原文件。`)
    }
    const start = i + 2
    const meta = JSON.parse(lines[i++].slice(META.length, -4))
    const body = []
    while (i < lines.length && !/^#{1,6}\s/u.test(lines[i])) body.push(lines[i++])
    const item = record({ ...meta, section, title: line.slice(4), text: body.join('\n').trimEnd() })
    if (ids.has(identity(item)) || items.length >= MAX_ENTRIES) fail('INVALID_FILE', '设定条目重复或超出数量上限；未改动。')
    ids.add(identity(item))
    items.push({ item, line: start })
  }
  if (render(items.map(({ item }) => item)) !== text) fail('UNRECOGNIZED', `${FILE} 格式已变化；未改动原文件。`)
  return items
}

function approvedSource(latest, preceding) {
  const raw = latest.replace(/\r\n/gu, '\n').trim()
  const [command, ...rest] = raw.split('\n')
  if (!BUTTON.test(command.trim())) return undefined
  if (rest.length) {
    // If supplied, the author text must be explicitly separated from the command.
    if (rest[0] !== '') return undefined
    return rest.join('\n').trim()
  }
  const lines = preceding?.replace(/\r\n/gu, '\n').split('\n') ?? []
  const headers = []
  let fence
  for (let i = 0; i < lines.length; i++) {
    const match = /^\s{0,3}(`{3,}|~{3,})(.*)$/u.exec(lines[i])
    if (match && (!fence || match[1][0] === fence[0] && match[1].length >= fence.length && !match[2].trim())) {
      fence = fence ? undefined : match[1]
      continue
    }
    if (!fence && /^## 本版设定\s*$/u.test(lines[i])) headers.push(i)
  }
  if (headers.length !== 1) return ''
  const start = headers[0] + 1
  const end = lines.findIndex((line, i) => i >= start && /^#{1,2}\s/u.test(line))
  return lines.slice(start, end < 0 ? undefined : end).join('\n').trim()
}

/** Keep whole source lines, so e.g. 「不确定他是否知道」 cannot be cut down to 「他知道」. */
const sourceLines = source => source.split('\n').map(line => line.trim().replace(/^(?:[-*+]\s+|\d+[.)、]\s+)/u, ''))
const decoration = line => !line || /^(?:#{1,6}\s|(?:-{3,}|\*{3,}|_{3,})$)/u.test(line)
function approvedLinesFor(lines, text) {
  const exact = text.split('\n'), found = new Set()
  for (let i = 0; i <= lines.length - exact.length; i++) {
    if (exact.every((line, offset) => line === lines[i + offset])) {
      exact.forEach((_, offset) => found.add(i + offset))
    }
  }
  return found
}

const blocksText = message => Array.isArray(message?.content)
  ? message.content.filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n') : ''

/** Admit only a currently executing, logged direct Web user request; no model-supplied IDs or approval flags. */
async function authorization(session, exec) {
  if (exec.parent || !exec.toolStep || typeof exec.toolStep.declares !== 'function'
    || !exec.toolStep.declares(exec.definition) || !exec.callId || exec.callId !== exec.rootCallId
    || typeof session.readEvents !== 'function' || !Number.isSafeInteger(session.seq)) return undefined
  const end = session.seq
  const events = await session.readEvents(Math.max(0, end - 512), end)
  const start = events.findLastIndex(event => event.type === 'turn/start' || event.type === 'turn/end')
  if (start < 0 || events[start].type !== 'turn/start') return undefined
  const turn = events[start].data.turn
  const active = events.slice(start + 1)
  const call = active.find(event => event.type === 'tool/call' && event.data.callId === exec.callId)
  if (!call || call.data.turn !== turn || call.data.name !== SAVE || !session.isOwnSeq(call.seq)) return undefined
  const model = active.find(event => event.type === 'assistant/message' && event.data.turn === turn && event.data.step === call.data.step
    && event.seq < call.seq && event.data.message?.source?.kind === 'model'
    && event.data.message.content?.some(b => b.type === 'tool-call' && b.id === exec.callId && b.name === SAVE))
  if (!model) return undefined
  const latest = active.findLast(event => event.type === 'user/message' && event.seq < call.seq
    && ['user', 'retry', 'goal', 'schedule'].includes(event.data.source?.kind))
  const s = latest?.data?.source
  if (!latest || !session.isOwnSeq(latest.seq) || latest.data.role !== 'user' || s.kind !== 'user'
    || typeof s.rpcId !== 'string' || !s.rpcId || s.principal !== undefined
    || latest.data.content?.some(b => b.type !== 'text')) return undefined
  // Ensure the referenced recap was the last completed preceding assistant reply, not a tool batch or an earlier branch.
  const previous = events.slice(0, start)
  const boundary = previous.findLastIndex(e => e.type === 'turn/end')
  const preceding = boundary < 0 || previous[boundary].data.reason?.kind !== 'completed' ? undefined
    : previous.slice(0, boundary).findLast(e => e.type === 'assistant/message' && e.data.turn === previous[boundary].data.turn
      && !e.data.interrupted && e.data.message?.source?.kind === 'model' && session.isOwnSeq(e.seq))
  const currentText = blocksText(latest.data)
  const source = approvedSource(currentText, blocksText(preceding?.data.message))
  if (source === undefined) return undefined
  const sourceSeq = /\r?\n\r?\n/u.test(currentText) ? latest.seq : preceding?.seq ?? latest.seq
  if (events.some(event => event.seq > sourceSeq && event.type === 'workspace-root/change')) {
    fail('WORKSPACE_CHANGED', '定案后工作区已变化，请在对应作品的会话中保存。')
  }
  return { text: source, turn }
}

async function workspace(ctx, exec, mode) {
  const session = exec.agent?.session
  if (!session || session.header?.agentPreset !== scope[mode] || session.header.origin === 'subagent'
    || (session.header.delegationDepth ?? 0) !== 0) fail('WRONG_PRESET', '此操作只适用于对应的重制版主会话。')
  if (exec.host != null || ctx.workingDirectory.host(session) != null) fail('NONLOCAL', '此工具只支持本机作品工作区。')
  const cwd = ctx.workingDirectory.get(session)
  if (!isAbsolute(cwd) || !session.header.cwd) fail('NO_WORKSPACE', '没有绑定作品工作区；未读取或保存。')
  const assertCurrent = () => {
    exec.signal.throwIfAborted()
    if (ctx.workingDirectory.get(session) !== cwd || ctx.workingDirectory.host(session) != null) {
      fail('WORKSPACE_CHANGED', '会话工作区已变化，未完成这次设定操作。')
    }
  }
  const resolve = async () => {
    assertCurrent()
    const roots = await ctx.fs.resolve(cwd, { signal: exec.signal })
    const lst = await ctx.fs.lstat(FILE, { cwd }, exec.signal)
    if (lst && lst.type !== 'file') fail('NOT_A_FILE', `${FILE} 不是普通文件；不读写链接或目录。`)
    const target = await ctx.fs.resolve(FILE, { cwd, signal: exec.signal })
    if (target.targetKey === roots.targetKey || !ctx.fs.contains(roots, target)
      || ctx.fs.processPath(target) !== join(ctx.fs.processPath(roots), FILE)) {
      fail('OUTSIDE_WORKSPACE', '目标不是本作品工作区的固定设定文件。')
    }
    assertCurrent()
    return { target, lst }
  }
  const resolved = await resolve()
  return { cwd, ...resolved, resolve, assertCurrent }
}

async function load(ctx, place, signal) {
  const { target, lst } = place
  if (!lst) return { entries: [], version: undefined }
  const info = await ctx.fs.stat(target, signal)
  if (!info || info.type !== 'file' || !info.version || info.version !== lst.version) fail('STALE_FILE', '读取时设定文件发生变化；未保存。')
  const bytes = await ctx.fs.readBytes(target, signal, MAX_BYTES)
  const again = await ctx.fs.stat(target, signal)
  if (again?.version !== info.version) fail('STALE_FILE', '读取时设定文件发生变化；未保存。')
  return { entries: parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), version: info.version }
}

const result = (code, message) => ({ ok: false, code, message })
function explain(error) {
  if (error instanceof SettingError) return result(error.code, error.message)
  switch (error?.code) {
    case 'FS_STALE_VERSION': case 'FS_NOT_OBSERVED': case 'FS_ALREADY_EXISTS': case 'FS_EXISTS': case 'FS_SAME_TARGET':
      return result('STALE_FILE', '设定文件在操作期间已变化；未覆盖，请重新查看。')
    case 'FS_TOO_LARGE': return result('TOO_LARGE', '设定文件过大；没有读取全库或写入。')
    case 'FS_SANDBOX_DENIED': return result('READ_ONLY', '当前工作区权限不允许这次操作。')
    default: return result('HOST_ERROR', '宿主未能完成设定操作；请先检查作品设定文件，不要盲目重试。')
  }
}

function select(args, entries, mode) {
  if (!only(args, ['people', 'events', 'time', 'observer']) || !list(args.people) || !list(args.events)
    || args.time !== undefined && !detail(args.time, 50) || args.observer !== undefined && !detail(args.observer, 50)) {
    fail('INVALID_QUERY', '请给出本场的人物、事件、时点或视角人物，不传文件路径。')
  }
  const people = unique([...(args.people ?? []), ...(args.observer ? [args.observer] : [])]).map(key)
  const events = unique(args.events ?? []).map(key)
  const time = args.time === undefined ? undefined : key(args.time)
  if (!people.length && !events.length && !time) fail('EMPTY_QUERY', '缺本场线索；不会返回整部作品的设定。')
  const directQuery = people.length + events.length > 0
  const ranked = entries.map(row => {
    const { item } = row
    const personTags = item.people.map(key), eventTags = item.events.map(key)
    const content = key(`${item.title}\n${item.text}`)
    const explicit = people.filter(v => personTags.includes(v)).length * 4 + events.filter(v => eventTags.includes(v)).length * 4
    const lexical = [...people, ...events].filter(v => content.includes(v)).length
    const timeMatch = time === undefined || item.time === undefined ? '未知' : key(item.time) === time ? '对得上' : '未核对上'
    const matched = explicit + lexical
    const score = matched + (timeMatch === '对得上' && (matched || !directQuery) ? 2 : 0)
    const canUseAsKnown = item.status === '人物所知' && args.observer !== undefined && item.observer !== undefined
      && key(item.observer) === key(args.observer) && timeMatch === '对得上'
    return { ...row, score, timeMatch, canUseAsKnown }
  }).sort((a, b) => b.score - a.score || a.line - b.line)
  const direct = ranked.filter(r => r.score > 0)
  // One hop only, via an explicit event tag of a directly matched, dated-compatible fact. Never infer identity by a shared name.
  const links = new Set(direct.filter(r => r.score >= 4 && r.item.status === '已定' && r.timeMatch !== '未核对上')
    .slice(0, 4).flatMap(r => r.item.events.map(key)))
  const related = directQuery ? ranked.filter(r => r.score === 0 && r.item.status === '已定'
    && r.timeMatch !== '未核对上' && r.item.events.some(t => links.has(key(t)))).slice(0, 4) : []
  const scored = [...direct, ...related]
  const hits = []
  let withheld = 0, returnedBytes = 0
  for (const { item, line, timeMatch, canUseAsKnown, score } of scored) {
    const unverifiedKnowledge = item.status === '人物所知' && !canUseAsKnown
    if (mode === 'writing' && unverifiedKnowledge) { withheld++; continue }
    if (hits.length >= 12 || returnedBytes + length(item.text) > 12000) continue
    returnedBytes += length(item.text)
    hits.push({ ...item, timeMatch, match: score === 0 ? '同一事件关联' : '直接匹配',
      use: canUseAsKnown ? '所知者称呼与时点吻合；同名须核是不是同一人'
        : unverifiedKnowledge ? '作者核对用；无依据认定人物在本场已知'
          : item.status === '未知' ? '仍待定' : '作者层资料，不等于人物已知',
      source: { path: FILE, line, heading: `${item.section} / ${item.title}` } })
  }
  return { ok: true, status: hits.length ? 'found' : 'unknown', hits, withheld, truncated: hits.length + withheld < scored.length,
    ...(hits.length ? {} : { message: '没有能提供的相关条目；没查到不等于事情没有发生。' }) }
}

const str = description => ({ type: 'string', description })
const strs = description => ({ type: 'array', items: { type: 'string' }, maxItems: 12, description })
const schema = (properties, required = []) => ({ type: 'object', additionalProperties: false, properties, required })
const output = { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] }
const notes = {
  section: str('简短自选分类，如人物关系、时间线、编年史；沿用既有分类时保持原名。'),
  title: str('条目短标题，同一条长期使用同一标题；含消歧时用原文已确认的身份或时点。'),
  text: str('逐字摘自本轮作者明确列出的已定文字，或前一答复的「本版设定」。'),
  status: { type: 'string', enum: statuses, description: '客观已定、指定人物在该时点所知，或作者明确留白。' },
  people: strs('正文已有的人物姓名或别名；各别名必须在本条原文中出现。'),
  events: strs('正文已有的事件、物件、地点或议题关键词。'),
  time: str('原文已有的时点；没有则不填，不猜。'),
  observer: str('「人物所知」条目的所知者；须在原文出现。'),
  previous: str('有明确更正时，填检索返回的同名旧条目完整正文（逐字）；新增不填。'),
}

export function apply(ctx, { mode } = {}) {
  if (!['setting', 'writing'].includes(mode)) return
  const consumed = new WeakMap()
  ctx.effect(() => ctx.tools.register({
    name: FIND, description: mode === 'setting'
      ? '按线索核对这部作品的已存设定；回传旧条目和文件行号，不写文件。'
      : '按本场线索查这部作品已经保存的设定；回传相关条目和文件行号，不写文件。',
    parameters: schema({ people: strs('相关人物，可带已知的不同称呼。'),
      events: strs(mode === 'setting' ? '事件、物件、地点或原条目标题，用于定位旧正文。' : '本场相关事件、物件或地点词。'),
      time: str('本场时点，用原设定的称呼；不确定则省略。'), observer: str('本场视角人物；只在所知者和时点明确吻合时提供人物已知。') }), output,
    async execute(args, exec) {
      try {
        const place = await workspace(ctx, exec, mode)
        const { entries } = await load(ctx, place, exec.signal)
        place.assertCurrent()
        return select(args, entries, mode)
      } catch (error) { return explain(error) }
    },
  }))
  if (mode !== 'setting') return
  ctx.effect(() => ctx.tools.register({
    name: SAVE, description: '作者明确定案并要求保存时，整理已确定的条目到本作品设定；不保存未选方案。',
    parameters: schema({ entries: { type: 'array', maxItems: 50, items: schema(notes, ['section', 'title', 'text', 'status']) } }, ['entries']), output,
    async execute(args, exec) {
      try {
        const session = exec.agent?.session
        if (!session || session.header?.agentPreset !== scope.setting || session.header.origin === 'subagent'
          || (session.header.delegationDepth ?? 0) !== 0) fail('WRONG_PRESET', '只能从小说设定主会话保存。')
        const requestCwd = ctx.workingDirectory.get(session)
        const auth = await authorization(session, exec)
        if (!auth) fail('NO_APPROVAL', '未收到当前作者明确的保存指令，未写入。')
        if (!auth.text || length(auth.text) > 60000 || auth.text.split('\n').some(line => NOT_FINAL.test(line.normalize('NFKC')) || /^\s*(?:```|~~~|>)/u.test(line))) {
          fail('NO_CONFIRMED_TEXT', '这次没有一份明确可保存的定案内容。只需说清选了哪一版，未选方案不会写入。')
        }
        if (consumed.get(session) === auth.turn) fail('ALREADY_SAVED', '这轮保存指令已经用过；没有再次写入。')
        if (!only(args, ['entries']) || !Array.isArray(args.entries) || !args.entries.length || args.entries.length > 50) {
          fail('INVALID_ENTRIES', '缺少已定条目或条目过多；没有写入。')
        }
        const lines = sourceLines(auth.text), covered = new Set()
        const changes = args.entries.map(input => {
          if (!object(input)) fail('INVALID_ENTRY', '条目格式不清。')
          const { previous, ...values } = input
          const item = record(values)
          const corrected = approvedLinesFor(lines, `更正「${item.title}」：${item.text}`)
          const original = approvedLinesFor(lines, item.text)
          if (!corrected.size && !original.size) fail('UNCONFIRMED_ENTRY', `「${item.title}」的正文不在作者确认的版本里，未保存。`)
          if (previous !== undefined && (typeof previous !== 'string' || !corrected.size)) {
            fail('UNCLEAR_REPLACEMENT', `「${item.title}」需要明确是更正旧设定，不会自动盖掉旧内容。`)
          }
          for (const line of [...corrected, ...original]) covered.add(line)
          return { item, previous }
        })
        if (lines.some((line, n) => !decoration(line) && !covered.has(n))) {
          fail('INCOMPLETE_VERSION', '还有已确认正文没有整理进条目；没有保存任何内容。在本轮补齐后可再试，不用作者重新确认。')
        }
        if (new Set(changes.map(c => identity(c.item))).size !== changes.length) fail('DUPLICATE_ENTRY', '这次给了同名条目两种说法；未保存。')
        const place = await workspace(ctx, exec, mode)
        if (place.cwd !== requestCwd) fail('WORKSPACE_CHANGED', '会话工作区已变化，未保存。')
        const basis = await load(ctx, place, exec.signal)
        const merged = new Map(basis.entries.map(({ item }) => [identity(item), item]))
        let changed = 0
        for (const { item, previous } of changes) {
          const k = identity(item), old = merged.get(k)
          if (old && JSON.stringify(old) === JSON.stringify(item)) continue
          if (old ? previous !== old.text : previous !== undefined) fail('ENTRY_CONFLICT', `「${item.title}」与现有内容不同；保留旧稿。请先定位这一处差别。`)
          merged.set(k, { ...item, section: [...merged.values()].find(v => key(v.section) === key(item.section))?.section ?? item.section })
          changed++
        }
        if (merged.size > MAX_ENTRIES) fail('TOO_LARGE', '作品设定条目过多；未覆盖旧稿。')
        const text = render(merged.values())
        if (length(text) > MAX_BYTES) fail('TOO_LARGE', '整理结果过大；未覆盖旧稿。')
        const current = await place.resolve()
        if (current.target.targetKey !== place.target.targetKey || current.lst?.version !== basis.version) {
          fail('STALE_FILE', '目标文件已变化；没有覆盖。')
        }
        const policy = ctx.sandboxPolicy.resolve({ session })
        if (!['workspace-write', 'danger-full-access'].includes(policy?.mode)) fail('READ_ONLY', '当前会话只读；未保存设定。')
        // No await between spending the same-turn grant and dispatching the single guarded write.
        if (consumed.get(session) === auth.turn) fail('ALREADY_SAVED', '这轮保存指令已经用过；没有再次写入。')
        place.assertCurrent()
        consumed.set(session, auth.turn)
        if (!changed) return { ok: true, status: 'unchanged', path: FILE, changed: 0 }
        await ctx.fs.writeText(current.target, text, basis.version === undefined ? { kind: 'createIfAbsent' }
          : { kind: 'replaceIfVersion', version: basis.version }, exec.signal, policy)
        return { ok: true, status: 'saved', path: FILE, changed }
      } catch (error) { return explain(error) }
    },
  }))
}
