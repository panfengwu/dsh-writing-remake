import { isAbsolute, join } from 'node:path'

export const FILE = '作品设定.md'
export const SAVE = 'novel_setting_save'
export const FIND = 'novel_setting_find'
const MARK = '<!-- dsh-novel-setting:v1 -->\n# 作品设定\n'
const META = '<!-- setting: '
const MAX_BYTES = 512 * 1024
const MAX_ENTRIES = 800
const MAX_HITS = 12
const MAX_HIT_BYTES = 12000
const HISTORY_PAGE_SIZE = 2
const BUTTON = /^(?:(?:这版定了|这版确定|就按这版|这版确认)[，,、。\s]+(?:请)?保存|(?:请)?保存(?:这版|已定设定|设定))[。！!]?$/u
// Recognize explicit draft labels, including ordinals; this is not an intent classifier.
const NOT_FINAL = /^\s*(?:[-*+]\s+|#{1,6}\s+|(?:\d+|[一二三四五六七八九十]+)[.)、]\s*|>\s*)*(?:\*\*|__|【)?(?:(?:待选|备选|候选|可选|待定|未定)(?:方案|设定)?(?:\s*(?:第\s*)?[甲乙丙丁戊己庚辛壬癸一二三四五六七八九十百零〇两A-Z0-9]+(?:号|项)?)?|未采用|未选|未确认|未来情节|大纲草案|方案\s*[甲乙丙丁戊己庚辛壬癸一二三四五六七八九十百零〇两A-Z0-9]+)(?=\s|[:】()|、.]|\*|__|$)/iu
const scope = Object.freeze({ setting: 'novel-setting-remake', writing: 'writing-remake' })
const statuses = ['已定', '人物所知', '未知']
export const inject = ['tools', 'fs', 'workingDirectory', 'sandboxPolicy', 'agentPresets']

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
const sameConfirmed = (a, b) => ['section', 'title', 'text', 'status', 'observer', 'time'].every(k => a[k] === b[k])
const list = (items, max = 50) => items === undefined || Array.isArray(items) && items.length <= 12 && items.every(v => detail(v, max))
const unique = items => [...new Map(items.map(t => [key(t), t])).values()]
const length = value => Buffer.byteLength(value, 'utf8')
const validBody = text => typeof text === 'string' && !!text && text === text.trim()
  && length(text) <= 6000 && !/[\u0000\r]|<!--|-->/u.test(text) && !/^#{1,6}\s/mu.test(text)

function record(input) {
  const fields = ['section', 'title', 'text', 'status', 'people', 'events', 'time', 'observer']
  if (!only(input, fields) || !detail(input.section) || !detail(input.title)
    || !statuses.includes(input.status) || !list(input.people) || !list(input.events)
    || !validBody(input.text)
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
  // Observer and time come from the confirmed status line, matched on save.
  const text = key(out.text), observer = out.observer === undefined ? undefined : key(out.observer)
  if (out.people.map(key).some(name => name !== observer && !text.includes(name))
    || out.events.some(term => !text.includes(key(term)))) {
    fail('UNSOURCED_TAG', '人物索引只取正文中的名字或已定所知者；事件索引只取正文里的词。')
  }
  return out
}

function render(items) {
  const groups = new Map()
  for (const row of items) {
    const k = key(row.item.section)
    const group = groups.get(k) ?? []
    group.push(row)
    groups.set(k, group)
  }
  const chunks = [MARK]
  for (const group of groups.values()) {
    chunks.push(`\n## ${group[0].item.section}\n`)
    for (const { item: { title, text, status, people, events, time, observer }, history } of group) {
      const meta = { status, people, events, ...(time === undefined ? {} : { time }), ...(observer === undefined ? {} : { observer }),
        ...(history.length ? { history } : {}) }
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
    const stored = JSON.parse(lines[i++].slice(META.length, -4))
    if (!object(stored)) fail('INVALID_FILE', '设定条目的保存格式有误；未改动。')
    const { history = [], ...meta } = stored
    if (!Array.isArray(history) || !history.every(validBody)) fail('INVALID_FILE', '更正历史格式有误；未改动。')
    const body = []
    while (i < lines.length && !/^#{1,6}\s/u.test(lines[i])) body.push(lines[i++])
    const item = record({ ...meta, section, title: line.slice(4), text: body.join('\n').trimEnd() })
    if (ids.has(identity(item)) || items.length >= MAX_ENTRIES) fail('INVALID_FILE', '设定条目重复或超出数量上限；未改动。')
    ids.add(identity(item))
    items.push({ item, line: start, history })
  }
  if (render(items) !== text) fail('UNRECOGNIZED', `${FILE} 格式已变化；未改动原文件。`)
  return items
}

const trimBlankLines = text => text.replace(/^(?:[^\S\n]*\n)+|(?:\n[^\S\n]*)+$/gu, '')

function approvedSource(input, seqAtInput, preceding) {
  const raw = trimBlankLines(input.replace(/\r\n/gu, '\n'))
  const [command, ...rest] = raw.split('\n')
  if (!BUTTON.test(command.trim())) return undefined
  if (rest.length) {
    if (rest[0] !== '') return undefined
    const lines = trimBlankLines(rest.join('\n')).split('\n')
    // Direct submissions must be an explicit final block, not loose prose or a draft.
    const text = lines[0] === '## 本版设定' && !lines.slice(1).some(line => /^#{1,2}\s/u.test(line))
      ? trimBlankLines(lines.slice(1).join('\n')) : ''
    return { text, seq: seqAtInput }
  }
  const seq = preceding?.seq ?? seqAtInput
  const lines = blocksText(preceding?.data.message).replace(/\r\n/gu, '\n').split('\n')
  const headers = []
  let fence, parentHeading
  for (let i = 0; i < lines.length; i++) {
    const match = /^\s{0,3}(`{3,}|~{3,})(.*)$/u.exec(lines[i])
    if (match && (!fence || match[1][0] === fence[0] && match[1].length >= fence.length && !match[2].trim())) {
      fence = fence ? undefined : match[1]
      continue
    }
    if (fence) continue
    const parent = /^ {0,3}#\s+(.+)$/u.exec(lines[i])
    if (parent) parentHeading = parent[1].trim()
    if (/^## 本版设定\s*$/u.test(lines[i])) headers.push({ at: i, parentHeading })
  }
  if (headers.length !== 1 || (headers[0].parentHeading && headers[0].parentHeading !== '作品设定')) return { text: '', seq }
  const start = headers[0].at + 1
  const end = lines.findIndex((line, i) => i >= start && /^#{1,2}\s/u.test(line))
  return { text: trimBlankLines(lines.slice(start, end < 0 ? undefined : end).join('\n')), seq }
}

const entrySeparator = ' / '
const unusable = line => NOT_FINAL.test(line.normalize('NFKC')) || /^\s*(?:```|~~~|>)/u.test(line)

// The canonical unit is an author-visible entry, never a match to free-floating text.
function confirmedRows(source) {
  const lines = source.split('\n')
  const rows = new Map()
  for (let i = 0; i < lines.length;) {
    if (!lines[i].trim()) { i++; continue }
    const header = /^### (更正：)?(.+)$/u.exec(lines[i++])
    if (!header) fail('NO_CONFIRMED_TEXT', '本版须以「### 分类 / 标题」分条，未写入。')
    const labels = header[2].split(entrySeparator)
    const [section, title] = labels
    if (labels.length !== 2 || !detail(section) || !detail(title) || [section, title].some(unusable)) {
      fail('NO_CONFIRMED_TEXT', '条目分类、标题或定案范围不清，未写入。')
    }
    let status = '已定', observer, time
    while (i < lines.length && !lines[i].trim()) i++
    if (lines[i]?.startsWith('#### ')) {
      const info = lines[i++].slice(5)
      if (info === '未知') status = '未知'
      else if (info.startsWith('时点：') && detail(info.slice(3), 50)) time = info.slice(3)
      else if (info.startsWith('人物所知：')) {
        const fields = info.slice(5).split(entrySeparator)
        observer = fields[0]
        time = fields[1]
        if (fields.length > 2 || !detail(observer, 50) || time !== undefined && !detail(time, 50)) {
          fail('NO_CONFIRMED_TEXT', '须明确所知者；如标时点，须在所知者后写明。')
        }
        status = '人物所知'
      } else fail('NO_CONFIRMED_TEXT', '本版条目含无法识别的状态或时点，未写入。')
    }
    const start = i
    while (i < lines.length && !/^#{1,6}\s/u.test(lines[i])) i++
    const text = trimBlankLines(lines.slice(start, i).join('\n'))
    if (!validBody(text) || text.split('\n').some(unusable)) fail('NO_CONFIRMED_TEXT', '本版含空条目、备选或非定案正文，未写入。')
    const item = { section, title, text, status, observer, time, correction: !!header[1] }
    const id = identity(item)
    if (rows.has(id)) fail('DUPLICATE_ENTRY', '确认稿含重复的分类与标题，未写入。')
    rows.set(id, item)
  }
  return rows
}

const blocksText = message => Array.isArray(message?.content)
  ? message.content.filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n') : ''

function directWebInput(events) {
  const event = events.findLast(event => event.type === 'user/message'
    && ['user', 'retry', 'goal', 'schedule'].includes(event.data.source?.kind))
  const data = event?.data, source = data?.source
  return data?.role === 'user' && source?.kind === 'user'
    && typeof source.rpcId === 'string' && source.rpcId && source.principal === undefined
    && !data.content?.some(block => block.type !== 'text')
    ? { event, text: blocksText(data) } : undefined
}

/** Admit only a logged call and the current direct Web author input. */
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
  const inputs = active.filter(event => event.seq < call.seq)
  const latest = directWebInput(inputs)
  if (!latest || !inputs.includes(latest.event) || !session.isOwnSeq(latest.event.seq)) return undefined
  // Ensure the referenced recap was the last completed preceding assistant reply, not a tool batch or an earlier branch.
  const previous = events.slice(0, start)
  const boundary = previous.findLastIndex(e => e.type === 'turn/end')
  const preceding = boundary < 0 || previous[boundary].data.reason?.kind !== 'completed' ? undefined
    : previous.slice(0, boundary).findLast(e => e.type === 'assistant/message' && e.data.turn === previous[boundary].data.turn
      && !e.data.interrupted && e.data.message?.source?.kind === 'model' && session.isOwnSeq(e.seq))
  const source = approvedSource(latest.text, latest.event.seq, preceding)
  if (!source) return undefined
  if (events.some(event => event.seq > source.seq && event.type === 'workspace-root/change')) {
    fail('WORKSPACE_CHANGED', '定案后工作区已变化，请在对应作品的会话中保存。')
  }
  return { text: source.text, turn }
}

function requireModeSession(ctx, exec, mode) {
  const agent = exec.agent, session = agent?.session
  // The session header retains its creation preset after a blank session is recomposed.
  if (!session?.header || session.header.origin === 'subagent' || (session.header.delegationDepth ?? 0) !== 0
    || !agent.ctx || ctx.agentPresets.composedPreset(agent.ctx) !== scope[mode]) {
    fail('WRONG_PRESET', '此操作只适用于对应的重制版主会话。')
  }
  return session
}

async function workspace(ctx, exec, requireSession) {
  const session = requireSession(exec)
  if (exec.host != null || ctx.workingDirectory.host(session) != null) fail('NONLOCAL', '此工具只支持本机作品工作区。')
  const cwd = ctx.workingDirectory.get(session)
  if (!isAbsolute(cwd) || !session.header.cwd) fail('NO_WORKSPACE', '没有绑定作品工作区；未读取或保存。')
  const assertCurrent = () => {
    exec.signal.throwIfAborted()
    requireSession(exec)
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
function explain(error, overview = false) {
  if (error instanceof SettingError) return result(error.code, error.message)
  if (overview && ['FS_SANDBOX_DENIED', 'EACCES', 'EPERM'].includes(error?.code)) {
    return result('READ_DENIED', '当前权限不允许读取作品设定。')
  }
  switch (error?.code) {
    case 'FS_STALE_VERSION': case 'FS_NOT_OBSERVED': case 'FS_ALREADY_EXISTS': case 'FS_EXISTS': case 'FS_SAME_TARGET':
      return result('STALE_FILE', '设定文件在操作期间已变化；未覆盖，请重新查看。')
    case 'FS_TOO_LARGE': return result('TOO_LARGE', '设定文件过大；没有读取全库或写入。')
    case 'FS_SANDBOX_DENIED': return result('READ_ONLY', '当前工作区权限不允许这次操作。')
    default: return result('HOST_ERROR', '宿主未能完成设定操作；请先检查作品设定文件，不要盲目重试。')
  }
}

function correctionHistory(args, entries, mode) {
  const { history: query } = args
  const before = query?.before
  if (mode !== 'setting' || !only(args, ['history']) || !only(query, ['section', 'title', 'before'])
    || !detail(query.section) || !detail(query.title) || before !== undefined && (!Number.isSafeInteger(before) || before < 0)) {
    fail('INVALID_QUERY', '更正历史只供设定会话单独查询；需要确切的分类和条目标题。')
  }
  const row = entries.find(({ item }) => identity(item) === identity(query))
  if (!row) return { ok: true, status: 'unknown', history: [], total: 0, nextBefore: null, message: '未找到这个设定条目。' }
  const total = row.history.length, end = before ? Math.min(total, before) : total
  const start = Math.max(0, end - HISTORY_PAGE_SIZE)
  return { ok: true, status: 'found', history: row.history.slice(start, end).reverse(), total,
    nextBefore: start || null, use: '仅供作者核对，不是现行设定。',
    source: { path: FILE, line: row.line - 1, heading: `${row.item.section} / ${row.item.title}` } }
}

const blank = value => value === undefined || value === ''

// Native model calls can include all optional fields, filled with empty values.
function lookupInput(input, mode) {
  if (!object(input)) return input
  const args = { ...input }
  if (mode === 'writing' && args.overview === false) delete args.overview
  for (const field of ['time', 'observer']) if (args[field] === '') delete args[field]
  for (const field of ['people', 'events']) {
    if (Array.isArray(args[field]) && !args[field].length) delete args[field]
  }
  const h = args.history
  if (mode === 'setting' && only(h, ['section', 'title', 'before']) && blank(h.section) && blank(h.title)
    && (h.before === undefined || h.before === 0)) delete args.history
  return args
}

function settingOverview(entries, exists) {
  const hits = []
  let withheld = 0, returnedBytes = 0
  for (const { item, line } of entries) {
    if (item.status === '人物所知') { withheld++; continue }
    const { section, title, text, status, time } = item
    const bytes = length(text)
    if (hits.length >= MAX_HITS || returnedBytes + bytes > MAX_HIT_BYTES) continue
    returnedBytes += bytes
    hits.push({ section, title, text, status, ...(time === undefined ? {} : { time }),
      use: status === '未知' ? '仍待定' : '作者层资料，不等于人物已知',
      source: { path: FILE, line, heading: `${section} / ${title}` } })
  }
  const status = !exists ? 'missing' : !entries.length ? 'empty' : !hits.length ? 'withheld' : 'found'
  const message = status === 'missing' ? '当前作品工作区没有已保存的设定文件。'
    : status === 'empty' ? '读到了设定文件，但其中没有条目。'
      : status === 'withheld' ? '读到了设定文件，但其中只有人物所知条目，不在概览中列出。' : undefined
  return { ok: true, status, path: FILE, hits, withheld, truncated: hits.length + withheld < entries.length,
    ...(message === undefined ? {} : { message }) }
}

function select(input, entries, mode, exists) {
  const args = lookupInput(input, mode)
  if (mode === 'writing' && args?.overview === true) {
    if (!only(args, ['overview'])) fail('INVALID_QUERY', '查看设定概况时不附带场景线索、文件路径或历史查询。')
    return settingOverview(entries, exists)
  }
  if (object(args) && Object.hasOwn(args, 'history')) return correctionHistory(args, entries, mode)
  if (!only(args, ['people', 'events', 'time', 'observer']) || !list(args.people) || !list(args.events, 90)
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
    if (item.observer !== undefined) personTags.push(key(item.observer))
    const content = key(`${item.title}\n${item.text}`)
    const exact = events.includes(key(item.title))
    const explicit = people.filter(v => personTags.includes(v)).length * 4 + events.filter(v => eventTags.includes(v)).length * 4
    const lexical = [...people, ...events].filter(v => content.includes(v)).length
    const timeMatch = time === undefined || item.time === undefined ? '未知' : key(item.time) === time ? '对得上' : '未核对上'
    const matched = explicit + lexical
    const score = matched + (timeMatch === '对得上' && (matched || !directQuery) ? 2 : 0)
    const canUseAsKnown = item.status === '人物所知' && args.observer !== undefined && item.observer !== undefined
      && key(item.observer) === key(args.observer) && timeMatch === '对得上'
    return { ...row, exact, score, timeMatch, canUseAsKnown }
  }).sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score || a.line - b.line)
  const direct = ranked.filter(r => r.score > 0)
  // One hop only, via an explicit event tag of a directly matched, dated-compatible fact. Never infer identity by a shared name.
  const links = new Set(direct.filter(r => r.score >= 4 && r.item.status === '已定' && r.timeMatch !== '未核对上')
    .slice(0, 4).flatMap(r => r.item.events.map(key)))
  const related = directQuery ? ranked.filter(r => r.score === 0 && r.item.status === '已定'
    && r.timeMatch !== '未核对上' && r.item.events.some(t => links.has(key(t)))).slice(0, 4) : []
  const scored = [...direct, ...related]
  const hits = []
  const exactCounts = new Map()
  let withheld = 0, returnedBytes = 0
  for (const { item, line, timeMatch, canUseAsKnown, score, exact } of scored) {
    const unverifiedKnowledge = item.status === '人物所知' && !canUseAsKnown
    if (mode === 'writing' && unverifiedKnowledge) { withheld++; continue }
    if (exact) {
      const title = key(item.title)
      const count = exactCounts.get(title) ?? { title: item.title, count: 0 }
      count.count++
      exactCounts.set(title, count)
    }
    if (hits.length >= MAX_HITS || returnedBytes + length(item.text) > MAX_HIT_BYTES) continue
    returnedBytes += length(item.text)
    hits.push({ ...item, timeMatch, match: exact ? '精确标题' : score === 0 ? '同一事件关联' : '直接匹配',
      use: canUseAsKnown ? '所知者称呼与时点吻合；同名须核是不是同一人'
        : unverifiedKnowledge ? '作者核对用；无依据认定人物在本场已知'
          : item.status === '未知' ? '仍待定' : '作者层资料，不等于人物已知',
      source: { path: FILE, line, heading: `${item.section} / ${item.title}` } })
  }
  const ambiguousTitles = [...exactCounts.values()].filter(({ count }) => count > 1)
  return { ok: true, status: hits.length ? 'found' : 'unknown', hits, withheld, truncated: hits.length + withheld < scored.length,
    ...(ambiguousTitles.length ? { ambiguousTitles } : {}),
    ...(hits.length ? {} : { message: '没有能提供的相关条目；没查到不等于事情没有发生。' }) }
}

const str = description => ({ type: 'string', description })
const strs = description => ({ type: 'array', items: { type: 'string' }, maxItems: 12, description })
const schema = (properties, required = []) => ({ type: 'object', additionalProperties: false, properties, required })
const output = { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] }
const notes = {
  section: str('本版「### 分类 / 标题」中的分类，逐字照录。'),
  title: str('本版「### 分类 / 标题」中的标题，逐字照录。'),
  text: str('只提交该标题下的完整正文；不含标题或状态行。'),
  status: { type: 'string', enum: statuses, description: '普通条目为已定；按确认稿的「#### 人物所知：姓名」或「#### 未知」原样选择。' },
  people: strs('正文已有的姓名、别名或状态行的所知者；不自行补名字。'),
  events: strs('正文已有的事件、物件、地点或议题关键词。'),
  time: str('仅照录确认稿状态行的时点；未标不填。'),
  observer: str('仅照录确认稿「#### 人物所知：姓名」或「#### 人物所知：姓名 / 时点」中的姓名。'),
  previous: str('仅「### 更正：分类 / 标题」提交现行完整旧文；新增省略。'),
}

export function apply(ctx, { mode } = {}) {
  if (!['setting', 'writing'].includes(mode)) return
  const requireSession = exec => requireModeSession(ctx, exec, mode)
  const consumed = new WeakMap()
  ctx.effect(() => ctx.tools.register({
    name: FIND, description: mode === 'setting'
      ? '查这部作品的现行设定；也可单独按分类和标题查看更正前的原文。只读。'
      : '按本场线索查相关设定；作者要查看已保存的设定，或没有采用稿和场景线索就要求开写时，先只读查看概况。回传现行条目和文件行号，不写文件。',
    parameters: schema({ people: strs('相关人物，可带已知的不同称呼。'),
      events: strs(mode === 'setting' ? '事件、物件、地点或原条目标题，用于定位旧正文。' : '本场相关事件、物件或地点词。'),
      time: str('本场时点，用原设定的称呼；不确定则省略。'), observer: str('本场视角人物；只在所知者和时点明确吻合时提供人物已知。'),
      ...(mode === 'setting' ? { history: schema({ section: str('已存条目的确切分类。'), title: str('已存条目的确切标题。'),
        before: { type: 'integer', minimum: 0, description: '首页省略或传 0；看更早的记录时使用上一页的正数 nextBefore。' },
      }, ['section', 'title']) } : { overview: { type: 'boolean', description: '作者明确要查看已保存的设定或确认有没有设定，或要求开写但没有采用稿可接、没有场景线索时传 true；不带场景参数。按场查时不传。' } }) }), output,
    async execute(args, exec) {
      try {
        const place = await workspace(ctx, exec, requireSession)
        const { entries } = await load(ctx, place, exec.signal)
        place.assertCurrent()
        return select(args, entries, mode, Boolean(place.lst))
      } catch (error) { return explain(error, mode === 'writing' && args?.overview === true) }
    },
  }))
  if (mode !== 'setting') return
  ctx.effect(() => ctx.tools.register({
    name: SAVE, description: '明确保存时，按「## 本版设定」下每个「### 分类 / 标题」及其正文逐项写入。不接收散文草案或备选。',
    parameters: schema({ entries: { type: 'array', maxItems: 50, items: schema(notes, ['section', 'title', 'text', 'status']) } }, ['entries']), output,
    async execute(args, exec) {
      try {
        const session = requireSession(exec)
        const requestCwd = ctx.workingDirectory.get(session)
        const auth = await authorization(session, exec)
        if (!auth) fail('NO_APPROVAL', '未收到当前作者明确的保存指令，未写入。')
        if (!auth.text || length(auth.text) > 60000) fail('NO_CONFIRMED_TEXT', '没有一份明确可保存的「本版设定」，未写入。')
        if (consumed.get(session) === auth.turn) fail('ALREADY_SAVED', '这轮保存指令已经用过；没有再次写入。')
        if (!only(args, ['entries']) || !Array.isArray(args.entries) || !args.entries.length || args.entries.length > 50) {
          fail('INVALID_ENTRIES', '缺少已定条目或条目过多；没有写入。')
        }
        const approved = confirmedRows(auth.text)
        const matched = new Set()
        const changes = args.entries.map(input => {
          if (!object(input)) fail('INVALID_ENTRY', '条目格式不清。')
          const { previous: oldBody, ...values } = input
          const previous = oldBody === '' ? undefined : oldBody
          for (const field of ['time', 'observer']) if (values[field] === '') delete values[field]
          const item = record(values), id = identity(item), expected = approved.get(id)
          if (matched.has(id)) fail('DUPLICATE_ENTRY', '同一条目不能提交两次，未写入。')
          if (!expected || !sameConfirmed(item, expected)) {
            fail('UNCONFIRMED_ENTRY', `「${item.section} / ${item.title}」与已确认条目不一致，未写入。`)
          }
          if (expected.correction ? !validBody(previous) : previous !== undefined) {
            fail('UNCLEAR_REPLACEMENT', `「${item.title}」须明确更正并提供现行旧文，未写入。`)
          }
          matched.add(id)
          return { item, previous }
        })
        if (matched.size !== approved.size) fail('INCOMPLETE_VERSION', '还有已确认条目未提交；没有保存任何内容。')
        const place = await workspace(ctx, exec, requireSession)
        if (place.cwd !== requestCwd) fail('WORKSPACE_CHANGED', '会话工作区已变化，未保存。')
        const basis = await load(ctx, place, exec.signal)
        const merged = new Map(basis.entries.map(row => [identity(row.item), row]))
        const sectionNames = new Map(basis.entries.map(({ item }) => [key(item.section), item.section]))
        let changed = 0
        for (const { item, previous } of changes) {
          const k = identity(item), old = merged.get(k), sectionKey = key(item.section)
          const section = sectionNames.get(sectionKey)
          if ((section !== undefined && section !== item.section) || (old && old.item.title !== item.title)) {
            fail('ENTRY_CONFLICT', `「${item.section} / ${item.title}」与既有分类或标题的拼写不同，未改动。`)
          }
          sectionNames.set(sectionKey, item.section)
          const unchanged = old && sameConfirmed(old.item, item)
          if (previous === undefined && unchanged) continue
          if (old ? previous !== old.item.text : previous !== undefined) fail('ENTRY_CONFLICT', `「${item.title}」与现有内容不同；保留旧稿。请先定位这一处差别。`)
          if (unchanged) continue
          const history = old && old.item.text !== item.text ? [...old.history, old.item.text] : old?.history ?? []
          merged.set(k, { item, history })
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
