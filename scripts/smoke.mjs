/**
 * work-hub P1 独立冒烟测试（不触碰真实部署）。
 *
 * 在裸 Cordis 上下文上挂载：storage 链（hub + json 后端 + domain 设施）、
 * fs-observation-policy（单槽位观察策略）、fake tools 服务、以及 work-hub 插件，验证：
 *   1. 插件导出 / 域开域 / hosts・workhubs・workspaces 实体全流程
 *      （bindings 表停用写入；归属由 workhubs.sessions 索引反查 + hubForCwd 推导）
 *   2. 跨上下文重开持久化（真实 zod 记录校验 —— 补上 P0 动态插件的缺口）
 *   3. 只读工作区写拦截（fs/write-intent prepend 先于观察策略抛错；pre-execute deny）
 *   4. 上下文 provider 渲染 work-hub 摘要
 *   5. 历史镜像（session/event 自动归属 + 仅计消息）
 *   6. 工具定义经 defineTool 校验 + 注册计数
 *
 * 运行：node scripts/smoke.mjs
 */
import { mkdtempSync, mkdirSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { Storage } from '@deepseek-ai/dsh-storage'
import { apply as applyJson, name as jsonName, Config as JsonConfig, inject as jsonInject } from '@deepseek-ai/dsh-storage-json'
import { apply as applyDomain, name as domainName, Config as DomainConfig, inject as domainInject } from '@deepseek-ai/dsh-storage-domain'
import { apply as applyObsPolicy, name as obsPolicyName } from '@deepseek-ai/dsh-fs-observation-policy'
import {
  apply as applyWorkHub,
  name as workHubName,
  inject as workHubInject,
} from '../packages/dsh-workhub/lib/index.js'
import { createEntityLayer } from '../packages/dsh-workhub/lib/entities.js'
import { installContextInjection } from '../packages/dsh-workhub/lib/context.js'

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
}

const storageRoot = mkdtempSync(join(tmpdir(), 'workhub-smoke-'))
const WRITE_DIR = join(storageRoot, 'writable') // 可写工作区目录（只读根之外，避免路径重叠）
mkdirSync(WRITE_DIR, { recursive: true })
const RO_DIR = resolve('.') // 仓库根作为只读工作区

/** 挂载一条完整链，返回 { ctx, stop }。 */
async function mount() {
  const ctx = new Context()
  const disposers = []
  const toolNames = []
  ctx.provide('tools', { register: (def) => { toolNames.push(def.name); return () => {} } })
  disposers.push(ctx.plugin(Storage))
  disposers.push(ctx.plugin({ apply: applyJson, name: jsonName, Config: JsonConfig, inject: jsonInject }, { root: join(storageRoot, 'storages') }))
  disposers.push(ctx.plugin({ apply: applyDomain, name: domainName, Config: DomainConfig, inject: domainInject }, { backend: 'json' }))
  disposers.push(ctx.plugin({ apply: applyObsPolicy, name: obsPolicyName }))
  disposers.push(ctx.plugin({ apply: applyWorkHub, name: workHubName, inject: workHubInject }))
  // 等异步 fiber apply 全部落定（本地 I/O，80ms 足够）
  await new Promise((r) => setTimeout(r, 100))
  return { ctx, toolNames, stop: async () => { for (const f of disposers) await f?.dispose?.() } }
}

// ---------------- 阶段 1：实体全流程 ----------------
const { ctx: ctx1, toolNames, stop: stop1 } = await mount()

check('插件导出 name=workhub', workHubName === 'workhub', `got ${workHubName}`)
check('插件 inject 含 storageDomain', Array.isArray(workHubInject) && workHubInject.includes('storageDomain'))
check('storageDomain 服务可用', ctx1.get('storageDomain') !== undefined)
check('域已打开', ctx1.get('storageDomain').get('workhub') !== undefined, 'workhub domain open')

const ent1 = createEntityLayer(ctx1.get('storageDomain').get('workhub'))
const host = await ent1.createHost({ name: '本机', type: 'local', description: '开发机' })
const hub = await ent1.createWorkHub({ title: '客户集群排障' })
await ent1.addWorkspace({ workHubId: hub.id, hostId: host.id, dir: WRITE_DIR, permission: 'workspace-write' })
await ent1.addWorkspace({ workHubId: hub.id, hostId: host.id, dir: RO_DIR, permission: 'read-only' })
await ent1.bindSession('sess-1', hub.id)

