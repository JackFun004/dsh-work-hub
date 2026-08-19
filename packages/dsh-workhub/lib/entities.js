/**
 * work-hub 实体层：基于打开的 Domain 的增删查改。
 *
 * 记录是不可变数据：读取即返回存储对象本身，绝不原地改；写入走 put/update。
 */
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { PERMISSIONS } from './domain.js'
import { effectivePermission } from './modes.js'

/** 一条会话历史索引项的变更辅助。 */
function upsertSession(sessions, sessionId, now) {
  const i = sessions.findIndex((s) => s.sessionId === sessionId)
  if (i >= 0) {
    const out = [...sessions]
    out[i] = { ...out[i], lastActiveAt: now }
    return out
  }
  return [...sessions, { sessionId, messageCount: 0, lastActiveAt: now }]
}

function touchSession(sessions, sessionId, now) {
  const i = sessions.findIndex((s) => s.sessionId === sessionId)
  if (i < 0) return sessions
  const out = [...sessions]
  out[i] = {
    ...out[i],
    lastActiveAt: now,
    messageCount: (out[i].messageCount ?? 0) + 1,
  }
  return out
}

/**
 * 反查：sessionId 属于哪个 work-hub（遍历 workhubs.sessions 索引，首个命中）。
 * 会话归属唯一由 sessions 索引决定，不再依赖 bindings 表。
 */
function hubForSession(workhubs, sessionId) {
  if (!sessionId || typeof sessionId !== 'string') return undefined
  for (const [, hub] of workhubs.entries()) {
    if (hub.sessions.some((s) => s.sessionId === sessionId)) return hub
  }
  return undefined
}

