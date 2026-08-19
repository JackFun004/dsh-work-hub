/**
 * work-hub 客户端可调用 RPC 层（P3，Host 端）。
 *
 * 机制（以 npx 根真实源码为准，非臆测）：
 * - 服务类继承 `@deepseek-ai/dsh-typert-protocol` 的 TypertRemoteService，
 *   方法用 `Remote(exportName)` 装饰器打标。TS 编译产物（dsh-message-feedback）
 *   用的正是 `__esDecorate` + `Remote(...)` 这套标准 helper，这里在纯 JS 里原样
 *   复刻（源码依据：`@deepseek-ai/dsh-message-feedback/lib/index.js` 81-118 行、
 *   `@deepseek-ai/dsh-typert-protocol/lib/index.js`）。
 * - Host 端 `@deepseek-ai/dsh-api-gateway`（TypertGatewayService）拦截 `/api`
 *   RPC：`claimsEndpoint` 对带 `typertRemote` 绑定 + Remote 标记的服务做 SRC 反射
 *   （`collectSrcClaims` / `resolveSrcDescriptor`），因此本包**无需**生成
 *   `typert.host.js` / 导出 `./typert`（strict manifest 模式可后补）。
 * - Client 端经统一通道 `connection.rpc.call("/api", "workhub/<method>", { args })`
 *   调用（与 `@deepseek-ai/dsh-api-gateway/lib/client.js` 的 invoke 完全同通道）。
 *
 * SRC 反射约束（`@deepseek-ai/dsh-api-gateway/lib/index.js` methodParameterNames）：
 * 方法参数必须是简单标识符（无解构/默认值/rest），wire 名 = 参数名。
 * 本层方法统一收一个 `request` 参数（或零参数），返回值必须 lossless JSON。
 *
 * 注册即暴露：`new WorkhubService(ctx, 'workhub')` 即把服务挂到根 ctx
 * （`ctx.reflect.props['workhub']`），网关在首次 /api 调用时自动发现，无需其它注册代码。
 */
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { mkdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { runBootstrap } from './bootstrap.js'
import { effectivePermission, assertMode } from './modes.js'
import { listWorkhubCredentials, addWorkhubCredential } from './credentials.js'

// ---------------------------------------------------------------------------
// TS 新装饰器 helper（tslib 标准实现，复刻自
// @deepseek-ai/dsh-message-feedback/lib/index.js 81-118 行）。
// ---------------------------------------------------------------------------
var __runInitializers = function (thisArg, initializers, value) {
  var useValue = arguments.length > 2
  for (var i = 0; i < initializers.length; i++) {
    value = useValue ? initializers[i].call(thisArg, value) : initializers[i].call(thisArg)
  }
  return useValue ? value : void 0
}
var __esDecorate = function (ctor, descriptorIn, decorators, contextIn, initializers, extraInitializers) {
  function accept(f) {
    if (f !== void 0 && typeof f !== 'function') throw new TypeError('Function expected')
    return f
  }
  var kind = contextIn.kind
  var key = kind === 'getter' ? 'get' : kind === 'setter' ? 'set' : 'value'
  var target = !descriptorIn && ctor ? (contextIn['static'] ? ctor : ctor.prototype) : null
  var descriptor = descriptorIn || (target ? Object.getOwnPropertyDescriptor(target, contextIn.name) : {})
  var _ = void 0
  var done = false
  for (var i = decorators.length - 1; i >= 0; i--) {
    var context = {}
    for (var p in contextIn) context[p] = p === 'access' ? {} : contextIn[p]
    for (var p in contextIn.access) context.access[p] = contextIn.access[p]
    context.addInitializer = function (f) {
      if (done) throw new TypeError('Cannot add initializers after decoration has completed')
      extraInitializers.push(accept(f || null))
    }
    var result = (0, decorators[i])(
      kind === 'accessor'
        ? { get: descriptor.get, set: descriptor.set }
        : descriptor[key],
      context,
    )
    if (kind === 'accessor') {
      if (result === void 0) continue
      if (result === null || typeof result !== 'object') throw new TypeError('Object expected')
      if ((_ = accept(result.get))) descriptor.get = _
      if ((_ = accept(result.set))) descriptor.set = _
      if ((_ = accept(result.init))) initializers.unshift(_)
    } else if ((_ = accept(result))) {
      if (kind === 'field') initializers.unshift(_)
      else descriptor[key] = _
    }
  }
  if (target) Object.defineProperty(target, contextIn.name, descriptor)
  done = true
}

// 每个实例构造时运行装饰器 initializer（把 Remote 标记写到原型上，网关 SRC 扫描用）。
let _instanceExtraInitializers = []
const _metadata =
  typeof Symbol === 'function' && Symbol.metadata
    ? Object.create(TypertRemoteService[Symbol.metadata] ?? null)
    : void 0

/**
 * work-hub Remote 服务：所有方法都是 Client 可调端点（`workhub/<method>`）。
 *
 * 复用 `createEntityLayer`（apply 时创建，构造时注入）。方法直接返回
 * 实体层结果（plain JSON 记录）；校验失败由实体层抛 Error，网关包成
 * `{ ok: false, error: { code: 'internal', message } }`。
 */
export class WorkhubService extends TypertRemoteService {
  /**
   * @param ctx - 插件 fiber ctx（服务挂载点；fiber 卸载自动注销）。
   * @param entities - createEntityLayer(domain) 返回的实体层。
   * @param modeOf - sessionId → 权限模式（lib/modes.js）；缺省恒 custom。
   */
  constructor(ctx, entities, transport, modeOf) {
    super(ctx, 'workhub')
    this.ctx = ctx
    this.entities = entities
    this.transport = transport
    this.modeOf = modeOf
    __runInitializers(this, _instanceExtraInitializers)
  }

  /** 全量摘要：hosts + workhubs + workspaces + 归属（bindings 由 sessions 索引推导）。 */
  async listAll() {
    return {
      hosts: this.entities.listHosts(),
      workhubs: this.entities.listWorkHubs(),
      workspaces: this.entities.listAllWorkspaces(),
      bindings: this.entities.listBindings(),
    }
  }

  /** 当前会话归属摘要（由 sessions 索引反查；未归属返回 { bound: false, sessionId }）。 */
  async status(request) {
    const sessionId = request?.sessionId
    if (!sessionId || typeof sessionId !== 'string') throw new Error('work-hub: sessionId is required')
    const binding = this.entities.bindingOf(sessionId)
    if (!binding) return { bound: false, sessionId }
    const hub = this.entities.getWorkHub(binding.workHubId)
    return {
      bound: true,
      sessionId,
      workHubId: binding.workHubId,
      workHubTitle: hub ? hub.title : binding.workHubId,
      since: binding.since,
      hosts: hub
        ? [...new Set(this.entities.listWorkspaces(hub.id).map((ws) => ws.hostId))]
            .map((hid) => {
              const h = this.entities.getHost(hid)
              return h ? { id: h.id, name: h.name, type: h.type } : { id: hid }
            })
        : [],
      workspaces: hub ? this.entities.listWorkspaces(hub.id) : [],
    }
  }

  /** 创建主机（local|ssh，字段校验在实体层）。 */
  async createHost(request) {
    return await this.entities.createHost(request ?? {})
  }

  /**
   * 会话的 work-hub 权限模式状态（输入框下方选择器数据源）：
   * - mode：当前模式（custom 缺省）；
   * - workspaces：该 work-hub 各工作区 { dir, permission, effective }；
   * - readOnlyUpgrades：切换 workhub-write / full-access 时将被升级为可写的
   *   只读工作区（确认弹窗内容）；
   * - remoteHosts：涉及主机中 type=ssh 的（full-access 确认弹窗额外列出）。
   * 未归属会话返回 { bound: false }。
   */
  async permissionStatus(request) {
    const sessionId = request?.sessionId
    if (!sessionId || typeof sessionId !== 'string') throw new Error('work-hub: sessionId is required')
    const hub = this.entities.workHubOf(sessionId)
    if (!hub) return { bound: false, sessionId }
    const mode = (this.modeOf ? this.modeOf(sessionId) : undefined) ?? 'custom'
    const wsList = this.entities.listWorkspaces(hub.id)
    const involvedHosts = [...new Set(wsList.map((ws) => ws.hostId))]
      .map((hid) => this.entities.getHost(hid))
      .filter(Boolean)
    return {
      bound: true,
      sessionId,
      workHubId: hub.id,
      workHubTitle: hub.title,
      mode,
      workspaces: wsList.map((ws) => ({
        dir: ws.dir,
        permission: ws.permission,
        effective: effectivePermission(ws.permission, mode),
      })),
      readOnlyUpgrades: wsList
        .filter((ws) => ws.permission === 'read-only')
        .map((ws) => ({ dir: ws.dir, permission: ws.permission })),
      remoteHosts: involvedHosts.filter((h) => h.type === 'ssh').map((h) => ({ id: h.id, name: h.name })),
    }
  }

  /** 设置会话的 work-hub 权限模式（写入域存储 sessions 索引，重启可恢复）。 */
  async setPermissionMode(request) {
    const sessionId = request?.sessionId
    const mode = assertMode(request?.mode)
    if (!sessionId || typeof sessionId !== 'string') throw new Error('work-hub: sessionId is required')
    const applied = await this.entities.setMode(sessionId, mode)
    if (!applied) throw new Error('work-hub: session is not bound to any work-hub')
    return { ok: true, sessionId, mode }
  }

  /** 列出符合 work-hub 约定的既有凭据（{ name, type, ref }）。 */
  async listCredentials() {
    return { credentials: listWorkhubCredentials() }
  }

  /** 添加凭据：{ name, type: 'key'|'password', password?, keyFilePath? } → 写入 YAML（credentials.set）。 */
  async addCredential(request) {
    const credentials = this.ctx.get('credentials')
    return await addWorkhubCredential(credentials, request ?? {})
  }

  /** 创建 work-hub。 */
  async createWorkHub(request) {
    return await this.entities.createWorkHub(request ?? {})
  }

  /** 添加工作区（workHubId/hostId/dir/permission）。 */
  async addWorkspace(request) {
    return await this.entities.addWorkspace(request ?? {})
  }

  /** 移除工作区。 */
  async removeWorkspace(request) {
    const removed = await this.entities.removeWorkspace(request?.workspaceId)
    return { removed }
  }

  /**
   * @deprecated 保留向后兼容（Remote 契约名不变）：语义即把会话并入指定
   * work-hub 的 sessions 索引（等价 mergeHubSessions），不再写 bindings 表；
   * 新会话归属由 host 端 session/event 监听按 cwd 自动推导，UI 已不再调用本端点。
   */
  async bindSession(request) {
    return await this.entities.bindSession(request?.sessionId, request?.workHubId)
  }

  /** 迁移：默认本机 + 为每个原生 workspace 建同名 work-hub、登记目录工作区、并入会话。 */
  async migrateFromWorkspaces() {
    const registry = this.ctx.get('workspaceRegistry')
    if (!registry) throw new Error('work-hub: workspaceRegistry unavailable')
    const out = await runBootstrap(this.ctx, this.entities)
    return {
      workspaces: out.migrated.length,
      created: out.createdHubs,
      merged: out.mergedSessions,
      workspacesAdded: out.addedWorkspaces,
      localHostSeeded: out.localHostSeeded,
      items: out.migrated,
    }
  }

  /** 主机连接状态：local 恒 ok；ssh 做一次轻量 exec（8s 超时）。 */
  async hostStatuses() {
    const hosts = this.entities.listHosts()
    const ping = async (host) => {
      if (host.type !== 'ssh') return { hostId: host.id, status: 'ok', type: 'local' }
      if (!this.transport) return { hostId: host.id, status: 'unknown', type: 'ssh', reason: 'no transport' }
      try {
        await Promise.race([
          this.transport.exec(host, 'true'),
          new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 8000)),
        ])
        return { hostId: host.id, status: 'ok', type: 'ssh' }
      } catch (err) {
        return { hostId: host.id, status: 'unreachable', type: 'ssh', reason: String(err && err.message ? err.message : err) }
      }
    }
    return await Promise.all(hosts.map(ping))
  }

  /** 重命名 work-hub。 */
  async renameWorkHub(request) {
    return await this.entities.renameWorkHub(request?.workHubId, request?.title)
  }

  /** 修改工作区权限（read-only | workspace-write | danger-full-access）。 */
  async setWorkspacePermission(request) {
    return await this.entities.setWorkspacePermission(request?.workspaceId, request?.permission)
  }

  /** 编辑主机（description 等）。 */
  async updateHost(request) {
    return await this.entities.updateHost(request?.hostId, request?.patch ?? {})
  }

  /** 删除主机；若被任何 work-hub 引用则拒绝。 */
  async deleteHost(request) {
    if (this.entities.hostReferenced(request?.hostId)) {
      return { ok: false, reason: 'host is referenced by work-hubs; delete those work-hubs first' }
    }
    await this.entities.deleteHost(request?.hostId)
    return { ok: true }
  }

  /** 删除 work-hub（连同其全部工作区与绑定）。侧边栏菜单"删除"用。 */
  async deleteWorkHub(request) {
    const removed = await this.entities.deleteWorkHub(request?.workHubId)
    return { removed }
  }

  /**
   * 锚定该 work-hub 的新会话起点。
   * 1) 去重：该 hub 已存在 messageCount===0 的空会话 → 直接返回 { sessionId }
   *    （复用，不新建）。返回的 sessionId 若 sessionPersistence 可用则校验确实存在，
   *    校验不过说明索引过期 → 清理该过期索引项并走新建路径；无持久层服务时信任索引
   *    （取舍：索引项均由真实会话事件写入，风险是归档/移除后仍残留，校验分支兜底）。
   * 2) 否则维持现状：锚定第一个 type=local 的工作区（realpath 校验目录存在后，
   *    经 workspaceRegistry 建/复用原生 workspace），返回 { workspaceId, dir }。
   * 侧边栏"加号新开会话"与 hero 选择器用：client 拿到 sessionId 直接 open()，
   *    拿到 workspaceId 调 workspaces.startSession。
   */
  async sessionAnchor(request) {
    const workHubId = request?.workHubId
    if (!workHubId || typeof workHubId !== 'string') throw new Error('work-hub: workHubId is required')
    const hub = this.entities.getWorkHub(workHubId)
    if (!hub) throw new Error('work-hub: unknown work-hub')
    // 1) 复用空会话：一个 work-hub 只有一个"新会话"
    const emptyEntry = hub.sessions.find((s) => s.messageCount === 0)
    if (emptyEntry) {
      const sessionId = emptyEntry.sessionId
      const persistence = this.ctx.get('sessionPersistence')
      if (persistence === undefined) return { sessionId }
      try {
        const metas = await persistence.list()
        if (metas.some((m) => m.id === sessionId)) return { sessionId }
        // 索引里的空会话在持久层已不存在 → 清理过期索引项，走新建路径
        await this.entities.detachSession(workHubId, sessionId)
      } catch {
        // 校验失败（服务异常）→ 信任索引（取舍见方法注释）
        return { sessionId }
      }
    }
    const registry = this.ctx.get('workspaceRegistry')
    if (!registry) throw new Error('work-hub: workspaceRegistry unavailable')
    // 2) 优先复用该 work-hub 的本地工作区目录
    const localWs = this.entities.localWorkspaceOf(workHubId)
    let dir = localWs ? localWs.dir : void 0
    // 3) 回退：work-hub 专属会话目录（~/.dsh/workhub/<hubId>）——会话持久化不依赖任何工作区
    if (!dir) {
      const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
      dir = join(dshHome, 'workhub', hub.id)
      mkdirSync(dir, { recursive: true })
    }
    let canonical
    try {
      canonical = realpathSync(dir)
    } catch {
      throw new Error(`work-hub: workspace directory does not exist: ${dir}`)
    }
    const existing = registry.list().find((candidate) => candidate.path === canonical)
    const native = existing ?? (await registry.create(canonical, `${hub.title} · sessions`))
    return { workspaceId: native.id, dir: canonical }
  }

  /**
   * 删除空会话（messageCount===0）：从所有 work-hub 的 sessions 索引移除。
   * 仅索引移除 —— DSH 无公共会话删除 API（见 entities.deleteEmptySession 注释）。
   * 返回 { removed: true, sessionId } 或 { removed: false, reason }。
   */
  async deleteEmptySession(request) {
    return await this.entities.deleteEmptySession(request?.sessionId)
  }
}