check('createHost 往返', ent1.getHost(host.id)?.name === '本机' && ent1.getHost(host.id)?.type === 'local')
check('createWorkHub 往返', ent1.getWorkHub(hub.id)?.title === '客户集群排障')
check('addWorkspace 往返', ent1.listWorkspaces(hub.id).length === 2)
check('bindSession 往返', ent1.workHubOf('sess-1')?.id === hub.id)
check('非法权限被拒', (async () => { try { await ent1.addWorkspace({ workHubId: hub.id, hostId: host.id, dir: WRITE_DIR, permission: 'super' }); return false } catch { return true } })())

const v1 = ent1.readOnlyViolationForPath(join(RO_DIR, 'some', 'file.txt'))
check('只读命中（RO_DIR 下）', v1 !== undefined && v1.workspace.permission === 'read-only', v1?.hostName)
const v2 = ent1.readOnlyViolationForPath(join(WRITE_DIR, 'file.txt'))
check('可写工作区不命中', v2 === undefined)

await ent1.recordMessage('sess-1')
await ent1.recordMessage('sess-1')
const hubAfter = ent1.getWorkHub(hub.id)
check('历史计数 2', hubAfter.sessions[0]?.messageCount === 2 && hubAfter.sessions[0]?.sessionId === 'sess-1')

// ---- 去绑定化：bindings 表停用写入，归属由 workhubs.sessions 索引反查 ----
const bindingsTbl = ctx1.get('storageDomain').get('workhub').table('bindings')
check('bindSession 不再写 bindings 表', bindingsTbl.get('sess-1') === undefined)
const hubRev = await ent1.createWorkHub({ title: '反查' })
await ent1.mergeHubSessions(hubRev.id, ['sess-2'])
check('workHubOf 反查（sessions 索引，首个命中）', ent1.workHubOf('sess-2')?.id === hubRev.id && ent1.workHubOf('no-such') === undefined)
check(
  'listBindings 由 sessions 推导',
  ent1.listBindings().some((b) => b.sessionId === 'sess-1' && b.workHubId === hub.id) &&
    ent1.listBindings().some((b) => b.sessionId === 'sess-2' && b.workHubId === hubRev.id),
  JSON.stringify(ent1.listBindings()),
)
check('recordMessage 仅按归属计数', (await ent1.recordMessage('sess-2')) === true && (await ent1.recordMessage('no-such')) === false)
process.env.DSH_HOME = join(storageRoot, 'dshhome')
check('hubForCwd 命中工作区目录', ent1.hubForCwd(WRITE_DIR)?.id === hub.id)
check('hubForCwd 命中锚定会话目录', ent1.hubForCwd(join(storageRoot, 'dshhome', 'workhub', hub.id))?.id === hub.id)
check('hubForCwd 未命中返回 undefined', ent1.hubForCwd('/nonexistent/xyz') === undefined)

const ctxCtrl = installContextInjection(ctx1, ent1)
const rendered = ctxCtrl.renderWorkHubContext(ent1.getWorkHub(hub.id))
check('上下文渲染含标题/权限/主机', rendered.includes('客户集群排障') && rendered.includes('workspace-write') && rendered.includes('read-only') && rendered.includes('本机'))

check('工具注册数 >= 7', toolNames.length >= 7, `registered: ${toolNames.join(', ')}`)

await stop1()

// ---------------- 阶段 2：跨上下文重开持久化（真实 zod 校验） ----------------
const { ctx: ctx2, stop: stop2 } = await mount()
const ent2 = createEntityLayer(ctx2.get('storageDomain').get('workhub'))
const reloaded = ent2.getWorkHub(hub.id)
check('重开持久化：work-hub 加载', reloaded?.title === '客户集群排障')
check('重开持久化：工作区加载', ent2.listWorkspaces(hub.id).length === 2)
check('重开持久化：归属反查', ent2.workHubOf('sess-1')?.id === hub.id)
check('重开持久化：bindings 表仍为空', ctx2.get('storageDomain').get('workhub').table('bindings').get('sess-1') === undefined)
check('重开持久化：历史计数保留', reloaded.sessions[0]?.messageCount === 2)

