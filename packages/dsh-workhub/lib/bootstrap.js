/**
 * work-hub 启动引导（apply 时执行，幂等可重复跑）。
 *
 * 1. **默认本机**：hosts 表为空时自动创建 type=local 主机「本机」——
 *    插件装好后即有一台可用主机，设置页不再引导"添加主机"。
 * 2. **原生 workspace 迁移**：对 workspaceRegistry 中每个既有 workspace：
 *    - 建同名 work-hub（已有同标题 hub 则复用；若某 work-hub 已登记过该目录
 *      则直接复用其 hub，避免用户改名后重复建）；
 *    - 把其目录登记为该 hub 的本机工作区（`workspace-write`，幂等）；
 *    - 把其 sessionIds 并入该 hub 的会话索引（幂等）——旧会话因此出现在
 *      左侧 work-hub 列表，不再"看不到"。
 *
 * registry 是软依赖：apply 时尚未就绪则返回 early，由 index.js 的
 * 惰性重试兜底（首次工具调用/会话事件时再跑一次）。
 */
export const LOCAL_HOST_NAME = '本机'

/** 迁移单个原生 workspace → work-hub（幂等）。返回 { hub, merged }。 */
export async function migrateOneWorkspace(ctx, entities, localHostId, ws) {
  const dir = ws.path
  // 该目录已属于某 work-hub → 复用其 hub（目录是归属的更强证据）
  let hub = entities.workHubWithWorkspaceDir(dir)
  if (!hub) {
    hub = entities.workHubByTitle(ws.title) ?? (await entities.createWorkHub({ title: ws.title }))
  }
  // 登记目录为本机工作区（幂等：同 hub+host+dir 已存在则跳过）
  if (!entities.workspaceOf(hub.id, localHostId, dir)) {
    await entities.addWorkspace({ workHubId: hub.id, hostId: localHostId, dir, permission: 'workspace-write' })
  }
  // 会话并入索引（幂等：已在 sessions 里的跳过）。
  // 会话来源两路并取：
  //   a) ws.sessionIds（workspace registry 的归属索引——依赖其会话头路径索引，
  //      zstd 等压缩头或索引缺失时会为空）；
  //   b) sessionPersistence.list() 按 cwd 精确匹配兜底（该 workspace 目录下的
  //      所有会话都并入，保证旧会话在左侧 work-hub 列表可见）。
  const norm = (s) => s.replace(/\\/g, '/')
  const ids = new Set(ws.sessionIds ?? [])
  const persist = ctx.get('sessionPersistence')
  if (persist && typeof persist.list === 'function') {
    try {
      const metas = await persist.list()
      const ndir = norm(dir)
      for (const m of metas) {
        if (m && typeof m.id === 'string' && typeof m.cwd === 'string' && norm(m.cwd) === ndir) {
          ids.add(m.id)
        }
      }
    } catch {
      /* 兜底失败不影响主流程 */
    }
  }
  const known = new Set(hub.sessions.map((entry) => entry.sessionId))
  const missing = [...ids].filter((id) => !known.has(id))
  if (missing.length > 0) {
    await entities.mergeHubSessions(hub.id, missing)
  }
  return { hub, merged: missing.length }
}

/**
 * 执行引导。返回统计（未迁移/未建主机时对应计数为 0）。
 * 任何单个 workspace 的失败只记录在该项 error 上，不中断整体。
 */
export async function runBootstrap(ctx, entities) {
  const out = {
    localHostSeeded: false,
    migrated: [],
    createdHubs: 0,
    addedWorkspaces: 0,
    mergedSessions: 0,
    registryAvailable: false,
    persistenceAvailable: false,
    workspaceCount: 0,
  }
  // 1) 默认本机
  if (entities.listHosts().length === 0) {
    await entities.createHost({ name: LOCAL_HOST_NAME, type: 'local', description: '本机（默认）' })
    out.localHostSeeded = true
  }
  const localHost = entities.listHosts().find((h) => h.type === 'local')
  if (!localHost) return out
  // 2) workspace 迁移（软依赖：registry 未就绪 → 静默跳过，由惰性重试兜底）
  const registry = ctx.get('workspaceRegistry')
  out.registryAvailable = registry !== undefined
  if (!registry) return out
  let workspaces
  try {
    workspaces = registry.list()
    out.workspaceCount = workspaces.length
  } catch {
    return out
  }
  const persist = ctx.get('sessionPersistence')
  out.persistenceAvailable = persist !== undefined && typeof persist.list === 'function'
  for (const ws of workspaces) {
    try {
      const before = entities.listWorkHubs().length
      const wsBefore = entities.listAllWorkspaces().length
      const { hub, merged } = await migrateOneWorkspace(ctx, entities, localHost.id, ws)
      out.migrated.push({ title: ws.title, dir: ws.path, workHubId: hub.id })
      if (entities.listWorkHubs().length > before) out.createdHubs += 1
      if (entities.listAllWorkspaces().length > wsBefore) out.addedWorkspaces += 1
      out.mergedSessions += merged
    } catch (err) {
      out.migrated.push({ title: ws.title, dir: ws.path, error: String(err?.message ?? err) })
    }
  }
  return out
}
