import { lstatSync, mkdtempSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { FILE, registerSettingTools } from './setting-workflow.js'

export const inject = ['tools', 'fs', 'workingDirectory', 'sandboxPolicy', 'subagents']
export const DEBUG_FIND = 'novel_setting_debug_find'
export const DEBUG_SAVE = 'novel_setting_debug_save'

const relay = (event, parent) => {
  const message = event?.data
  return event?.type === 'user/message' && message?.role === 'user'
    && message.source?.kind === 'agent-message' && message.source.form === 'relay'
    && message.source.senderSessionId === parent && Array.isArray(message.content)
    && message.content.every(block => block.type === 'text' && typeof block.text === 'string')
}

const MARKER = '小说设定隔离测试'
// This marker only labels a fixture; a recent real author request in its actual
// parent is the authority. Nothing machine-specific is stored in the bundle.
export async function authorAskedForDebug(ctx, exec, child) {
  const root = ctx.subagents.rootOf(exec.agent)?.session
  if (!root?.id || root.id !== child.header.parentSession || root.header.origin === 'subagent'
    || (root.header.delegationDepth ?? 0) !== 0 || ctx.workingDirectory.host(root) != null) return false
  const events = await root.readEvents(Math.max(0, root.seq - 512), root.seq)
  return events.some(event => event.type === 'user/message' && root.isOwnSeq(event.seq)
    && event.data.role === 'user' && event.data.source?.kind === 'user'
    && typeof event.data.source.rpcId === 'string' && event.data.source.rpcId
    && event.data.source.principal === undefined && Number.isFinite(event.time)
    && event.time <= Date.now() && Date.now() - event.time < 30 * 60_000
    && event.data.content?.length === 1 && event.data.content[0].type === 'text'
    && /^(?:启用小说设定隔离调试|(?:那就)?上传(?:并)?安装)[。！!]?$/u.test(event.data.content[0].text.trim()))
}

export function apply(ctx) {
  return registerDebug(ctx, { authorizeParent: (exec, child) => authorAskedForDebug(ctx, exec, child) },
    '/storage/Users/currentUser/Download/com.dshm.dshclient')
}

// The Host chooses the base and authorization function. Tool arguments cannot.
export function registerDebug(ctx, { authorizeParent } = {}, base) {
  if (typeof authorizeParent !== 'function') throw new Error('缺少隔离测试授权策略。')
  let folder, file, initial
  function checkFolder() {
    const current = lstatSync(folder)
    if (!current.isDirectory() || current.dev !== initial.dev || current.ino !== initial.ino || realpathSync(folder) !== folder) {
      throw new Error('临时目录不是本次调试创建的目录。')
    }
  }
  const fs = ctx.fs
  function checkTarget(target) {
    checkFolder()
    if (fs.processPath(target) !== file) throw new Error('调试只允许操作自己的设定文件。')
  }
  let owner, release, policySession
  const debugScope = () => Object.assign(new Error('调试工具只供本次隔离子会话使用。'), { code: 'DEBUG_SCOPE' })
  const candidate = exec => {
    const session = exec.agent?.session, h = session?.header
    if (exec.host != null || !session?.id || h?.origin !== 'subagent' || h.delegationDepth !== 1
      || typeof h.parentSession !== 'string' || ctx.workingDirectory.host(session) != null
      || (owner && (owner.id !== session.id || owner.parent !== h.parentSession))) throw debugScope()
    return session
  }
  const requireSession = exec => {
    const session = candidate(exec)
    if (!owner || !folder) throw debugScope()
    return session
  }
  async function bind(exec) {
    const session = candidate(exec), parent = session.header.parentSession
    if (!owner) {
      const first = session.ownEvents().find(e => relay(e, parent))
      if (!first || first.data.content[1]?.text.split('\n', 1)[0] !== MARKER || !(await authorizeParent(exec, session))) {
        throw debugScope()
      }
      candidate(exec)
      if (!owner) {
        folder = mkdtempSync(join(realpathSync(base), '小说设定临时验证-'))
        file = join(folder, FILE)
        initial = lstatSync(folder)
        owner = { id: session.id, parent }
      }
    }
    if (policySession !== session) {
      release?.()
      const policy = ctx.sandboxPolicy.resolve({ session })
      release = policy.mode === 'workspace-write' ? ctx.sandboxPolicy.registerWritableRoot(session, folder) : undefined
      policySession = session
    }
  }
  ctx.effect(() => () => release?.())
  registerSettingTools({
    effect: effect => ctx.effect(effect),
    fs: {
      resolve: (...args) => fs.resolve(...args),
      processPath: target => fs.processPath(target),
      contains: (...args) => fs.contains(...args),
      lstat: (...args) => fs.lstat(...args),
      stat: (target, ...args) => { checkTarget(target); return fs.stat(target, ...args) },
      readBytes: (target, ...args) => { checkTarget(target); return fs.readBytes(target, ...args) },
      writeText: (target, ...args) => { checkTarget(target); return fs.writeText(target, ...args) },
    },
    workingDirectory: { get: () => folder, host: session => ctx.workingDirectory.host(session) },
    sandboxPolicy: ctx.sandboxPolicy,
    tools: { register: tool => ctx.tools.register({
      ...tool,
      description: `仅在隔离临时作品验证：${tool.description}`,
      async execute(args, exec) {
        try { await bind(exec); checkFolder() }
        catch (error) {
          return error?.code === 'DEBUG_SCOPE' ? { ok: false, code: error.code, message: error.message }
            : { ok: false, code: 'DEBUG_SETUP', message: '无法绑定临时作品；未读写文件。' }
        }
        const result = await tool.execute(args, exec)
        return result.ok ? { ...result, debugFile: file } : result
      },
    }) },
  }, {
    mode: 'setting', findName: DEBUG_FIND, saveName: DEBUG_SAVE,
    requireSession,
    selectInput(events) {
      const event = events.findLast(e => e.type === 'user/message')
      if (relay(event, owner?.parent) && event.data.content.length === 2) {
        return { event, text: event.data.content[1].text }
      }
    },
  })
}