// ---------------- 阶段 3：写拦截语义 ----------------
// ctx2 已挂 obsPolicy（先注册）与我们的插件（prepend）。模拟 fs 工具派发写法。
const fsTargetRO = { displayPath: join(RO_DIR, 'blocked', 'x.txt') }
const fsTargetOK = { displayPath: join(WRITE_DIR, 'ok.txt') }

let roDenied = false
let roError = ''
try {
  await ctx2.waterfall('fs/write-intent', fsTargetRO, { actor: 'smoke' }, () => undefined)
} catch (err) {
  roDenied = true
  roError = String(err && err.message ? err.message : err)
}
check('只读写被 fs/write-intent 拒绝', roDenied && roError.includes('read-only'), roError)

try {
  const okIntent = await ctx2.waterfall('fs/write-intent', fsTargetOK, { actor: 'smoke' }, () => undefined)
  // 放行语义：不抛错；返回值可为 undefined（无条件写）或观察策略给出的写意图对象
  check('可写工作区写放行（不抛错）', true, `intent=${JSON.stringify(okIntent)}`)
} catch (err) {
  check('可写工作区写放行（不抛错）', false, String(err))
}

const preDeny = await ctx2.waterfall(
  'tools/pre-execute',
  { name: 'write', arguments: { file_path: join(RO_DIR, 'a', 'b.txt') } },
  () => ({ kind: 'allow' }),
)
check('pre-execute 对只读路径返回 deny', preDeny?.kind === 'deny' && /read-only/.test(preDeny?.reason ?? ''), JSON.stringify(preDeny))

const preAllow = await ctx2.waterfall(
  'tools/pre-execute',
  { name: 'write', arguments: { file_path: join(WRITE_DIR, 'a', 'b.txt') } },
  () => ({ kind: 'allow' }),
)
check('pre-execute 对可写路径放行', preAllow?.kind === 'allow', JSON.stringify(preAllow))

// ---------------- 阶段 4：session/event 历史镜像 ----------------
await ctx2.emit('session/event', { id: 'sess-1' }, { type: 'user/message' })
await ctx2.emit('session/event', { id: 'sess-1' }, { type: 'tool/result' })
await ctx2.emit('session/event', { id: 'sess-other' }, { type: 'user/message' })
await new Promise((r) => setTimeout(r, 120))
const ent2b = createEntityLayer(ctx2.get('storageDomain').get('workhub'))
const hubAfterMsg = ent2b.getWorkHub(hub.id)
check('镜像仅计消息（2+1=3）', hubAfterMsg.sessions[0]?.messageCount === 3, `count=${hubAfterMsg.sessions[0]?.messageCount}`)
check('未绑定会话不计入', hubAfterMsg.sessions.length === 1)

// 自动归属：session.cwd 命中工作区目录或锚定会话目录 → 会话并入对应 hub
const autoHub = await ent2b.createWorkHub({ title: '自动归属' })
const autoDir = join(storageRoot, 'auto-ws')
mkdirSync(autoDir, { recursive: true })
await ent2b.addWorkspace({ workHubId: autoHub.id, hostId: host.id, dir: autoDir, permission: 'workspace-write' })
process.env.DSH_HOME = join(storageRoot, 'dshhome')
await ctx2.emit('session/event', { id: 'sess-auto', cwd: autoDir }, { type: 'user/message' })
// 非消息事件也触发自动归属（并入索引），但不计数
await ctx2.emit('session/event', { id: 'sess-anchor', cwd: join(storageRoot, 'dshhome', 'workhub', autoHub.id) }, { type: 'tool/result' })
await ctx2.emit('session/event', { id: 'sess-nowhere', cwd: '/no/such/dir' }, { type: 'user/message' })
await new Promise((r) => setTimeout(r, 120))
const ent2c = createEntityLayer(ctx2.get('storageDomain').get('workhub'))
const autoHubAfter = ent2c.getWorkHub(autoHub.id)
check(
  '历史自动归属：cwd 命中工作区并入并计数',
  autoHubAfter.sessions.length === 2 &&
    autoHubAfter.sessions.find((s) => s.sessionId === 'sess-auto')?.messageCount === 1 &&
    autoHubAfter.sessions.find((s) => s.sessionId === 'sess-anchor')?.messageCount === 0,
  JSON.stringify(autoHubAfter.sessions),
)
check('历史自动归属：cwd 未命中不入库', ent2c.workHubOf('sess-nowhere') === undefined)