export function createEntityLayer(domain) {
  const hosts = domain.table('hosts')
  const workhubs = domain.table('workhubs')
  const workspaces = domain.table('workspaces')
  const bindings = domain.table('bindings')

  const now = () => new Date().toISOString()

  return {
    // ---------- 主机 ----------
    listHosts() {
      return [...hosts.entries()].map(([, v]) => v)
    },
    getHost(id) {
      return hosts.get(id)
    },
    async createHost({ name, type = 'local', description, access }) {
      if (!name || typeof name !== 'string') throw new Error('work-hub: host name is required')
      if (type === 'ssh') {
        if (!access || !access.host || !access.username || !access.auth?.credentialRef) {
          throw new Error('work-hub: ssh host requires access { host, username, auth: { type, credentialRef } }')
        }
        if (!['key', 'password'].includes(access.auth.type)) {
          throw new Error('work-hub: ssh auth type must be "key" or "password"')
        }
      } else if (type !== 'local') {
        throw new Error(`work-hub: access type '${type}' is not supported yet (P2 supports 'local' | 'ssh')`)
      }
      const record = {
        id: randomUUID(),
        name,
        type,
        ...(description ? { description } : {}),
        ...(access ? { access } : {}),
        createdAt: now(),
        updatedAt: now(),
      }
      await hosts.put(record.id, record)
      return record
    },
    async deleteHost(id) {
      await hosts.delete(id)
    },

    // ---------- work-hub ----------
    listWorkHubs() {
      return [...workhubs.entries()].map(([, v]) => v)
    },
    getWorkHub(id) {
      return workhubs.get(id)
    },
    async createWorkHub({ title }) {
      if (!title || typeof title !== 'string') throw new Error('work-hub: title is required')
      const record = {
        id: randomUUID(),
        title,
        hostIds: [],
        workspaceIds: [],
        sessions: [],
        createdAt: now(),
        updatedAt: now(),
      }
      await workhubs.put(record.id, record)
      return record
    },
    async deleteWorkHub(id) {
      const hub = workhubs.get(id)
      if (!hub) return false
      for (const wsId of hub.workspaceIds) await workspaces.delete(wsId)
      // 清理历史遗留 bindings 行（新写入已停用；旧部署升级前的记录在此清掉）
      for (const [sid, b] of bindings.entries()) {
        if (b.workHubId === id) await bindings.delete(sid)
      }
      await workhubs.delete(id)
      return true
    },

    // ---------- 工作区 ----------
    listAllWorkspaces() {
      return [...workspaces.entries()].map(([, v]) => v)
    },
    getWorkspace(id) {
      return workspaces.get(id)
    },
    /** 解析工作区的完整上下文（工作区 + 所属主机 + 所属 work-hub）。 */
    resolveWorkspace(id) {
      const ws = workspaces.get(id)
      if (!ws) return undefined
      return { workspace: ws, host: hosts.get(ws.hostId), workHub: workhubs.get(ws.workHubId) }
    },
    listWorkspaces(workHubId) {
      return [...workspaces.entries()].map(([, v]) => v).filter((w) => w.workHubId === workHubId)
    },
    async addWorkspace({ workHubId, hostId, dir, permission }) {
      const hub = workhubs.get(workHubId)
      if (!hub) throw new Error('work-hub: unknown work-hub')
      const host = hosts.get(hostId)
      if (!host) throw new Error('work-hub: unknown host')
      if (!dir || typeof dir !== 'string') throw new Error('work-hub: workspace dir is required')
      if (!PERMISSIONS.includes(permission)) {
        throw new Error(`work-hub: permission must be one of ${PERMISSIONS.join(', ')}`)
      }
      const record = {
        id: randomUUID(),
        workHubId,
        hostId,
        dir,
        permission,
        createdAt: now(),
      }
      await workspaces.put(record.id, record)
      await workhubs.update(workHubId, (cur) => ({
        ...cur,
        workspaceIds: [...cur.workspaceIds, record.id],
        hostIds: cur.hostIds.includes(hostId) ? cur.hostIds : [...cur.hostIds, hostId],
        updatedAt: now(),
      }))
      return record
    },
    async removeWorkspace(id) {
      const ws = workspaces.get(id)
      if (!ws) return false
      await workspaces.delete(id)
      await workhubs.update(ws.workHubId, (cur) => ({
        ...cur,
        workspaceIds: cur.workspaceIds.filter((x) => x !== id),
        updatedAt: now(),
      }))
      return true
    },

    // ---------- 会话归属与历史 ----------
    /**
     * 会话归属摘要（由 workhubs.sessions 索引反查推导，不读 bindings 表）。
     * 返回 { sessionId, workHubId, since }；无归属返回 undefined。
     */
    bindingOf(sessionId) {
      const hub = hubForSession(workhubs, sessionId)
      if (!hub) return undefined
      const entry = hub.sessions.find((s) => s.sessionId === sessionId)
      return { sessionId, workHubId: hub.id, ...(entry && entry.lastActiveAt ? { since: entry.lastActiveAt } : {}) }
    },
    /** 全部归属摘要（{ sessionId, workHubId, since? }，由 workhubs.sessions 推导）。 */
    listBindings() {
      const out = []
      for (const [, hub] of workhubs.entries()) {
        for (const entry of hub.sessions) {
          out.push({
            sessionId: entry.sessionId,
            workHubId: hub.id,
            ...(entry.lastActiveAt ? { since: entry.lastActiveAt } : {}),
          })
        }
      }
      return out
    },
    /** 会话归属的 work-hub（sessions 索引反查；无则 undefined）。 */
    workHubOf(sessionId) {
      return hubForSession(workhubs, sessionId)
    },
    /**
     * 把会话并入指定 work-hub 的 sessions 索引（update 原子合并：读-改-写在
     * 存储队列内完成，并发归属不会互相覆盖；幂等，已存在则刷新 lastActiveAt）。
     */
    async attachSession(workHubId, sessionId) {
      if (!sessionId || typeof sessionId !== 'string') throw new Error('work-hub: sessionId is required')
      const hub = workhubs.get(workHubId)
      if (!hub) throw new Error('work-hub: unknown work-hub')
      const at = now()
      await workhubs.update(workHubId, (cur) => ({
        ...cur,
        sessions: upsertSession(cur.sessions, sessionId, at),
        updatedAt: at,
      }))
      return hub
    },
    /**
     * 兼容入口（RPC Remote 与 workhub_bind 工具仍暴露，向后兼容不破坏冒烟）：
     * 等价于 attachSession（merge 语义），不再写 bindings 表；会话归属统一由
     * sessions 索引 + history 自动推导。
     */
    async bindSession(sessionId, workHubId) {
      return this.attachSession(workHubId, sessionId)
    },
    /** 会话事件镜像：仅统计已归属会话的用户/助手消息。 */
    async recordMessage(sessionId) {
      const hub = hubForSession(workhubs, sessionId)
      if (!hub) return false
      await workhubs.update(hub.id, (cur) => ({
        ...cur,
        sessions: touchSession(cur.sessions, sessionId, now()),
        updatedAt: now(),
      }))
      return true
    },
    /**
     * 按会话工作目录推导归属 work-hub：精确匹配某工作区的 dir，或匹配锚定
     * 会话目录 $DSH_HOME/workhub/<hubId>（cwd === join(DSH_HOME, 'workhub', hub.id)）。
     * 返回 hub 或 undefined。history 自动归属用。
     */
    hubForCwd(cwd) {
      if (typeof cwd !== 'string' || cwd === '') return undefined
      const norm = (s) => s.replace(/\\/g, '/')
      const ncwd = norm(cwd)
      for (const [, ws] of workspaces.entries()) {
        if (norm(ws.dir) === ncwd) {
          const hub = workhubs.get(ws.workHubId)
          if (hub) return hub
        }
      }
      const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
      for (const [, hub] of workhubs.entries()) {
        if (norm(cwd) === norm(join(dshHome, 'workhub', hub.id))) return hub
      }
      return undefined
    },

    // ---------- 管理操作（B1） ----------
    async renameWorkHub(id, title) {
      if (!title || typeof title !== 'string' || !title.trim()) throw new Error('work-hub: title is required')
      const hub = workhubs.get(id)
      if (!hub) throw new Error('work-hub: unknown work-hub')
      const next = { ...hub, title: title.trim(), updatedAt: now() }
      await workhubs.put(id, next)
      return next
    },
    async setWorkspacePermission(id, permission) {
      if (!PERMISSIONS.includes(permission)) throw new Error(`work-hub: permission must be one of ${PERMISSIONS.join(', ')}`)
      const ws = workspaces.get(id)
      if (!ws) throw new Error('work-hub: unknown workspace')
      const next = { ...ws, permission }
      await workspaces.put(id, next)
      return next
    },
    /**
     * 编辑主机。patch 支持：
     * - `description`：描述（任意主机）
     * - `host` / `port` / `username` / `access`：SSH 接入参数（仅 type='ssh' 生效；
     *   `access` 为认证对象 `{ type, credentialRef }`，与域 schema 的
     *   `access.auth` 对应）。patch 为部分更新：未提供的字段沿用当前值。
     */
    async updateHost(id, patch) {
      const host = hosts.get(id)
      if (!host) throw new Error('work-hub: unknown host')
      const next = { ...host, updatedAt: now() }
      if (typeof patch.description === 'string') next.description = patch.description
      if (host.type === 'ssh' && patch && typeof patch === 'object') {
        const cur = host.access ?? {}
        const curAuth = cur.auth ?? {}
        const authPatch = patch.access && typeof patch.access === 'object' ? patch.access : {}
        const auth = {
          type: typeof authPatch.type === 'string' ? authPatch.type : curAuth.type,
          credentialRef: typeof authPatch.credentialRef === 'string' ? authPatch.credentialRef : curAuth.credentialRef,
        }
        const access = {
          host: typeof patch.host === 'string' ? patch.host : cur.host,
          port: typeof patch.port === 'number' ? patch.port : (cur.port ?? 22),
          username: typeof patch.username === 'string' ? patch.username : cur.username,
          auth,
        }
        if (!access.host || !access.username || !access.auth?.type || !access.auth?.credentialRef) {
          throw new Error('work-hub: ssh host requires access { host, username, auth: { type, credentialRef } }')
        }
        if (!['key', 'password'].includes(access.auth.type)) {
          throw new Error('work-hub: ssh auth type must be "key" or "password"')
        }
        if (!Number.isInteger(access.port) || access.port < 1 || access.port > 65535) {
          throw new Error('work-hub: ssh port must be an integer in 1..65535')
        }
        next.access = access
      }
      await hosts.put(id, next)
      return next
    },
    /** 把一组会话 id 幂等并入 work-hub 的会话索引（迁移用）。 */
    async mergeHubSessions(workHubId, sessionIds) {
      const hub = workhubs.get(workHubId)
      if (!hub) throw new Error('work-hub: unknown work-hub')
      const known = new Set(hub.sessions.map((entry) => entry.sessionId))
      const fresh = sessionIds.filter((id) => !known.has(id))
      if (fresh.length === 0) return hub
      const at = now()
      const next = {
        ...hub,
        sessions: [...hub.sessions, ...fresh.map((id) => ({ sessionId: id, messageCount: 0, lastActiveAt: at }))],
        updatedAt: at,
      }
      await workhubs.put(workHubId, next)
      return next
    },
    /** 把 sessionId 从指定 work-hub 的 sessions 索引移除（幂等；不在索引则 no-op）。 */
    async detachSession(workHubId, sessionId) {
      if (!sessionId || typeof sessionId !== 'string') throw new Error('work-hub: sessionId is required')
      const hub = workhubs.get(workHubId)
      if (!hub) throw new Error('work-hub: unknown work-hub')
      if (!hub.sessions.some((s) => s.sessionId === sessionId)) return false
      await workhubs.update(workHubId, (cur) => ({
        ...cur,
        sessions: cur.sessions.filter((s) => s.sessionId !== sessionId),
        updatedAt: now(),
      }))
      return true
    },
    /**
     * 删除空会话：仅当该会话存在于某 work-hub 的 sessions 索引且 messageCount===0
     * 时才允许，然后从所有 work-hub 的 sessions 索引移除。
     *
     * 物理删除说明：DSH 当前无公共的会话删除 API —— `dsh-session` 的 SessionStore
     * 只提供 create/enter/announce/flush/detachEntered（内部 entry 句柄，非 sessionId）；
     * `dsh-session-persistence` 的 service 只提供 create/append/list/inspect/load，
     * 没有 delete；api-gateway / api-remotes 也没有会话删除 RPC。故本操作只做
     * "work-hub 索引移除"（空会话无消息，索引移除即对用户不可见）；底层 JSONL 日志
     * 文件保留（可被原生会话列表恢复，也便于误删找回）。
     */
    async deleteEmptySession(sessionId) {
      if (!sessionId || typeof sessionId !== 'string') throw new Error('work-hub: sessionId is required')
      const hub = hubForSession(workhubs, sessionId)
      if (!hub) return { removed: false, reason: 'session is not in any work-hub' }
      const entry = hub.sessions.find((s) => s.sessionId === sessionId)
      if (!entry || entry.messageCount !== 0) {
        return { removed: false, reason: 'only empty sessions (0 messages) can be deleted; archive non-empty sessions instead' }
      }
      // 从所有 work-hub 的 sessions 索引移除（同一 sessionId 理论上只属一个 hub，仍全量清理）
      for (const [, h] of workhubs.entries()) {
        if (!h.sessions.some((s) => s.sessionId === sessionId)) continue
        await workhubs.update(h.id, (cur) => ({
          ...cur,
          sessions: cur.sessions.filter((s) => s.sessionId !== sessionId),
          updatedAt: now(),
        }))
      }
      return { removed: true, sessionId }
    },
    /** 删除主机前校验：任何 work-hub 引用了该主机则拒绝。 */
    hostReferenced(id) {
      for (const [, hub] of workhubs.entries()) {
        if (hub.workspaceIds.some((wsId) => workspaces.get(wsId)?.hostId === id)) return true
      }
      return false
    },
    /**
     * 按标题查 work-hub（首名命中；标题重复时取最早创建）。
     */
    workHubByTitle(title) {
      for (const [, hub] of workhubs.entries()) {
        if (hub.title === title) return hub
      }
      return undefined
    },

    // ---------- 会话权限模式（域存储；不写会话事件日志） ----------
    /**
     * 会话的 work-hub 权限模式（sessions 索引条目的 `mode` 字段）；
     * 无归属或无记录返回 undefined（custom 语义）。
     */
    getMode(sessionId) {
      if (!sessionId || typeof sessionId !== 'string') return undefined
      const hub = hubForSession(workhubs, sessionId)
      if (!hub) return undefined
      return hub.sessions.find((s) => s.sessionId === sessionId)?.mode
    },
    /**
     * 设置会话权限模式（幂等；仅对已归属某 work-hub 的会话生效）。
     * 返回是否写入成功（false = 会话尚未归属任何 work-hub）。
     */
    async setMode(sessionId, mode) {
      if (!sessionId || typeof sessionId !== 'string') throw new Error('work-hub: sessionId is required')
      const hub = hubForSession(workhubs, sessionId)
      if (!hub) return false
      const at = now()
      await workhubs.update(hub.id, (cur) => ({
        ...cur,
        sessions: cur.sessions.map((s) => (s.sessionId === sessionId ? { ...s, mode } : s)),
        updatedAt: at,
      }))
      return true
    },
    /** 某目录已被登记为某 work-hub 的工作区 → 返回该 hub（用于迁移去重，避免重命名后重复建）。 */
    workHubWithWorkspaceDir(dir) {
      const norm = (s) => s.replace(/\\/g, '/')
      const nd = norm(dir)
      for (const [, ws] of workspaces.entries()) {
        if (norm(ws.dir) !== nd) continue
        const hub = workhubs.get(ws.workHubId)
        if (hub) return hub
      }
      return undefined
    },
    /** (workHubId, hostId, dir) 三重去重查工作区；无则 undefined。 */
    workspaceOf(workHubId, hostId, dir) {
      const norm = (s) => s.replace(/\\/g, '/')
      const nd = norm(dir)
      for (const [, ws] of workspaces.entries()) {
        if (ws.workHubId === workHubId && ws.hostId === hostId && norm(ws.dir) === nd) return ws
      }
      return undefined
    },
    /** 按目录精确查工作区（任意 hub/主机；分隔符归一）；无则 undefined。 */
    workspaceForDir(dir) {
      const norm = (s) => s.replace(/\\/g, '/')
      const nd = norm(dir)
      for (const [, ws] of workspaces.entries()) {
        if (norm(ws.dir) === nd) return ws
      }
      return undefined
    },
    /** 按路径前缀命中工作区（文件路径 → 所属工作区；分隔符归一）；无则 undefined。 */
    workspaceForPath(p) {
      if (typeof p !== 'string') return undefined
      const norm = (s) => s.replace(/\\/g, '/')
      const np = norm(p)
      for (const [, ws] of workspaces.entries()) {
        const dir = norm(ws.dir)
        if (np === dir || np.startsWith(dir.endsWith('/') ? dir : dir + '/')) return ws
      }
      return undefined
    },
    /** 该主机是否所有工作区（任意 hub）都是 read-only（无工作区视为否）。 */
    hostAllReadOnly(hostId) {
      let found = false
      for (const [, ws] of workspaces.entries()) {
        if (ws.hostId !== hostId) continue
        found = true
        if (ws.permission !== 'read-only') return false
      }
      return found
    },
    /** 该 work-hub 涉及的主机 id 集合（由工作区推导）。 */
    hubHostIds(workHubId) {
      const set = new Set()
      for (const [, ws] of workspaces.entries()) {
        if (ws.workHubId === workHubId) set.add(ws.hostId)
      }
      return [...set]
    },
    /** 该 work-hub 第一个 type=local 主机的工作区（无则 undefined）。B1 侧边栏"新开会话"锚定用。 */
    localWorkspaceOf(workHubId) {
      for (const [, ws] of workspaces.entries()) {
        if (ws.workHubId !== workHubId) continue
        const host = hosts.get(ws.hostId)
        if (host && host.type === 'local') return ws
      }
      return undefined
    },

    // ---------- 权限执行辅助 ----------
    /**
     * 返回某路径命中的"生效只读" work-hub 工作区信息；未命中返回 undefined。
     * mode 为会话权限模式（lib/modes.js）：read-only 时全部工作区只读，
     * workhub-write / full-access 时不再拒绝；缺省 custom 按存储 permission。
     * 路径为规范化绝对路径（本地 fs 目标 displayPath 即 canonical）。
     */
    readOnlyViolationForPath(p, mode) {
      if (typeof p !== 'string') return undefined
      // Windows 路径分隔符统一为 '/' 后再做前缀判定（存库目录与 fs 目标均为规范绝对路径）。
      const norm = (s) => s.replace(/\\/g, '/')
      const np = norm(p)
      for (const [, ws] of workspaces.entries()) {
        if (effectivePermission(ws.permission, mode) !== 'read-only') continue
        const dir = norm(ws.dir)
        if (np === dir || np.startsWith(dir.endsWith('/') ? dir : dir + '/')) {
          const host = hosts.get(ws.hostId)
          const hub = workhubs.get(ws.workHubId)
          return {
            workspace: ws,
            hostName: host ? host.name : ws.hostId,
            workHubTitle: hub ? hub.title : ws.workHubId,
          }
        }
      }
      return undefined
    },
  }
}
