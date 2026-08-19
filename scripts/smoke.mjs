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
import { mkdtempSync, mkdirSync, rmSync, realpathSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import YAML from 'js-yaml'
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

/** 挂载一条完整链，返回 { ctx, stop }。providers 可选：{ registry, persistence, sessions, sandboxPolicy }
 * 注入对应服务（引导/权限模式/沙箱接线阶段用）；root 可选：覆盖存储根（用全新域）。 */
async function mount(providers, root) {
  const ctx = new Context()
  const disposers = []
  const toolNames = []
  ctx.provide('tools', { register: (def) => { toolNames.push(def.name); return () => {} } })
  if (providers?.registry) ctx.provide('workspaceRegistry', providers.registry)
  if (providers?.persistence) ctx.provide('sessionPersistence', providers.persistence)
  if (providers?.sessions) ctx.provide('sessions', providers.sessions)
  if (providers?.sandboxPolicy) ctx.provide('sandboxPolicy', providers.sandboxPolicy)
  disposers.push(ctx.plugin(Storage))
  disposers.push(ctx.plugin({ apply: applyJson, name: jsonName, Config: JsonConfig, inject: jsonInject }, { root: join(root ?? storageRoot, 'storages') }))
  disposers.push(ctx.plugin({ apply: applyDomain, name: domainName, Config: DomainConfig, inject: domainInject }, { backend: 'json' }))
  disposers.push(ctx.plugin({ apply: applyObsPolicy, name: obsPolicyName }))
  disposers.push(ctx.plugin({ apply: applyWorkHub, name: workHubName, inject: workHubInject }))
  // 等异步 fiber apply 全部落定（本地 I/O；含引导迁移的 registry/persistence 读取，300ms 足够）
  await new Promise((r) => setTimeout(r, 300))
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

// ---------------- 阶段 3：写拦截语义（主机级模型） ----------------
// 用户模型：目标主机存在可写工作区 → 越界写放行（交还沙箱/审批链，不在此层硬拒）；
// 目标主机所有工作区都是只读 → 直接拒绝（fail closed）。
// ctx2 已挂 obsPolicy（先注册）与我们的插件（prepend）。模拟 fs 工具派发写法。
// RO_DIR 位于可写主机（本机，与 WRITE_DIR 同机）→ 断言放行；另建"全只读主机"承担硬拒断言。
const roOnlyHost3 = await ent2.createHost({ name: '只读机', type: 'local', description: '全只读主机' })
const RO_ONLY3 = join(storageRoot, 'ro-only')
mkdirSync(RO_ONLY3, { recursive: true })
await ent2.addWorkspace({ workHubId: hub.id, hostId: roOnlyHost3.id, dir: RO_ONLY3, permission: 'read-only' })

const fsTargetRO = { displayPath: join(RO_ONLY3, 'blocked', 'x.txt') }
const fsTargetCross = { displayPath: join(RO_DIR, 'blocked', 'x.txt') } // 可写主机的只读工作区 → 越界写
const fsTargetOK = { displayPath: join(WRITE_DIR, 'ok.txt') }

let roDenied = false
let roError = ''
try {
  await ctx2.waterfall('fs/write-intent', fsTargetRO, { actor: 'smoke' }, () => undefined)
} catch (err) {
  roDenied = true
  roError = String(err && err.message ? err.message : err)
}
check('全只读主机写被 fs/write-intent 拒绝', roDenied && roError.includes('read-only'), roError)

// 越界写：可写主机的只读工作区在此层放行（交还沙箱/审批）
let crossThrew = ''
try {
  await ctx2.waterfall('fs/write-intent', fsTargetCross, { actor: 'smoke' }, () => undefined)
} catch (err) {
  crossThrew = String(err && err.message ? err.message : err)
}
check('可写主机的只读工作区越界写放行（交还沙箱/审批）', crossThrew === '', crossThrew)

try {
  const okIntent = await ctx2.waterfall('fs/write-intent', fsTargetOK, { actor: 'smoke' }, () => undefined)
  // 放行语义：不抛错；返回值可为 undefined（无条件写）或观察策略给出的写意图对象
  check('可写工作区写放行（不抛错）', true, `intent=${JSON.stringify(okIntent)}`)
} catch (err) {
  check('可写工作区写放行（不抛错）', false, String(err))
}

const preDeny = await ctx2.waterfall(
  'tools/pre-execute',
  { name: 'write', arguments: { file_path: join(RO_ONLY3, 'a', 'b.txt') } },
  () => ({ kind: 'allow' }),
)
check('pre-execute 对全只读主机路径返回 deny', preDeny?.kind === 'deny' && /read-only/.test(preDeny?.reason ?? ''), JSON.stringify(preDeny))

const preCross = await ctx2.waterfall(
  'tools/pre-execute',
  { name: 'write', arguments: { file_path: join(RO_DIR, 'a', 'b.txt') } },
  () => ({ kind: 'allow' }),
)
check('pre-execute 可写主机的只读路径放行（越界交还）', preCross?.kind === 'allow', JSON.stringify(preCross))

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
// 镜像处理器是异步写：给足沉降时间，避免与后续 createWorkHub 的存储写竞争（Windows rename 锁）
await new Promise((r) => setTimeout(r, 300))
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

// 4) read-only（可写主机）：越界执行/写转审批（不硬拒）；读放行
const p2e = await opsA.exec({ workspaceId: wsReadOnly.id, command: 'ls', agent: { id: 'a' } })
check('P2 只读工作区执行转审批并放行（可写主机）', p2e.status === 'ok' && p2e.mode === 'approved', JSON.stringify(p2e))
const p2f = await opsA.writeFile({ workspaceId: wsReadOnly.id, path: 'x.txt', content: 'x', agent: { id: 'a' } })
check('P2 只读工作区写转审批并放行（可写主机）', p2f.status === 'ok' && p2f.mode === 'approved', JSON.stringify(p2f))
const opsDenyRo = mkOps('denied')
const p2eDeny = await opsDenyRo.exec({ workspaceId: wsReadOnly.id, command: 'ls', agent: { id: 'a' } })
check('P2 只读工作区越界审批拒绝则拒绝', p2eDeny.status === 'denied' && p2eDeny.mode === 'approval', JSON.stringify(p2eDeny))
const p2g = await opsA.readFile({ workspaceId: wsReadOnly.id, path: 'log/a.log' })
check('P2 只读读放行', p2g.status === 'ok' && p2g.content.startsWith('content:'), JSON.stringify(p2g))

// 4b) 全只读主机：执行/写直接拒绝（fail closed，不进审批）
const sshRoOnly = await ent3.createHost({
  name: '只读机',
  type: 'ssh',
  access: { host: '10.0.0.6', port: 22, username: 'deploy', auth: { type: 'key', credentialRef: 'SSH_RO' } },
})
const wsRoOnly = await ent3.addWorkspace({ workHubId: hub3.id, hostId: sshRoOnly.id, dir: '/srv/ro-only', permission: 'read-only' })
const p2roExec = await opsA.exec({ workspaceId: wsRoOnly.id, command: 'ls', agent: { id: 'a' } })
check('P2 全只读主机执行直接拒绝', p2roExec.status === 'denied' && /read-only/.test(p2roExec.reason), JSON.stringify(p2roExec))
const p2roWrite = await opsA.writeFile({ workspaceId: wsRoOnly.id, path: 'x.txt', content: 'x', agent: { id: 'a' } })
check('P2 全只读主机写直接拒绝', p2roWrite.status === 'denied', JSON.stringify(p2roWrite))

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

// ---------------- 阶段 7：启动引导（默认本机 + 既有 workspace 自动迁移，幂等） ----------------
import { runBootstrap } from '../packages/dsh-workhub/lib/bootstrap.js'

const MIG_DIR = join(storageRoot, 'mig')
mkdirSync(MIG_DIR, { recursive: true })
const fakeWorkspaces = [
  { id: 'native-m1', path: MIG_DIR, title: 'dsh-work-hub', sessionIds: ['sess-old-1', 'sess-old-2'] },
  { id: 'native-m2', path: WRITE_DIR, title: '另一个工作区', sessionIds: ['sess-old-3'] },
]
// 独立存储根：引导阶段在全新域上断言（不与前面阶段共享持久化）
const bootRoot = mkdtempSync(join(tmpdir(), 'workhub-boot-'))
const { ctx: ctx7, stop: stop7 } = await mount(
  {
    registry: { list: () => fakeWorkspaces },
    // fake sessionPersistence：cwd 兜底并入（registry sessionIds 缺失时仍能迁移会话）
    persistence: {
      list: async () => [
        { id: 'sess-cwd-1', cwd: MIG_DIR },
        { id: 'sess-elsewhere', cwd: '/elsewhere' },
      ],
    },
  },
  bootRoot,
)
const ent7 = createEntityLayer(ctx7.get('storageDomain').get('workhub'))
const hosts7 = ent7.listHosts()
check(
  '引导：默认本机已自动创建',
  hosts7.length === 1 && hosts7[0].type === 'local' && hosts7[0].name === '本机',
  JSON.stringify(hosts7),
)
const hubs7 = ent7.listWorkHubs()
check(
  '引导：为每个 workspace 建同名 work-hub',
  hubs7.length === 2 && hubs7.some((h) => h.title === 'dsh-work-hub') && hubs7.some((h) => h.title === '另一个工作区'),
  hubs7.map((h) => h.title).join(','),
)
const hubM = ent7.workHubByTitle('dsh-work-hub')
const wsM = ent7.listWorkspaces(hubM.id)
check(
  '引导：workspace 目录已登记为本机工作区',
  wsM.length === 1 && wsM[0].dir === MIG_DIR && wsM[0].permission === 'workspace-write',
  JSON.stringify(wsM),
)
check(
  '引导：旧会话已并入 work-hub 索引（registry sessionIds + cwd 兜底）',
  hubM.sessions.length === 3 &&
    hubM.sessions.every((s) => ['sess-old-1', 'sess-old-2', 'sess-cwd-1'].includes(s.sessionId)),
  JSON.stringify(hubM.sessions),
)
const count7 = () => ({
  hubs: ent7.listWorkHubs().length,
  ws: ent7.listAllWorkspaces().length,
  sessions: ent7.listWorkHubs().reduce((n, h) => n + h.sessions.length, 0),
})
const again = await runBootstrap(ctx7, ent7)
check(
  '引导：重复执行幂等（不新增 hub/工作区/会话）',
  again.localHostSeeded === false && JSON.stringify(count7()) === JSON.stringify({ hubs: 2, ws: 2, sessions: 4 }),
  JSON.stringify(again),
)
// 目录已登记时，即使改标题也不会重复建 hub（目录是更强证据）
await new Promise((r) => setTimeout(r, 80)) // Windows 原子写/读句柄竞争沉降
await ent7.renameWorkHub(hubM.id, '改名后')
await runBootstrap(ctx7, ent7)
const reHub = ent7.workHubWithWorkspaceDir(MIG_DIR)
check(
  '引导：目录已登记时重命名不重复建 hub',
  reHub !== undefined && reHub.title === '改名后' && ent7.listWorkHubs().length === 2,
  JSON.stringify(reHub),
)
await stop7()

// ---------------- 阶段 8：会话权限模式（modes / enforce / RPC） ----------------
import { foldMode, effectivePermission, PERMISSION_MODES, assertMode } from '../packages/dsh-workhub/lib/modes.js'

check('模式：foldMode 取最近事件', foldMode([{ type: 'x' }, { type: 'workhub/permission-mode', data: { mode: 'read-only' } }, { type: 'workhub/permission-mode', data: { mode: 'full-access' } }]) === 'full-access')
check('模式：无事件 → undefined（custom 语义）', foldMode([]) === undefined)
check('模式：枚举与校验', PERMISSION_MODES.length === 4 && assertMode('read-only') === 'read-only')
let badMode = ''
try { assertMode('super') } catch (err) { badMode = String(err && err.message ? err.message : err) }
check('模式：非法值拒绝', /must be one of/.test(badMode), badMode)
check(
  '模式：生效权限映射',
  effectivePermission('read-only', 'custom') === 'read-only' &&
    effectivePermission('workspace-write', 'read-only') === 'read-only' &&
    effectivePermission('read-only', 'workhub-write') === 'workspace-write' &&
    effectivePermission('read-only', 'full-access') === 'danger-full-access',
)

// fake sessions：按 id 返回会话（events 驱动模式 fold）
const modeSessions = new Map()
modeSessions.set('sess-ro', { events: [{ type: 'workhub/permission-mode', data: { mode: 'read-only' } }] })
modeSessions.set('sess-write', { events: [{ type: 'workhub/permission-mode', data: { mode: 'workhub-write' } }] })
modeSessions.set('sess-full', { events: [{ type: 'workhub/permission-mode', data: { mode: 'full-access' } }] })
modeSessions.set('sess-custom', { events: [], append: (type, data) => { modeSessions.get('sess-custom').events.push({ type, data }) } })
const fakeSessions = { get: (id) => modeSessions.get(id) }

const modeRoot = mkdtempSync(join(tmpdir(), 'workhub-mode-'))
const { ctx: ctx8, stop: stop8 } = await mount({ sessions: fakeSessions }, modeRoot)
const ent8 = createEntityLayer(ctx8.get('storageDomain').get('workhub'))
const host8 = ent8.listHosts()[0]
const hub8 = await ent8.createWorkHub({ title: '模式测试' })
const WRITABLE_DIR = join(modeRoot, 'writable')
const RO_DIR2 = join(modeRoot, 'ro')
const RO_ONLY2 = join(modeRoot, 'ro-only')
mkdirSync(WRITABLE_DIR, { recursive: true })
mkdirSync(RO_DIR2, { recursive: true })
mkdirSync(RO_ONLY2, { recursive: true })
await ent8.addWorkspace({ workHubId: hub8.id, hostId: host8.id, dir: WRITABLE_DIR, permission: 'workspace-write' })
await ent8.addWorkspace({ workHubId: hub8.id, hostId: host8.id, dir: RO_DIR2, permission: 'read-only' })
// 第二主机全只读：主机级硬拒的落点
const host8ro = await ent8.createHost({ name: '只读机', type: 'local' })
await ent8.addWorkspace({ workHubId: hub8.id, hostId: host8ro.id, dir: RO_ONLY2, permission: 'read-only' })

const pre = (sessionId, filePath) =>
  ctx8.waterfall('tools/pre-execute', { name: 'write', arguments: { file_path: filePath }, agent: { session: { id: sessionId } } }, () => ({ kind: 'allow' }))

// 可写主机：read-only 模式覆盖 workspace-write 工作区 → 越界写交还沙箱（不硬拒）
const roPass = await pre('sess-ro', join(WRITABLE_DIR, 'x.txt'))
check('enforce：read-only 模式越界写交还（可写主机不硬拒）', roPass?.kind === 'allow', JSON.stringify(roPass))
const customAllow = await pre('sess-custom', join(WRITABLE_DIR, 'x.txt'))
check('enforce：custom 模式按存储权限放行', customAllow?.kind === 'allow', JSON.stringify(customAllow))
const writeAllow = await pre('sess-write', join(RO_ONLY2, 'x.txt'))
check('enforce：workhub-write 模式覆盖只读工作区', writeAllow?.kind === 'allow', JSON.stringify(writeAllow))
const fullAllow = await pre('sess-full', join(RO_ONLY2, 'x.txt'))
check('enforce：full-access 模式覆盖只读工作区', fullAllow?.kind === 'allow', JSON.stringify(fullAllow))
// 全只读主机：custom / read-only 模式直接拒绝
const customRoDeny = await pre('sess-custom', join(RO_ONLY2, 'x.txt'))
check('enforce：全只读主机 custom 模式拒绝只读工作区', customRoDeny?.kind === 'deny' && /read-only/.test(customRoDeny?.reason ?? ''), JSON.stringify(customRoDeny))
const roOnlyDeny = await pre('sess-ro', join(RO_ONLY2, 'x.txt'))
check('enforce：全只读主机 read-only 模式拒绝', roOnlyDeny?.kind === 'deny', JSON.stringify(roOnlyDeny))
// 可写主机的只读工作区越界写：放行（交还沙箱/审批链）
const crossAllow = await pre('sess-custom', join(RO_DIR2, 'x.txt'))
check('enforce：可写主机只读工作区越界写放行', crossAllow?.kind === 'allow', JSON.stringify(crossAllow))

// 只读工作区允许读：read/read_image 参数名同为 file_path，但非写类工具必须放行
const readAllow = await ctx8.waterfall(
  'tools/pre-execute',
  { name: 'read', arguments: { file_path: join(RO_ONLY2, 'x.txt') }, agent: { session: { id: 'sess-custom' } } },
  () => ({ kind: 'allow' }),
)
check('enforce：read 工具在全只读主机只读工作区放行', readAllow?.kind === 'allow', JSON.stringify(readAllow))
const readImgAllow = await ctx8.waterfall(
  'tools/pre-execute',
  { name: 'read_image', arguments: { file_path: join(RO_ONLY2, 'x.png') }, agent: { session: { id: 'sess-custom' } } },
  () => ({ kind: 'allow' }),
)
check('enforce：read_image 工具在全只读主机只读工作区放行', readImgAllow?.kind === 'allow', JSON.stringify(readImgAllow))
const sedDeny = await ctx8.waterfall(
  'tools/pre-execute',
  { name: 'str_replace_editor', arguments: { file_path: join(RO_ONLY2, 'x.txt') }, agent: { session: { id: 'sess-custom' } } },
  () => ({ kind: 'allow' }),
)
check('enforce：str_replace_editor 在全只读主机只读工作区拒绝', sedDeny?.kind === 'deny', JSON.stringify(sedDeny))

// fs/write-intent：actor 带 session 时模式生效；不带时回退存储权限
let fsRoThrew = ''
try {
  await ctx8.waterfall('fs/write-intent', { displayPath: join(RO_ONLY2, 'y.txt') }, { session: { id: 'sess-ro' } }, () => undefined)
} catch (err) {
  fsRoThrew = String(err && err.message ? err.message : err)
}
check('enforce：fs/write-intent 按模式拒绝（全只读主机）', /read-only/.test(fsRoThrew), fsRoThrew)
let fsCrossThrew = ''
try {
  await ctx8.waterfall('fs/write-intent', { displayPath: join(RO_DIR2, 'y.txt') }, { session: { id: 'sess-custom' } }, () => undefined)
} catch (err) {
  fsCrossThrew = String(err && err.message ? err.message : err)
}
check('enforce：fs/write-intent 可写主机只读工作区放行（越界交还）', fsCrossThrew === '', fsCrossThrew)
let fsCustomThrew = ''
try {
  await ctx8.waterfall('fs/write-intent', { displayPath: join(WRITABLE_DIR, 'y.txt') }, { session: { id: 'sess-custom' } }, () => undefined)
} catch (err) {
  fsCustomThrew = String(err && err.message ? err.message : err)
}
check('enforce：fs/write-intent custom 放行', fsCustomThrew === '', fsCustomThrew)

// RPC：permissionStatus / setPermissionMode（svcCtx 挂 fake sessions）
import { WorkhubService as WHService2 } from '../packages/dsh-workhub/lib/rpc-service.js'
await ent8.bindSession('sess-ro', hub8.id)
await ent8.bindSession('sess-custom', hub8.id)
const rpcCtx = new Context()
rpcCtx.provide('sessions', fakeSessions)
const svc8 = new WHService2(rpcCtx, ent8, null, (sid) => foldMode(fakeSessions.get(sid)?.events))
const psRo = await svc8.permissionStatus({ sessionId: 'sess-ro' })
check(
  'RPC：permissionStatus 返回模式与生效权限',
  psRo.bound === true && psRo.mode === 'read-only' && psRo.workHubTitle === '模式测试' &&
    psRo.workspaces.some((w) => w.dir === WRITABLE_DIR && w.effective === 'read-only') &&
    psRo.readOnlyUpgrades.length === 2 &&
    psRo.readOnlyUpgrades.some((w) => w.dir === RO_DIR2) && psRo.readOnlyUpgrades.some((w) => w.dir === RO_ONLY2),
  JSON.stringify(psRo),
)
const psUnbound = await svc8.permissionStatus({ sessionId: 'no-such' })
check('RPC：permissionStatus 未归属返回 bound:false', psUnbound.bound === false, JSON.stringify(psUnbound))
const setMode = await svc8.setPermissionMode({ sessionId: 'sess-custom', mode: 'full-access' })
check(
  'RPC：setPermissionMode 写入域存储并生效',
  setMode.ok === true && ent8.getMode('sess-custom') === 'full-access',
  JSON.stringify(setMode),
)
let setBad = ''
try { await svc8.setPermissionMode({ sessionId: 'sess-custom', mode: 'nope' }) } catch (err) { setBad = String(err && err.message ? err.message : err) }
check('RPC：setPermissionMode 拒绝非法模式', /must be one of/.test(setBad), setBad)

await stop8()

// ---------------- 阶段 9：原生 OS 沙箱/审批接线（lib/sandbox.js） ----------------
const bridgeRoot = mkdtempSync(join(tmpdir(), 'workhub-bridge-'))
const fakeSandboxPolicy = {
  // 模拟原生 sandboxPolicy.resolve：默认返回 read-only（fail-safe 默认）
  resolve: (request = {}) => {
    const cwd = request?.session?.header?.cwd ?? request?.session?.cwd
    return { mode: 'read-only', workspaceRoot: cwd ?? '/default' }
  },
}
const { ctx: ctx9, stop: stop9 } = await mount({ sandboxPolicy: fakeSandboxPolicy }, bridgeRoot)
const ent9 = createEntityLayer(ctx9.get('storageDomain').get('workhub'))
const host9 = ent9.listHosts()[0]
const hub9 = await ent9.createWorkHub({ title: '沙箱桥' })
const WRITE9 = join(bridgeRoot, 'write')
const RO9 = join(bridgeRoot, 'ro')
mkdirSync(WRITE9, { recursive: true })
mkdirSync(RO9, { recursive: true })
await ent9.addWorkspace({ workHubId: hub9.id, hostId: host9.id, dir: WRITE9, permission: 'workspace-write' })
await ent9.addWorkspace({ workHubId: hub9.id, hostId: host9.id, dir: RO9, permission: 'read-only' })

const resolve9 = (id, cwd) => ctx9.get('sandboxPolicy').resolve({ session: { id, header: { cwd } } })
const p1 = resolve9('sess-a', WRITE9)
check('沙箱桥：可写工作区 → workspace-write + 根=工作区', p1.mode === 'workspace-write' && p1.workspaceRoot === WRITE9, JSON.stringify(p1))
const p2 = resolve9('sess-b', RO9)
check('沙箱桥：只读工作区 → read-only', p2.mode === 'read-only' && p2.workspaceRoot === RO9, JSON.stringify(p2))
const p3 = resolve9('sess-x', '/elsewhere')
check('沙箱桥：非 hub 工作区原样透传', p3.mode === 'read-only' && p3.workspaceRoot === '/elsewhere', JSON.stringify(p3))

// 会话模式覆盖（域存储）：只读工作区在 workhub-write / full-access 模式下被覆盖
await ent9.bindSession('sess-b', hub9.id)
await ent9.setMode('sess-b', 'workhub-write')
const p4 = resolve9('sess-b', RO9)
check('沙箱桥：workhub-write 模式覆盖只读工作区', p4.mode === 'workspace-write' && p4.workspaceRoot === RO9, JSON.stringify(p4))
await ent9.setMode('sess-b', 'full-access')
const p5 = resolve9('sess-b', RO9)
check('沙箱桥：full-access 模式 → danger-full-access（直通）', p5.mode === 'danger-full-access', JSON.stringify(p5))

// approval/request：目标主机存在可写工作区 → 越界走审批（交还链）；主机全只读 → 拒绝
const hostWritable = await ctx9.waterfall(
  'approval/request',
  { agent: { session: { id: 'sess-c' } }, reason: `sandbox denied while writing ${join(RO9, 'x.txt')}` },
  () => 'allowed-once',
)
check('审批桥：可写主机的只读工作区越界 → 交还链（可审批）', hostWritable === 'allowed-once', JSON.stringify(hostWritable))
const passed = await ctx9.waterfall(
  'approval/request',
  { agent: { session: { id: 'sess-c' } }, reason: 'some unrelated approval request' },
  () => 'allowed-once',
)
check('审批桥：非只读请求交还链', passed === 'allowed-once', JSON.stringify(passed))

// 全只读主机：新增仅含只读工作区的第二主机 → 越界写直接拒绝
const host9b = await ent9.createHost({ name: '只读机', type: 'local' })
const RO9B = join(bridgeRoot, 'ro-only')
mkdirSync(RO9B, { recursive: true })
await ent9.addWorkspace({ workHubId: hub9.id, hostId: host9b.id, dir: RO9B, permission: 'read-only' })
const hostReadonlyDeny = await ctx9.waterfall(
  'approval/request',
  { agent: { session: { id: 'sess-c' } }, reason: `sandbox denied while writing ${join(RO9B, 'y.txt')}` },
  () => 'allowed-once',
)
check('审批桥：全只读主机的越界写直接拒绝（fail closed）', hostReadonlyDeny === 'rejected', JSON.stringify(hostReadonlyDeny))

// 审批确保：workspace-write 生效模式下，带 append 的会话被设为 ask（一次性）
const askEvents = []
const askSession = { id: 'sess-ask', events: askEvents, append: (type, data) => { askEvents.push({ type, data }) } }
const pa = ctx9.get('sandboxPolicy').resolve({ session: { ...askSession, header: { cwd: WRITE9 } } })
check('沙箱桥：workspace-write 生效模式确保审批为 ask', pa.mode === 'workspace-write' && askEvents.some((e) => e.type === 'approval/policy' && e.data.policy === 'ask'), JSON.stringify({ mode: pa.mode, events: askEvents }))

await stop9()

// ---------------- 阶段 10：凭据管理（credentials.js / RPC） ----------------
const credRoot = mkdtempSync(join(tmpdir(), 'workhub-cred-'))
const credFile = join(credRoot, '.credentials.yaml')
writeFileSync(credFile, 'PROD_SERVER_KEY_CREDENTIAL: "fake-pem"\n')
process.env.DSH_HOME = credRoot // listWorkhubCredentials 读取该 YAML
const credStore = new Map([['PROD_SERVER_KEY_CREDENTIAL', 'fake-pem']])
const fakeCreds = {
  describe: async (ref) => ({ available: credStore.has(ref?.name ?? ref) }),
  set: async (ref, value) => {
    const key = ref?.name ?? ref
    credStore.set(key, value)
    writeFileSync(credFile, YAML.dump(Object.fromEntries(credStore)))
  },
}
const rpcCtx10 = new Context()
rpcCtx10.provide('credentials', fakeCreds)
const svc10 = new WHService2(rpcCtx10, ent8, null, () => undefined)

const list0 = await svc10.listCredentials()
check('凭据：列出既有 key 凭据', list0.credentials.length === 1 && list0.credentials[0].name === 'PROD' && list0.credentials[0].type === 'key' && list0.credentials[0].ref === 'PROD_SERVER_KEY_CREDENTIAL', JSON.stringify(list0))

const addPsw = await svc10.addCredential({ name: 'test', type: 'password', password: 's3cret' })
const list1 = await svc10.listCredentials()
check('凭据：添加口令凭据并落 YAML', addPsw.ref === 'test_SERVER_PSW_CREDENTIAL' && list1.credentials.some((c) => c.name === 'test' && c.type === 'password' && c.ref === 'test_SERVER_PSW_CREDENTIAL'), JSON.stringify(list1))

const keyFile = join(credRoot, 'id_ed25519')
writeFileSync(keyFile, '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----\n')
const addKey = await svc10.addCredential({ name: 'prod2', type: 'key', keyFilePath: keyFile })
check('凭据：添加密钥凭据（读文件）', addKey.ref === 'prod2_SERVER_KEY_CREDENTIAL' && readFileSync(credFile, 'utf8').includes('BEGIN OPENSSH PRIVATE KEY'), JSON.stringify(addKey))

let dupErr = ''
try { await svc10.addCredential({ name: 'PROD', type: 'key', keyFilePath: keyFile }) } catch (err) { dupErr = String(err && err.message ? err.message : err) }
check('凭据：重名拒绝', /already exists/.test(dupErr), dupErr)
let nameErr = ''
try { await svc10.addCredential({ name: 'bad-name', type: 'password', password: 'x' }) } catch (err) { nameErr = String(err && err.message ? err.message : err) }
check('凭据：非法凭据名拒绝', /must match/.test(nameErr), nameErr)
let keyErr = ''
try { await svc10.addCredential({ name: 'nokey', type: 'key' }) } catch (err) { keyErr = String(err && err.message ? err.message : err) }
check('凭据：key 类型缺文件拒绝', /keyFilePath is required/.test(keyErr), keyErr)

const failed = results.filter((r) => !r.ok)
console.log('\n==== smoke 汇总 ====')
console.log(`通过 ${results.length - failed.length}/${results.length}`)
if (failed.length) {
  console.log('失败项：')
  for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`)
  process.exit(1)
}
process.exit(0)
