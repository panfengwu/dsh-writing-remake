import { AsyncLocalStorage } from 'node:async_hooks'
import { lstatSync, mkdtempSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { FILE, registerSettingTools } from './setting-workflow.js'

export const inject = ['tools', 'fs', 'workingDirectory', 'sandboxPolicy', 'subagents']
export const DEBUG_FIND = 'novel_setting_debug_find'
export const DEBUG_SAVE = 'novel_setting_debug_save'
export const DEBUG_COLD_FIND = 'novel_setting_debug_cold_find'

const MARKER = '小说设定隔离测试'
const COLD_MARKER = '小说设定冷读测试'
const ENABLE = /^启用小说设定隔离调试[。！!]?$/u
const END = /^结束小说设定(?:隔离调试|冷读验收)[。！!]?$/u
const ENABLE_COLD = /^启用小说设定冷读验收 (小说设定临时验证-[a-zA-Z0-9]{6})[。！!]?$/u
const PAGE = 512
const GRANT_MS = 30 * 60_000
const LOCAL_BASE = '/storage/Users/currentUser/Download/com.dshm.dshclient'

const relay = (event, parent) => {
  const message = event?.data
  return event?.type === 'user/message' && message?.role === 'user'
    && message.source?.kind === 'agent-message' && message.source.form === 'relay'
    && message.source.senderSessionId === parent && Array.isArray(message.content)
    && message.content.every(block => block.type === 'text' && typeof block.text === 'string')
}

function authorCommand(session, event) {
  const message = event?.data
  const [block, ...extra] = Array.isArray(message?.content) ? message.content : []
  if (event?.type !== 'user/message' || !session.isOwnSeq(event.seq) || message.role !== 'user'
    || message.source?.kind !== 'user' || typeof message.source.rpcId !== 'string' || !message.source.rpcId
    || message.source.principal !== undefined || block?.type !== 'text' || extra.length || typeof block.text !== 'string') return
  const command = block.text.trim()
  if (END.test(command)) return { kind: 'end' }
  if (ENABLE.test(command)) return { kind: 'write' }
  const cold = ENABLE_COLD.exec(command)
  if (cold) return { kind: 'cold', leaf: cold[1] }
}

// The Host, not a tool argument or relay text, assigns source attribution.
export async function authorAskedForDebug(ctx, exec, child, kind = 'write') {
  const marker = kind === 'cold' ? COLD_MARKER : MARKER
  const parent = ctx.subagents.rootOf(exec.agent)?.session
  if (!parent?.id || parent.id !== child.header.parentSession || parent.header.origin === 'subagent'
    || (parent.header.delegationDepth ?? 0) !== 0 || ctx.workingDirectory.host(parent) != null) return
  const head = parent.seq, firstOwn = parent.inheritedEventCount
  const catalog = []
  for (let end = head; end > firstOwn;) {
    const start = Math.max(firstOwn, end - PAGE)
    const events = await parent.readEvents(start, end)
    // A concurrent end/enable may have invalidated this immutable snapshot.
    if (parent.seq !== head) return
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i], command = authorCommand(parent, event)
      if (command) {
        const now = Date.now()
        if (command.kind !== kind || !Number.isFinite(event.time) || event.time > now || now - event.time >= GRANT_MS) return
        const first = catalog.findLast(row => row.data.childCreatedAt > event.time)
        if (first?.data.childId === child.id && first.data.childCreatedAt === child.header.createdAt) {
          return { parent, head, grant: event.seq, expires: event.time + GRANT_MS, leaf: command.leaf }
        }
        return
      }
      if (event.type === 'subagent/catalog' && parent.isOwnSeq(event.seq)
        && event.data.mode === 'continuable' && event.data.label === marker) catalog.push(event)
    }
    end = start
  }
}

export function apply(ctx) { return registerDebug(ctx, LOCAL_BASE) }

