/**
 * work-hub 与原生 OS 沙箱/审批的接线（"每工作区权限"的接线复用形态，不建执行工具）。
 *
 * 机制依据（harness 源码）：tool-bash/tool-pwsh 每次调用都走
 * `ctx.sandboxPolicy.resolve({ session })` 解析策略（`{ mode, workspaceRoot }`），
 * 沙箱执行器按策略运行：read-only → OS 层拒写；workspace-write → 根内可写、
 * 越界 escalation 审批；danger-full-access → 直接执行。
 *
 * 权限模型（用户约定）：
 * - 会话 cwd 命中某 work-hub 工作区 → 该工作区按"配置 × 会话模式"的生效权限运行；
 * - **越界写**（写会话根外）：目标主机只要存在任意可写工作区 → **走审批**
 *   （workhub 层确保会话审批为 ask，让用户决定）；目标主机**所有工作区都是只读**
 *   → **直接拒绝**（不打扰用户）。
 *
 * 1. installSandboxPolicyBridge：包装 `sandboxPolicy.resolve`；并在生效模式为
 *    workspace-write 时确保会话审批为 ask（一次性写 `approval/policy` 事件）。
 * 2. installApprovalRejectBridge：注册 `approval/request`（prepend）——escalation
 *    目标命中"主机全只读"的工作区 → `'rejected'`；否则交还链（审批/询问用户）。
 */
import { effectivePermission } from './modes.js'
import { effectiveApprovalPolicy, setApprovalPolicy } from '@deepseek-ai/dsh-user-approval'

/** 会话 cwd → 该 cwd 所属 work-hub 工作区的生效沙箱策略；未命中返回 undefined。 */
function policyForSession(entities, modeOf, session) {
  if (!session) return undefined
  const cwd = session?.header?.cwd ?? session?.cwd
  if (typeof cwd !== 'string' || cwd === '') return undefined
  const ws = entities.workspaceForDir(cwd)
  if (!ws) return undefined
  const sid = session?.id ?? session?.sessionId
  const mode = effectivePermission(ws.permission, modeOf(sid))
  return { mode, workspaceRoot: cwd }
}

/**
 * 包装 ctx.sandboxPolicy.resolve：work-hub 工作区内会话的 bash/pwsh 调用
 * 使用该工作区的沙箱策略运行；生效为 workspace-write 时确保会话审批为 ask
 * （越界写可审批；只写一次）。返回恢复函数。
 */
export function installSandboxPolicyBridge(ctx, entities, modeOf) {
  const sp = ctx.get('sandboxPolicy')
  if (!sp || typeof sp.resolve !== 'function') return () => {}
  const original = sp.resolve.bind(sp)
  sp.resolve = (request = {}) => {
    const own = policyForSession(entities, modeOf, request?.session)
    if (own === undefined) return original(request)
    // 可写生效模式下，越界写应当可审批（用户决定），而非静默拒绝：
    // 确保会话审批策略为 ask（danger-full-access 预设种下的 never 会吞掉审批）。
    const session = request.session
    if (own.mode === 'workspace-write' && session && typeof session.append === 'function') {
      try {
        if (effectiveApprovalPolicy(session.events) !== 'ask') setApprovalPolicy(session, 'ask')
      } catch {
        /* 写失败不阻断策略解析 */
      }
    }
    return own
  }
  return () => {
    sp.resolve = original
  }
}

/** 从审批 reason 文本里尽量提取一个绝对路径（Windows 与 POSIX 形式）。 */
function extractPath(reason) {
  if (typeof reason !== 'string') return undefined
  const m =
    reason.match(/(?:[A-Za-z]:[\\/][^'"\s]+)/) ??
    reason.match(/(?:\/(?:[^'"\s/]+\/)*[^'"\s/]+)/)
  return m ? m[0] : undefined
}

/**
 * approval/request（prepend）：escalation 目标命中"主机所有工作区只读"的工作区
 * → 'rejected'（fail closed，不打扰用户）；否则交还链（ask 时用户审批）。
 * reason 解析不到路径时不拦。返回 disposer。
 */
export function installApprovalRejectBridge(ctx, entities, modeOf) {
  return ctx.on(
    'approval/request',
    async (req, next) => {
      const path = extractPath(req?.reason)
      if (path !== undefined) {
        const ws = entities.workspaceForPath(path)
        if (ws && entities.hostAllReadOnly(ws.hostId)) return 'rejected'
      }
      return next()
    },
    { prepend: true },
  )
}