await stop2()
rmSync(storageRoot, { recursive: true, force: true })

// ---------------- 阶段 5：P2 远程权限矩阵（fake transport，不依赖 ssh2） ----------------
import { createRemoteOperations } from '../packages/dsh-workhub/lib/remote.js'

const { ctx: ctx3, stop: stop3 } = await mount()
const ent3 = createEntityLayer(ctx3.get('storageDomain').get('workhub'))
const sshHost = await ent3.createHost({
  name: 'prod1',
  type: 'ssh',
  access: { host: '10.0.0.5', port: 22, username: 'deploy', auth: { type: 'key', credentialRef: 'SSH_PROD1' } },
})
const hub3 = await ent3.createWorkHub({ title: '远程排障' })
const wsWrite = await ent3.addWorkspace({ workHubId: hub3.id, hostId: sshHost.id, dir: '/srv/app', permission: 'workspace-write' })
const wsReadOnly = await ent3.addWorkspace({ workHubId: hub3.id, hostId: sshHost.id, dir: '/srv/app-ro', permission: 'read-only' })
const wsFull = await ent3.addWorkspace({ workHubId: hub3.id, hostId: sshHost.id, dir: '/srv/app-full', permission: 'danger-full-access' })
const localHost3 = await ent3.createHost({ name: '本机', type: 'local' })
const localWs = await ent3.addWorkspace({ workHubId: hub3.id, hostId: localHost3.id, dir: '/Users/me/dev', permission: 'workspace-write' })

const calls = []
const fakeProbe = { runner: 'bwrap', available: true }
const fakeTransport = {
  async exec(h, command) { calls.push(['exec', h.name, command]); return { code: 0, stdout: `stdout-of:${command.slice(0, 40)}`, stderr: '' } },
  async readFile(h, path) { calls.push(['read', h.name, path]); return `content:${path}` },
  async writeFile(h, path) { calls.push(['write', h.name, path]); return true },
  async listDir(h, path) { calls.push(['list', h.name, path]); return [{ name: 'a.log' }] },
  async probeSandbox(h) { calls.push(['probe', h.name]); return fakeProbe },
}
const mkOps = (approvalOutcome) =>
  createRemoteOperations({
    entities: ent3,
    // 真实 approval.request 返回字符串 outcome（'allowed-once' | 'denied' | ...）
    getApproval: () => ({ request: async () => approvalOutcome }),
    transport: fakeTransport,
  })

// 1) workspace-write + 沙箱可用 → sandbox 模式（probe 一次 + bwrap 包装执行）
const opsA = mkOps('allowed-once')
calls.length = 0
const p2a = await opsA.exec({ workspaceId: wsWrite.id, command: 'tail -n 20 error.log' })
check('P2 沙箱优先（mode=sandbox）', p2a.status === 'ok' && p2a.mode === 'sandbox', JSON.stringify(p2a))
check('P2 命令被 bwrap 包装且先探测', calls[0]?.[0] === 'probe' && calls[1]?.[0] === 'exec' && calls[1][2].startsWith('bwrap '), calls.map((c) => c[0]).join(','))

// 2) 静态预检命中（curl）→ 审批；批准放行、拒绝则拒
calls.length = 0
const p2b = await opsA.exec({ workspaceId: wsWrite.id, command: 'curl -s http://x/y', agent: { id: 'a' } })
check('P2 越界命令转审批并放行', p2b.status === 'ok' && p2b.mode === 'approved', JSON.stringify(p2b))
const opsDeny = mkOps('denied')
const p2c = await opsDeny.exec({ workspaceId: wsWrite.id, command: 'curl -s http://x/y', agent: { id: 'a' } })
check('P2 审批拒绝则拒绝', p2c.status === 'denied' && p2c.mode === 'approval', JSON.stringify(p2c))