// 对每个 Remote 方法执行装饰器（等价于 TS `@Remote('listAll')` 的编译输出）。
// `Remote(exportName)` 返回标准方法装饰器；`__esDecorate` 把 initializer 挂到
// `_instanceExtraInitializers`，首个实例构造时写入原型标记。
__esDecorate(
  WorkhubService,
  null,
  [Remote('listAll')],
  {
    kind: 'method',
    name: 'listAll',
    static: false,
    private: false,
    access: { has: (obj) => 'listAll' in obj, get: (obj) => obj.listAll },
    metadata: _metadata,
  },
  null,
  _instanceExtraInitializers,
)
__esDecorate(
  WorkhubService,
  null,
  [Remote('status')],
  {
    kind: 'method',
    name: 'status',
    static: false,
    private: false,
    access: { has: (obj) => 'status' in obj, get: (obj) => obj.status },
    metadata: _metadata,
  },
  null,
  _instanceExtraInitializers,
)
__esDecorate(
  WorkhubService,
  null,
  [Remote('createHost')],
  {
    kind: 'method',
    name: 'createHost',
    static: false,
    private: false,
    access: { has: (obj) => 'createHost' in obj, get: (obj) => obj.createHost },
    metadata: _metadata,
  },
  null,
  _instanceExtraInitializers,
)
__esDecorate(
  WorkhubService,
  null,
  [Remote('createWorkHub')],
  {
    kind: 'method',
    name: 'createWorkHub',
    static: false,
    private: false,
    access: { has: (obj) => 'createWorkHub' in obj, get: (obj) => obj.createWorkHub },
    metadata: _metadata,
  },
  null,
  _instanceExtraInitializers,
)
__esDecorate(
  WorkhubService,
  null,
  [Remote('addWorkspace')],
  {
    kind: 'method',
    name: 'addWorkspace',
    static: false,
    private: false,
    access: { has: (obj) => 'addWorkspace' in obj, get: (obj) => obj.addWorkspace },
    metadata: _metadata,
  },
  null,
  _instanceExtraInitializers,
)
__esDecorate(
  WorkhubService,
  null,
  [Remote('removeWorkspace')],
  {
    kind: 'method',
    name: 'removeWorkspace',
    static: false,
    private: false,
    access: { has: (obj) => 'removeWorkspace' in obj, get: (obj) => obj.removeWorkspace },
    metadata: _metadata,
  },
  null,
  _instanceExtraInitializers,
)
__esDecorate(
  WorkhubService,
  null,
  [Remote('bindSession')],
  {
    kind: 'method',
    name: 'bindSession',
    static: false,
    private: false,
    access: { has: (obj) => 'bindSession' in obj, get: (obj) => obj.bindSession },
    metadata: _metadata,
  },
  null,
  _instanceExtraInitializers,
)