export function registerDebug(ctx, base) {
  const fs = ctx.fs, calls = new AsyncLocalStorage()
  let activeRound, disposed = false
  const debugScope = () => Object.assign(new Error('调试工具只供本轮作者授权的隔离子会话使用。'), { code: 'DEBUG_SCOPE' })
  const coldTarget = () => Object.assign(new Error('找不到可冷读的隔离测试文件，或该文件已更换。'), { code: 'DEBUG_COLD_TARGET' })
  const readOnly = () => Object.assign(new Error('当前会话只读。'), { code: 'FS_SANDBOX_DENIED' })

  function retire(round) {
    round.stop.abort(debugScope())
    clearTimeout(round.timer)
    if (activeRound === round) activeRound = undefined
  }
  ctx.on('session/event', (session, event) => {
    const round = activeRound
    if (round?.parent.id === session.id && event.seq > round.grant && authorCommand(session, event)) retire(round)
  })
  ctx.effect(() => () => {
    disposed = true
    if (activeRound) retire(activeRound)
  })

  function candidate(exec) {
    const session = exec.agent?.session, header = session?.header
    if (disposed || exec.host != null || !session?.id || header?.origin !== 'subagent' || header.delegationDepth !== 1
      || typeof header.parentSession !== 'string' || ctx.workingDirectory.host(session) != null) throw debugScope()
    return session
  }

  async function bind(exec) {
    const session = candidate(exec), start = session.inheritedEventCount
    const kind = exec.definition.name === DEBUG_COLD_FIND ? 'cold' : 'write'
    const marker = kind === 'cold' ? COLD_MARKER : MARKER
    const seed = (await session.readEvents(start, Math.min(start + PAGE, session.seq)))
      .find(event => event.type === 'user/message' && session.isOwnSeq(event.seq))
    if (!relay(seed, session.header.parentSession) || seed.data.content[1]?.text.split('\n', 1)[0] !== marker) throw debugScope()
    const auth = await authorAskedForDebug(ctx, exec, session, kind)
    if (!auth || auth.parent.seq !== auth.head || session !== candidate(exec)) throw debugScope()
    const { parent, grant, head, expires } = auth
    const now = Date.now()
    if (activeRound && activeRound.expires <= now) retire(activeRound)
    if (expires <= now) throw debugScope()
    if (activeRound && activeRound.parent.id !== parent.id) throw debugScope()
    if (activeRound && (activeRound.grant !== grant || activeRound.parent !== parent)) {
      if (activeRound.grant >= grant) throw debugScope()
      retire(activeRound)
    }
    if (!activeRound) {
      const place = kind === 'cold' ? openColdPlace(auth.leaf) : undefined
      const round = { parent, grant, expires, kind, place, childId: session.id, stop: new AbortController() }
      round.timer = setTimeout(() => retire(round), expires - now)
      round.timer.unref()
      activeRound = round
    }
    const round = activeRound
    if (round.childId !== session.id || round.kind !== kind) throw debugScope()
    const signal = AbortSignal.any([exec.signal, round.stop.signal])
    const place = round.place
    // The empty target is only used by common validation. It is never
    // forwarded to the Host, and cannot select a real file.
    const emptyDir = { path: join(base, '.小说设定未创建'), targetKey: 'empty-root' }
    const emptyFile = { path: join(emptyDir.path, FILE), targetKey: 'empty-file' }
    return { round, head, session, signal, place, emptyDir, emptyFile, write: kind === 'write' && exec.definition.name === DEBUG_SAVE }
  }

  function current() {
    const call = calls.getStore()
    if (!call) throw debugScope()
    call.signal.throwIfAborted()
    if (call.round.expires <= Date.now()) retire(call.round)
    if (activeRound !== call.round || ctx.workingDirectory.host(call.round.parent) != null
      || ctx.workingDirectory.host(call.session) != null) throw debugScope()
    return call
  }

  // Cancel promptly on events; also re-read committed tails before actual
  // I/O and before returning results, even if the observer has not arrived.
  async function refresh(call) {
    current()
    const { parent, grant } = call.round
    while (parent.seq !== call.head) {
      const end = parent.seq
      if (end < call.head) throw debugScope()
      const events = await parent.readEvents(call.head, end)
      if (events.some(event => event.seq > grant && authorCommand(parent, event))) {
        retire(call.round)
        throw debugScope()
      }
      call.head = end
      current()
    }
  }

  // No asynchronous gap from this fence to dispatch/return at each caller.
  function assertAtHead(call) {
    current()
    if (call.round.parent.seq !== call.head) throw debugScope()
  }

  // The source is selected by the direct author command, not by tool arguments.
  function openColdPlace(leaf) {
    try {
      const root = realpathSync(base), folder = join(root, leaf)
      const initial = lstatSync(folder), file = join(folder, FILE)
      if (!initial.isDirectory() || realpathSync(folder) !== folder) throw coldTarget()
      const pinned = lstatSync(file)
      if (!pinned.isFile() || pinned.nlink !== 1) throw coldTarget()
      return { folder, file, initial, pinned }
    } catch { throw coldTarget() }
  }

  function checkFolder({ folder, initial, file, pinned }) {
    const actual = lstatSync(folder, { throwIfNoEntry: false })
    if (!actual?.isDirectory() || actual.dev !== initial.dev || actual.ino !== initial.ino || realpathSync(folder) !== folder) {
      if (pinned) throw coldTarget()
      throw new Error('临时目录不是本轮调试创建的目录。')
    }
    if (pinned) {
      const current = lstatSync(file, { throwIfNoEntry: false })
      if (!current?.isFile() || current.nlink !== 1 || current.dev !== pinned.dev || current.ino !== pinned.ino) throw coldTarget()
    }
  }
  function checkTarget(place, target) {
    if (!place || fs.processPath(target) !== place.file) throw new Error('调试只允许操作自己的设定文件。')
    checkFolder(place)
  }
  function writable(session) {
    const policy = ctx.sandboxPolicy.resolve({ session })
    if (!['workspace-write', 'danger-full-access'].includes(policy?.mode)) throw readOnly()
    return policy
  }

  const context = {
    effect: effect => ctx.effect(effect),
    fs: {
      resolve(name, options) {
        const { place, emptyDir, emptyFile } = current(), folder = place?.folder ?? emptyDir.path
        const root = name === folder && options.cwd === undefined
        if (!root && (name !== FILE || options.cwd !== folder)) throw new Error('无效的隔离目标。')
        if (!place) return root ? emptyDir : emptyFile
        checkFolder(place)
        return fs.resolve(name, options)
      },
      processPath(target) {
        const { emptyDir, emptyFile } = current()
        return target === emptyDir || target === emptyFile ? target.path : fs.processPath(target)
      },
      contains(root, target) {
        const { place, emptyDir, emptyFile } = current()
        return place ? fs.contains(root, target) : root === emptyDir && target === emptyFile
      },
      lstat(name, options, signal) {
        const { place, emptyDir } = current()
        if (name !== FILE || options.cwd !== (place?.folder ?? emptyDir.path)) throw new Error('无效的隔离目标。')
        if (!place) return undefined
        checkFolder(place)
        return fs.lstat(name, options, signal)
      },
      stat(target, signal) {
        checkTarget(current().place, target)
        return fs.stat(target, signal)
      },
      async readBytes(target, signal, limit) {
        const call = current()
        await refresh(call)
        assertAtHead(call)
        checkTarget(call.place, target)
        return fs.readBytes(target, signal, limit)
      },
      async writeText(target, data, intent, signal) {
        const call = current(), { round, session } = call
        if (!call.write) throw debugScope()
        await refresh(call)
        assertAtHead(call)
        let place = call.place
        if (!place) {
          if (target !== call.emptyFile || intent.kind !== 'createIfAbsent' || round.place) {
            throw Object.assign(new Error('临时目标已变化。'), { code: 'FS_STALE_VERSION' })
          }
          writable(session)
          const folder = mkdtempSync(join(realpathSync(base), '小说设定临时验证-'))
          place = { folder, file: join(folder, FILE), initial: lstatSync(folder) }
          round.place = place
          target = await fs.resolve(FILE, { cwd: place.folder, signal })
          await refresh(call)
          assertAtHead(call)
        }
        checkTarget(place, target)
        let policy = writable(session)
        if (policy.mode === 'workspace-write') {
          const release = ctx.sandboxPolicy.registerWritableRoot(session, place.folder)
          try { policy = writable(session) } finally { release() }
        }
        await fs.writeText(target, data, intent, signal, policy)
        call.written = place
      },
    },
    workingDirectory: {
      get: () => { const { place, emptyDir } = current(); return place?.folder ?? emptyDir.path },
      host: session => ctx.workingDirectory.host(session),
    },
    sandboxPolicy: ctx.sandboxPolicy,
    tools: { register: tool => ctx.tools.register({
      ...tool,
      description: tool.name === DEBUG_COLD_FIND ? `只读冷读验收：${tool.description}` : `仅在隔离临时作品验证：${tool.description}`,
      async execute(args, exec) {
        try {
          const call = await bind(exec)
          return await calls.run(call, async () => {
            await refresh(call)
            assertAtHead(call)
            const result = await tool.execute(args, { ...exec, signal: call.signal })
            try {
              await refresh(call)
              assertAtHead(call)
            } catch (error) {
              // Revocation cannot undo an already-confirmed guarded write. Give
              // its receipt, but never read from or refer to another round.
              if (call.written && result.ok && result.status === 'saved') {
                return { ...result, debugFile: call.written.file,
                  message: '写入已在原调试轮次完成；返回回执时该调用的授权已失效或无法复核。' }
              }
              throw error
            }
            const place = call.written ?? call.place
            if (place?.pinned) checkFolder(place)
            return result.ok && place ? { ...result, debugFile: place.file } : result
          })
        } catch (error) {
          return ['DEBUG_SCOPE', 'DEBUG_COLD_TARGET'].includes(error?.code) ? { ok: false, code: error.code, message: error.message }
            : { ok: false, code: 'DEBUG_SETUP', message: '未能完成临时作品调试操作。' }
        }
      },
    }) },
  }
  function requireSession(exec) {
    const call = current()
    if (candidate(exec) !== call.session) throw debugScope()
    return call.session
  }
  registerSettingTools(context, {
    mode: 'setting', findName: DEBUG_FIND, saveName: DEBUG_SAVE, requireSession,
    selectInput(events) {
      const event = events.findLast(e => e.type === 'user/message')
      if (relay(event, current().round.parent.id) && event.data.content.length === 2) {
        return { event, text: event.data.content[1].text }
      }
    },
  })
  registerSettingTools(context, { mode: 'writing', findName: DEBUG_COLD_FIND, requireSession })
}