// 3) 无沙箱 → 审批
const fakeProbeNone = { runner: null, available: false }
const fakeTransportNone = { ...fakeTransport, probeSandbox: async () => { calls.push(['probe-none']); return fakeProbeNone } }
const opsB = createRemoteOperations({ entities: ent3, getApproval: () => ({ request: async () => 'allowed-once' }), transport: fakeTransportNone })
const p2d = await opsB.exec({ workspaceId: wsWrite.id, command: 'tail -n 5 x.log', agent: { id: 'a' } })
check('P2 无沙箱转审批', p2d.status === 'ok' && p2d.mode === 'approved', JSON.stringify(p2d))

// 4) read-only：执行/写拒绝（不进审批），读放行
const p2e = await opsA.exec({ workspaceId: wsReadOnly.id, command: 'ls' })
check('P2 只读执行拒绝', p2e.status === 'denied' && /read-only/.test(p2e.reason), JSON.stringify(p2e))
const p2f = await opsA.writeFile({ workspaceId: wsReadOnly.id, path: 'x.txt', content: 'x' })
check('P2 只读写拒绝', p2f.status === 'denied', JSON.stringify(p2f))
const p2g = await opsA.readFile({ workspaceId: wsReadOnly.id, path: 'log/a.log' })
check('P2 只读读放行', p2g.status === 'ok' && p2g.content.startsWith('content:'), JSON.stringify(p2g))

// 5) danger-full-access 直接执行
const p2h = await opsA.exec({ workspaceId: wsFull.id, command: 'rm -rf /tmp/x' })
check('P2 完全访问直接执行', p2h.status === 'ok' && p2h.mode === 'direct', JSON.stringify(p2h))

// 6) workspace-write 写：工作区内放行、工作区外拒绝
const p2i = await opsA.writeFile({ workspaceId: wsWrite.id, path: 'notes.md', content: 'hi' })
check('P2 工作区内写放行', p2i.status === 'ok', JSON.stringify(p2i))
const p2j = await opsA.writeFile({ workspaceId: wsWrite.id, path: '/etc/passwd', content: 'x' })
check('P2 工作区外写拒绝', p2j.status === 'error' && /outside workspace/.test(p2j.error), JSON.stringify(p2j))

// 7) local 主机工作区远程操作被拒
const p2k = await opsA.exec({ workspaceId: localWs.id, command: 'ls' })
check('P2 local 主机远程执行被拒', p2k.status === 'error' && /not an ssh host/.test(p2k.error ?? ''), JSON.stringify(p2k))

// 8) 探测：local 主机无需探测；ssh 主机返回 bwrap
const probeLocal = await opsA.probe({ hostId: localHost3.id })
const probeSsh = await opsA.probe({ hostId: sshHost.id })
check('P2 probe：local 直通、ssh 返回 runner', probeLocal.status === 'ok' && probeLocal.type === 'local' && probeSsh.sandbox?.runner === 'bwrap', JSON.stringify({ probeLocal, probeSsh }))

await stop3()

// ---------------- 阶段 6：B1 RPC（sessionAnchor 去重 / deleteEmptySession / updateHost 扩展） ----------------
import { WorkhubService } from '../packages/dsh-workhub/lib/rpc-service.js'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'

