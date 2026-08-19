/**
 * 远程操作权限决策层（P2）。
 *
 * 执行模型（定稿于 FEASIBILITY.md §5）：远程零部署，强制点三选一——
 *   1. 远程有标准沙箱工具（bwrap/sandbox-exec）→ 沙箱内执行（与本地同构）；
 *   2. 无沙箱，或命令超出沙箱（静态预检命中）→ 转 DSH 审批（AI 给指令、人批准后执行）；
 *   3. 只读工作区（主机级模型）：目标主机全只读 → 直接拒绝；主机存在可写
 *      工作区（越界执行/写）→ 转审批（用户决定），不在此层硬拒。
 *
 * 所有方法返回结构化结果（不抛错）：{ status: 'ok' | 'denied' | 'error', ... }。
 * transport 可注入 fake（冒烟测试直接验证矩阵，无需真实主机）。
 */
import { bwrapCommand, requiresApproval } from './ssh.js'
import { effectivePermission } from './modes.js'

const PROBE_TTL_MS = 60_000

export function createRemoteOperations({ entities, getApproval, transport, probeTTLMs = PROBE_TTL_MS, modeOf }) {
  /** hostId -> { runner, available, at }（内存缓存，TTL 过期重探；不落域） */
  const probeCache = new Map()

  function cacheProbe(hostId, result) {
    probeCache.set(hostId, { ...result, at: Date.now() })
    return result
  }

  function cachedProbe(hostId) {
    const p = probeCache.get(hostId)
    return p && Date.now() - p.at < probeTTLMs ? p : undefined
  }

  async function sandboxStatus(host) {
    const cached = cachedProbe(host.id)
    if (cached) return cached
    try {
      const result = await transport.probeSandbox(host)
      return cacheProbe(host.id, { runner: result.runner, available: result.available })
    } catch (err) {
      return cacheProbe(host.id, { runner: null, available: false, error: String(err && err.message ? err.message : err) })
    }
  }

  function workspaceOf(workspaceId) {
    const ctx2 = entities.resolveWorkspace(workspaceId)
    if (!ctx2) throw new Error(`work-hub: unknown workspace ${workspaceId}`)
    return ctx2
  }

  function hostError(host) {
    if (!host) return 'work-hub: workspace host is missing'
    if (host.type !== 'ssh') return 'work-hub: workspace host is not an ssh host (remote operations require ssh)'
    return undefined
  }

  /** 远程路径规范化：相对路径以工作区目录为根。 */
  function resolveRemotePath(workspace, path) {
    const dir = workspace.dir.endsWith('/') ? workspace.dir : workspace.dir + '/'
    if (path.startsWith('/')) return path
    return dir + path
  }

  /** workspace-write 的文件写必须落在工作区目录内。 */
  function withinWorkspace(workspace, remotePath) {
    const dir = workspace.dir.endsWith('/') ? workspace.dir : workspace.dir + '/'
    return remotePath === workspace.dir || remotePath.startsWith(dir)
  }

  async function askApproval({ agent, toolName, reason }) {
    const approval = getApproval ? getApproval() : undefined
    if (approval === undefined || agent === undefined) {
      return { outcome: 'unavailable', note: 'approval service or agent unavailable; execution denied (fail closed)' }
    }
    try {
      const outcome = await approval.request({ agent, toolName, reason })
      return { outcome }
    } catch (err) {
      return { outcome: 'error', error: String(err && err.message ? err.message : err) }
    }
  }

  /** 会话 → 权限模式（custom 语义缺省）；无 modeOf 提供者时恒 custom。 */
  const sessionMode = (agent) => {
    if (typeof modeOf !== 'function') return undefined
    const sid = agent?.session?.id ?? agent?.sessionId
    return modeOf(sid)
  }

  /** 执行：按权限矩阵决定沙箱 / 审批 / 拒绝（会话模式覆盖生效权限）。 */
  async function exec({ workspaceId, command, agent, toolName = 'workhub_exec' }) {
    let workspace, host, workHub
    try {
      const r = workspaceOf(workspaceId)
      workspace = r.workspace
      host = r.host
      workHub = r.workHub
    } catch (err) {
      return { status: 'error', error: String(err && err.message ? err.message : err) }
    }
    const hostProblem = hostError(host)
    if (hostProblem) return { status: 'error', error: hostProblem }
    const permission = effectivePermission(workspace.permission, sessionMode(agent))
    // 主机级模型：只读工作区仅在目标主机全只读时直接拒绝（fail closed）；
    // 主机存在可写工作区 → 越界执行转审批（用户决定），不在此层硬拒。
    if (permission === 'read-only' && entities.hostAllReadOnly(host.id)) {
      return { status: 'denied', reason: `workspace '${workHub?.title ?? ''}' / '${workspace.dir}' is read-only; execution is not allowed` }
    }
    try {
      if (permission === 'danger-full-access') {
        const res = await transport.exec(host, command)
        return { status: 'ok', mode: 'direct', code: res.code, stdout: res.stdout, stderr: res.stderr }
      }
      // 只读工作区（但主机存在可写工作区）→ 越界执行转审批
      if (permission === 'read-only') {
        const a = await askApproval({
          agent,
          toolName,
          reason: `[work-hub] 越界执行只读工作区（主机存在可写工作区）：host=${host.name} workspace=${workspace.dir}\ncommand: ${command}`,
        })
        if (a.outcome !== 'allowed-once') return { status: 'denied', mode: 'approval', outcome: a.outcome, note: a.note ?? a.error }
        const res = await transport.exec(host, command)
        return { status: 'ok', mode: 'approved', code: res.code, stdout: res.stdout, stderr: res.stderr }
      }
      // workspace-write：静态预检命中 → 直接审批
      if (requiresApproval(command)) {
        const a = await askApproval({
          agent,
          toolName,
          reason: `[work-hub] 远程命令超出工作区沙箱（静态预检）：host=${host.name} workspace=${workspace.dir}\ncommand: ${command}`,
        })
        if (a.outcome !== 'allowed-once') return { status: 'denied', mode: 'approval', outcome: a.outcome, note: a.note ?? a.error }
        const res = await transport.exec(host, command)
        return { status: 'ok', mode: 'approved', code: res.code, stdout: res.stdout, stderr: res.stderr }
      }
      // workspace-write：沙箱优先
      const probe = await sandboxStatus(host)
      if (probe.available && probe.runner === 'bwrap') {
        const wrapped = bwrapCommand(workspace.dir, command)
        const res = await transport.exec(host, wrapped)
        return { status: 'ok', mode: 'sandbox', code: res.code, stdout: res.stdout, stderr: res.stderr, sandboxRunner: 'bwrap' }
      }
      // 无沙箱 → 审批
      const a = await askApproval({
        agent,
        toolName,
        reason: `[work-hub] 远程主机无可用沙箱（probe: ${JSON.stringify(probe)}），需人工批准执行：host=${host.name} workspace=${workspace.dir}\ncommand: ${command}`,
      })
      if (a.outcome !== 'allowed-once') return { status: 'denied', mode: 'approval', outcome: a.outcome, note: a.note ?? a.error }
      const res = await transport.exec(host, command)
      return { status: 'ok', mode: 'approved', code: res.code, stdout: res.stdout, stderr: res.stderr }
    } catch (err) {
      return { status: 'error', error: String(err && err.message ? err.message : err) }
    }
  }

  /** 读：任何权限都允许（路径限工作区内）。 */
  async function readFile({ workspaceId, path }) {
    let workspace, host
    try {
      const r = workspaceOf(workspaceId)
      workspace = r.workspace
      host = r.host
    } catch (err) {
      return { status: 'error', error: String(err && err.message ? err.message : err) }
    }
    const hostProblem = hostError(host)
    if (hostProblem) return { status: 'error', error: hostProblem }
    const remote = resolveRemotePath(workspace, path)
    if (!withinWorkspace(workspace, remote)) {
      return { status: 'error', path: remote, error: `path is outside workspace '${workspace.dir}'` }
    }
    try {
      const content = await transport.readFile(host, remote)
      return { status: 'ok', path: remote, content }
    } catch (err) {
      return { status: 'error', path: remote, error: String(err && err.message ? err.message : err) }
    }
  }

  async function writeFile({ workspaceId, path, content, agent, toolName = 'workhub_writeFile' }) {
    let workspace, host, workHub
    try {
      const r = workspaceOf(workspaceId)
      workspace = r.workspace
      host = r.host
      workHub = r.workHub
    } catch (err) {
      return { status: 'error', error: String(err && err.message ? err.message : err) }
    }
    const hostProblem = hostError(host)
    if (hostProblem) return { status: 'error', error: hostProblem }
    const permission = effectivePermission(workspace.permission, sessionMode(agent))
    // 主机级模型：只读工作区仅在目标主机全只读时直接拒绝；否则越界写转审批。
    if (permission === 'read-only' && entities.hostAllReadOnly(host.id)) {
      return { status: 'denied', reason: `workspace '${workHub?.title ?? ''}' / '${workspace.dir}' is read-only; writes are not allowed` }
    }
    const remote = resolveRemotePath(workspace, path)
    if (permission === 'workspace-write' && !withinWorkspace(workspace, remote)) {
      return { status: 'error', path: remote, error: `path '${remote}' is outside workspace '${workspace.dir}' (workspace-write allows writes only inside the workspace)` }
    }
    try {
      if (permission === 'read-only') {
        // 越界写：转审批（主机存在可写工作区），批准后执行
        const a = await askApproval({
          agent,
          toolName,
          reason: `[work-hub] 越界写只读工作区（主机存在可写工作区）：host=${host.name} workspace=${workspace.dir}\npath: ${remote}`,
        })
        if (a.outcome !== 'allowed-once') return { status: 'denied', mode: 'approval', outcome: a.outcome, note: a.note ?? a.error }
      }
      await transport.writeFile(host, remote, content)
      return { status: 'ok', path: remote, mode: permission === 'danger-full-access' ? 'direct' : permission === 'read-only' ? 'approved' : 'workspace-scoped' }
    } catch (err) {
      return { status: 'error', path: remote, error: String(err && err.message ? err.message : err) }
    }
  }

  async function listDir({ workspaceId, path = '' }) {
    let workspace, host
    try {
      const r = workspaceOf(workspaceId)
      workspace = r.workspace
      host = r.host
    } catch (err) {
      return { status: 'error', error: String(err && err.message ? err.message : err) }
    }
    const hostProblem = hostError(host)
    if (hostProblem) return { status: 'error', error: hostProblem }
    const remote = resolveRemotePath(workspace, path)
    if (!withinWorkspace(workspace, remote)) {
      return { status: 'error', path: remote, error: `path is outside workspace '${workspace.dir}'` }
    }
    try {
      const entries = await transport.listDir(host, remote)
      return { status: 'ok', path: remote, entries }
    } catch (err) {
      return { status: 'error', path: remote, error: String(err && err.message ? err.message : err) }
    }
  }

  async function probe({ hostId }) {
    const host = entities.getHost(hostId)
    if (!host) return { status: 'error', error: `unknown host ${hostId}` }
    if (host.type !== 'ssh') return { status: 'ok', type: 'local', note: 'local hosts use the DSH sandbox; no remote probe needed' }
    const result = await sandboxStatus(host)
    return { status: 'ok', type: 'ssh', host: host.name, sandbox: result }
  }

  return { exec, readFile, writeFile, listDir, probe, sandboxStatus }
}
