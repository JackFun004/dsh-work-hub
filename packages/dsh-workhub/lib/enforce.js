/**
 * work-hub 权限执行（P1，本机）。
 *
 * 两层拦截（注册在根 ctx —— 原生包挂载点，能看见所有会话的派发）：
 * 1. fs/write-intent、fs/edit-intent：`prepend` 先于单槽位观察策略执行；
 *    目标路径命中"生效只读"工作区且目标主机全只读 → 抛错（写入/编辑被拒绝）。
 * 2. tools/pre-execute：对 write/edit 工具按 file_path 预检，命中只读工作区
 *    且目标主机全只读 → 直接 deny。
 *
 * 主机级模型：目标主机存在可写工作区时，只读工作区的越界写**不在此层硬拒**，
 * 放行给沙箱（resolve 桥：根=会话工作区）拒绝后走 escalation 审批（用户决定）。
 *
 * 会话权限模式（lib/modes.js）覆盖生效权限：模式=read-only 时该会话下
 * work-hub 全部工作区视为只读；workhub-write / full-access 时不再按存储
 * permission 拒绝（可写）。模式读自域存储（entities.getMode，新写入），
 * 旧数据回退会话事件 fold；fs 层 actor 带 sessionId 时生效，否则回退存储
 * 权限（与历史行为一致）。
 *
 * 边界说明：本会话沙箱（workspace-write）已阻止对会话工作区根之外目录的写入；
 * 只读 work-hub 工作区若位于会话根之外，沙箱本身就是第一道闸。此处的两层拦截
 * 覆盖"只读工作区 == 会话根或其内部"的情形。
 */
import { foldMode } from './modes.js'

export function installEnforcement(ctx, entities) {
  const disposers = []

  /** 会话 → 其权限模式（域存储优先；回退会话事件中的历史模式（旧数据兼容））。 */
  const modeOf = (sessionId) => {
    if (!sessionId || typeof sessionId !== 'string') return undefined
    const stored = entities.getMode(sessionId)
    if (stored) return stored
    const sessions = ctx.get('sessions')
    const session = sessions?.get?.(sessionId)
    return foldMode(session?.events)
  }

  /**
   * 拒绝判定（用户模型：主机级）：
   * - 目标命中"生效只读"工作区，且**目标主机所有工作区都是只读** → 直接拒绝；
   * - 目标命中只读工作区但主机存在可写工作区（越界写）→ **放行**，由沙箱
   *   （resolve 桥：根=会话工作区）拒绝后走 escalation 审批，不在这里硬拒。
   */
  const denyIfReadOnly = (displayPath, sessionId) => {
    if (typeof displayPath !== 'string') return
    const v = entities.readOnlyViolationForPath(displayPath, modeOf(sessionId))
    if (v && entities.hostAllReadOnly(v.workspace.hostId)) {
      throw new Error(
        `work-hub: workspace '${v.workHubTitle} / ${v.workspace.dir}' on host '${v.hostName}' is read-only; write denied`,
      )
    }
  }

  /** 从 actor 尽量提取 sessionId（真实 fs 派发时 actor 带 agent/session）。 */
  const sessionIdOfActor = (actor) =>
    typeof actor === 'string'
      ? actor
      : actor?.session?.id ?? actor?.sessionId ?? actor?.agent?.session?.id ?? undefined

  // 先于单槽位观察策略（prepend），我们决定"拒绝"；放行则交还 next() 链。
  disposers.push(
    ctx.on(
      'fs/write-intent',
      (target, actor, next) => {
        denyIfReadOnly(target?.displayPath, sessionIdOfActor(actor))
        return next()
      },
      { prepend: true },
    ),
  )
  disposers.push(
    ctx.on(
      'fs/edit-intent',
      (target, actor, next) => {
        denyIfReadOnly(target?.displayPath, sessionIdOfActor(actor))
        return next()
      },
      { prepend: true },
    ),
  )

  // 兜底：写类工具（write/edit/str_replace_editor）在 pre-execute 阶段直接拒绝
  // （exec 可靠携带会话）。只读工作区**允许读**（read/read_image 等不带本清单的
  // 工具放行；read 的参数名也是 file_path，故必须按工具名过滤，否则误伤只读）。
  // 拒绝条件同主机级模型：目标主机所有工作区只读才拒绝；否则放行（沙箱/审批处理）。
  const MUTATION_TOOLS = new Set(['write', 'edit', 'str_replace_editor'])
  disposers.push(
    ctx.on('tools/pre-execute', (exec, next) => {
      const p = exec?.arguments?.file_path
      if (typeof p === 'string' && MUTATION_TOOLS.has(exec?.name)) {
        const sid = exec?.agent?.session?.id
        const v = entities.readOnlyViolationForPath(p, modeOf(sid))
        if (v && entities.hostAllReadOnly(v.workspace.hostId)) {
          return {
            kind: 'deny',
            reason: `work-hub: workspace '${v.workHubTitle} / ${v.workspace.dir}' on host '${v.hostName}' is read-only`,
          }
        }
      }
      return next()
    }),
  )

  return () => {
    for (const d of disposers) {
      try {
        d?.()
      } catch {
        /* ignore */
      }
    }
  }
}