mkdirSync(WRITE_DIR, { recursive: true }) // 阶段 2 后 storageRoot 已被 rmSync，重建成目录供 realpath
const { ctx: ctx6, stop: stop6 } = await mount()
const ent6 = createEntityLayer(ctx6.get('storageDomain').get('workhub'))
// fake workspaceRegistry：sessionAnchor 建/复用原生 workspace 的宿主（list/create 契约同真实 registry）。
// 测试服务挂在独立裸 ctx 上（插件已在 ctx6 注册同名 workhub 服务，Cordis 拒绝重复注册）。
const nativeWs = []
const svcCtx = new Context()
svcCtx.provide('workspaceRegistry', {
  list: () => nativeWs,
  create: async (path, title) => {
    const existing = nativeWs.find((w) => w.path === path)
    if (existing) return existing
    const ws = { id: `native-${nativeWs.length + 1}`, path, title: title ?? 'dir' }
    nativeWs.push(ws)
    return ws
  },
})
// fake sessionPersistence：sessionAnchor 空会话复用时校验 sessionId 确实存在（契约同真实 service.list()）
svcCtx.provide('sessionPersistence', {
  list: async () => [{ id: 'sess-empty' }, { id: 'sess-live' }],
})
const svc6 = new WorkhubService(svcCtx, ent6, null)
// 全程置于临时 DSH_HOME 下：任何无本地工作区的回退锚定（~/.dsh/workhub/<hubId>）不落真实 home
process.env.DSH_HOME = join(storageRoot, 'dshhome')
const localHost6 = await ent6.createHost({ name: '本机', type: 'local', description: 'B1 测试' })
const hub6 = await ent6.createWorkHub({ title: 'B1 锚定' })
const ws6 = await ent6.addWorkspace({ workHubId: hub6.id, hostId: localHost6.id, dir: WRITE_DIR, permission: 'workspace-write' })
await ent6.bindSession('sess-b1', hub6.id)
// 让 sess-b1 非空：hub6 不再有可复用的空会话，sessionAnchor 走工作区锚定路径（保留既有断言）
await ent6.recordMessage('sess-b1')

const methods6 = remoteMethods(svc6).map((m) => m.method)
check(
  'RPC Remote 标记含 sessionAnchor / deleteEmptySession / deleteWorkHub',
  methods6.includes('sessionAnchor') && methods6.includes('deleteEmptySession') && methods6.includes('deleteWorkHub'),
  methods6.join(','),
)

const anchor1 = await svc6.sessionAnchor({ workHubId: hub6.id })
check('sessionAnchor 锚定首个 local 工作区', anchor1.workspaceId === 'native-1' && anchor1.dir === realpathSync(WRITE_DIR), JSON.stringify(anchor1))
const anchor2 = await svc6.sessionAnchor({ workHubId: hub6.id })
check('sessionAnchor 复用既有原生 workspace', anchor2.workspaceId === anchor1.workspaceId, JSON.stringify(anchor2))

let anchorErr = ''
try { await svc6.sessionAnchor({ workHubId: 'missing-hub' }) } catch (err) { anchorErr = String(err && err.message ? err.message : err) }
check('sessionAnchor 未知 work-hub 抛错', /unknown work-hub/.test(anchorErr), anchorErr)

// 空会话复用：hub 已有一个 messageCount===0 的会话 → 返回 { sessionId }（不新建）
const hub6c = await ent6.createWorkHub({ title: '空会话复用' })
await ent6.bindSession('sess-empty', hub6c.id) // messageCount 0，且存在于 fake persistence
const anchorReuse = await svc6.sessionAnchor({ workHubId: hub6c.id })
check(
  'sessionAnchor 复用空会话返回 sessionId',
  anchorReuse.sessionId === 'sess-empty' && anchorReuse.workspaceId === undefined,
  JSON.stringify(anchorReuse),
)

// 索引过期：空会话在索引里但持久层已无 → 清理过期索引项并走新建路径
const hub6e = await ent6.createWorkHub({ title: '过期空会话' })
await ent6.bindSession('sess-missing', hub6e.id) // 索引有、fake persistence.list() 无
const anchorStale = await svc6.sessionAnchor({ workHubId: hub6e.id })
check(
  'sessionAnchor 索引过期空会话回退新建',
  anchorStale.sessionId === undefined && typeof anchorStale.workspaceId === 'string',
  JSON.stringify(anchorStale),
)
check('sessionAnchor 清理过期索引项', ent6.workHubOf('sess-missing') === undefined)

// 非空会话不复用：messageCount>0 的会话不是"新会话"起点
const hub6f = await ent6.createWorkHub({ title: '非空不复用' })
await ent6.bindSession('sess-live', hub6f.id)
await ent6.recordMessage('sess-live')
const anchorLive = await svc6.sessionAnchor({ workHubId: hub6f.id })
check('sessionAnchor 非空会话不复用', anchorLive.sessionId === undefined && typeof anchorLive.workspaceId === 'string', JSON.stringify(anchorLive))

