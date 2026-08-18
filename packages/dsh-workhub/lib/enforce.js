/**
 * work-hub 权限执行（P1，本机）。
 *
 * 两层拦截（注册在根 ctx —— 原生包挂载点，能看见所有会话的派发）：
 * 1. fs/write-intent、fs/edit-intent：`prepend` 先于单槽位观察策略执行；
 *    目标路径命中只读 work-hub 工作区即抛错（写入/编辑被拒绝）。
 * 2. tools/pre-execute：对 write/edit 工具按 file_path 预检，命中只读工作区直接 deny。
 *
 * 边界说明：本会话沙箱（workspace-write）已阻止对会话工作区根之外目录的写入；
 * 只读 work-hub 工作区若位于会话根之外，沙箱本身就是第一道闸。此处的两层拦截
 * 覆盖"只读工作区 == 会话根或其内部"的情形。
 */
export function installEnforcement(ctx, entities) {
  const disposers = []

  const denyIfReadOnly = (displayPath) => {
    if (typeof displayPath !== 'string') return
    const v = entities.readOnlyViolationForPath(displayPath)
    if (v) {
      throw new Error(
        `work-hub: workspace '${v.workHubTitle} / ${v.workspace.dir}' on host '${v.hostName}' is read-only; write denied`,
      )
    }
  }

  // 先于单槽位观察策略（prepend），我们决定"拒绝"；放行则交还 next() 链。
  disposers.push(
    ctx.on(
      'fs/write-intent',
      (target, actor, next) => {
        denyIfReadOnly(target?.displayPath)
        return next()
      },
      { prepend: true },
    ),
  )
  disposers.push(
    ctx.on(
      'fs/edit-intent',
      (target, actor, next) => {
        denyIfReadOnly(target?.displayPath)
        return next()
      },
      { prepend: true },
    ),
  )

  // 兜底：write/edit 工具在 pre-execute 阶段直接拒绝。
  disposers.push(
    ctx.on('tools/pre-execute', (exec, next) => {
      const p = exec?.arguments?.file_path
      if (typeof p === 'string') {
        const v = entities.readOnlyViolationForPath(p)
        if (v) {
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