__esDecorate(
  WorkhubService,
  null,
  [Remote('migrateFromWorkspaces')],
  {
    kind: 'method',
    name: 'migrateFromWorkspaces',
    static: false,
    private: false,
    access: { has: (obj) => 'migrateFromWorkspaces' in obj, get: (obj) => obj.migrateFromWorkspaces },
    metadata: _metadata,
  },
  null,
  _instanceExtraInitializers,
)
__esDecorate(
  WorkhubService,
  null,
  [Remote('hostStatuses')],
  {
    kind: 'method',
    name: 'hostStatuses',
    static: false,
    private: false,
    access: { has: (obj) => 'hostStatuses' in obj, get: (obj) => obj.hostStatuses },
    metadata: _metadata,
  },
  null,
  _instanceExtraInitializers,
)
__esDecorate(
  WorkhubService,
  null,
  [Remote('renameWorkHub')],
  {
    kind: 'method',
    name: 'renameWorkHub',
    static: false,
    private: false,
    access: { has: (obj) => 'renameWorkHub' in obj, get: (obj) => obj.renameWorkHub },
    metadata: _metadata,
  },
  null,
  _instanceExtraInitializers,
)
__esDecorate(
  WorkhubService,
  null,
  [Remote('setWorkspacePermission')],
  {
    kind: 'method',
    name: 'setWorkspacePermission',
    static: false,
    private: false,
    access: { has: (obj) => 'setWorkspacePermission' in obj, get: (obj) => obj.setWorkspacePermission },
    metadata: _metadata,
  },
  null,
  _instanceExtraInitializers,
)
__esDecorate(
  WorkhubService,
  null,
  [Remote('updateHost')],
  {
    kind: 'method',
    name: 'updateHost',
    static: false,
    private: false,
    access: { has: (obj) => 'updateHost' in obj, get: (obj) => obj.updateHost },
    metadata: _metadata,
  },
  null,
  _instanceExtraInitializers,
)
__esDecorate(
  WorkhubService,
  null,
  [Remote('deleteHost')],
  {
    kind: 'method',
    name: 'deleteHost',
    static: false,
    private: false,
    access: { has: (obj) => 'deleteHost' in obj, get: (obj) => obj.deleteHost },
    metadata: _metadata,
  },
  null,
  _instanceExtraInitializers,
)
__esDecorate(
  WorkhubService,
  null,
  [Remote('deleteWorkHub')],
  {
    kind: 'method',
    name: 'deleteWorkHub',
    static: false,
    private: false,
    access: { has: (obj) => 'deleteWorkHub' in obj, get: (obj) => obj.deleteWorkHub },
    metadata: _metadata,
  },
  null,
  _instanceExtraInitializers,
)
__esDecorate(
  WorkhubService,
  null,
  [Remote('sessionAnchor')],
  {
    kind: 'method',
    name: 'sessionAnchor',
    static: false,
    private: false,
    access: { has: (obj) => 'sessionAnchor' in obj, get: (obj) => obj.sessionAnchor },
    metadata: _metadata,
  },
  null,
  _instanceExtraInitializers,
)
__esDecorate(
  WorkhubService,
  null,
  [Remote('deleteEmptySession')],
  {
    kind: 'method',
    name: 'deleteEmptySession',
    static: false,
    private: false,
    access: { has: (obj) => 'deleteEmptySession' in obj, get: (obj) => obj.deleteEmptySession },
    metadata: _metadata,
  },
  null,
  _instanceExtraInitializers,
)
__esDecorate(
  WorkhubService,
  null,
  [Remote('permissionStatus')],
  {
    kind: 'method',
    name: 'permissionStatus',
    static: false,
    private: false,
    access: { has: (obj) => 'permissionStatus' in obj, get: (obj) => obj.permissionStatus },
    metadata: _metadata,
  },
  null,
  _instanceExtraInitializers,
)
__esDecorate(
  WorkhubService,
  null,
  [Remote('setPermissionMode')],
  {
    kind: 'method',
    name: 'setPermissionMode',
    static: false,
    private: false,
    access: { has: (obj) => 'setPermissionMode' in obj, get: (obj) => obj.setPermissionMode },
    metadata: _metadata,
  },
  null,
  _instanceExtraInitializers,
)
__esDecorate(
  WorkhubService,
  null,
  [Remote('listCredentials')],
  {
    kind: 'method',
    name: 'listCredentials',
    static: false,
    private: false,
    access: { has: (obj) => 'listCredentials' in obj, get: (obj) => obj.listCredentials },
    metadata: _metadata,
  },
  null,
  _instanceExtraInitializers,
)
__esDecorate(
  WorkhubService,
  null,
  [Remote('addCredential')],
  {
    kind: 'method',
    name: 'addCredential',
    static: false,
    private: false,
    access: { has: (obj) => 'addCredential' in obj, get: (obj) => obj.addCredential },
    metadata: _metadata,
  },
  null,
  _instanceExtraInitializers,
)

/** 便捷工厂：apply 里 `createWorkhubService(ctx, entities, transport, modeOf)` 一行接入。 */
export function createWorkhubService(ctx, entities, transport, modeOf) {
  return new WorkhubService(ctx, entities, transport, modeOf)
}