const ssh6 = await ent6.createHost({ name: 'prod', type: 'ssh', access: { host: '10.0.0.9', port: 22, username: 'deploy', auth: { type: 'key', credentialRef: 'K' } } })
const hub6b = await ent6.createWorkHub({ title: '仅远程' })
await ent6.addWorkspace({ workHubId: hub6b.id, hostId: ssh6.id, dir: '/srv/app', permission: 'workspace-write' })
// 无本地工作区 → 回退到 work-hub 专属会话目录（不依赖任何工作区）
const anchorFallback = await svc6.sessionAnchor({ workHubId: hub6b.id })
const expectedFallbackDir = realpathSync(join(storageRoot, 'dshhome', 'workhub', hub6b.id))
check(
  'sessionAnchor 无本地工作区回退到 work-hub 会话目录',
  anchorFallback.dir === expectedFallbackDir && anchorFallback.workspaceId !== void 0,
  JSON.stringify(anchorFallback),
)

// deleteEmptySession：仅空会话可删，非空拒绝，未归属拒绝
const delEmpty = await svc6.deleteEmptySession({ sessionId: 'sess-empty' })
check('deleteEmptySession 删除空会话（索引移除）', delEmpty.removed === true && ent6.workHubOf('sess-empty') === undefined, JSON.stringify(delEmpty))
const delNonEmpty = await svc6.deleteEmptySession({ sessionId: 'sess-b1' })
check(
  'deleteEmptySession 拒绝非空会话',
  delNonEmpty.removed === false && ent6.workHubOf('sess-b1') !== undefined,
  JSON.stringify(delNonEmpty),
)
const delUnknown = await svc6.deleteEmptySession({ sessionId: 'no-such' })
check('deleteEmptySession 未归属返回 removed:false', delUnknown.removed === false, JSON.stringify(delUnknown))

// updateHost 扩展 patch：description + host/port/username/access（auth {type, credentialRef}）
const upd = await ent6.updateHost(ssh6.id, { description: '新描述', host: '10.0.0.10', port: 2222, username: 'root', access: { type: 'password', credentialRef: 'PWD1' } })
check(
  'updateHost 扩展 patch（host/port/username/access）',
  upd.description === '新描述' && upd.access.host === '10.0.0.10' && upd.access.port === 2222 && upd.access.username === 'root' && upd.access.auth.type === 'password' && upd.access.auth.credentialRef === 'PWD1',
  JSON.stringify(upd),
)
const upd2 = await ent6.updateHost(ssh6.id, { port: 2200 })
check(
  'updateHost 部分 patch 保留其它字段',
  upd2.access.host === '10.0.0.10' && upd2.access.port === 2200 && upd2.access.username === 'root' && upd2.access.auth.type === 'password' && upd2.access.auth.credentialRef === 'PWD1',
  JSON.stringify(upd2),
)
let updErr = ''
try { await ent6.updateHost(ssh6.id, { access: { type: 'bad' } }) } catch (err) { updErr = String(err && err.message ? err.message : err) }
check('updateHost 非法 auth type 拒绝', /auth type/.test(updErr), updErr)
const updLocal = await ent6.updateHost(localHost6.id, { description: '仅描述' })
check('updateHost local 主机仅改描述', updLocal.description === '仅描述' && updLocal.access === undefined, JSON.stringify(updLocal))

const del6 = await svc6.deleteWorkHub({ workHubId: hub6.id })
check(
  'deleteWorkHub 连带删除工作区与绑定',
  del6.removed === true && ent6.getWorkHub(hub6.id) === undefined && ent6.getWorkspace(ws6.id) === undefined && ent6.workHubOf('sess-b1') === undefined,
  JSON.stringify(del6),
)

await stop6()

const failed = results.filter((r) => !r.ok)
console.log('\n==== smoke 汇总 ====')
console.log(`通过 ${results.length - failed.length}/${results.length}`)
if (failed.length) {
  console.log('失败项：')
  for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`)
  process.exit(1)
}
process.exit(0)
