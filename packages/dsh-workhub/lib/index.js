/**
 * work-hub 原生插件入口（Host）。
 *
 * 挂载：host 组成层（根 ctx）。加载顺序：base → web-app → 用户 patch，
 * 因此 storageDomain / systemPrompt / tools 均已就绪（tools / systemPrompt /
 * credentials / approval 按可选服务 ctx.get 处理，缺省时对应能力静默降级）。
 *
 * 组成文件一行：
 *   - id: workhub
 *     name: './plugins/dsh-workhub/lib/index.js'
 */
import { spec } from './domain.js'
import { createEntityLayer } from './entities.js'
import { registerTools } from './tools.js'
import { installEnforcement } from './enforce.js'
import { installContextInjection } from './context.js'
import { installHistoryMirror } from './history.js'
import { createSshTransport } from './ssh.js'
import { createRemoteOperations } from './remote.js'
import { createWorkhubService } from './rpc-service.js'
import { runBootstrap } from './bootstrap.js'
import { foldMode, assertMode, PERMISSION_MODES } from './modes.js'
import { installSandboxPolicyBridge, installApprovalRejectBridge } from './sandbox.js'

export const name = 'workhub'

/** 硬依赖：域设施（域数据必须就绪才能挂载）。 */
export const inject = ['storageDomain']

export async function apply(ctx) {
  const domain = await ctx.storageDomain.open(spec)
  const entities = createEntityLayer(domain)
  const context = installContextInjection(ctx, entities)

  // 引导：默认本机 + 既有 workspace 自动迁移（幂等）。registry 未就绪时
  // 先跳过，由下面的惰性重试兜底（首次工具调用/会话事件时补跑）。
  let bootstrapDone = false
  const ensureBootstrap = async () => {
    if (bootstrapDone) return
    try {
      const result = await runBootstrap(ctx, entities)
      // registry 未就绪时 runBootstrap 正常返回（软依赖语义）——只有真正可用才算完成
      if (!result.registryAvailable) return
      bootstrapDone = true
      // 装载可见性：默认本机 / 迁移统计（支持排查"旧会话没进来"类问题）
      const errors = result.migrated.filter((m) => m.error).map((m) => `${m.title}: ${m.error}`)
      console.log(
        `[workhub] bootstrap: host=${result.localHostSeeded ? 'seeded' : 'existing'} ` +
          `registry=${result.registryAvailable} persist=${result.persistenceAvailable} ` +
          `workspaces=${result.workspaceCount} migrated=${result.migrated.length} ` +
          `createdHubs=${result.createdHubs} addedWorkspaces=${result.addedWorkspaces} ` +
          `mergedSessions=${result.mergedSessions}` +
          (errors.length ? ` errors=${errors.join(' | ')}` : ''),
      )
    } catch (err) {
      console.warn(`[workhub] bootstrap failed: ${err?.message ?? err}`)
      // 失败不阻断装载；下次工具调用/会话事件再试
    }
  }
  await ensureBootstrap()
  // registry 可能在 apply 后片刻才完成 init：短轮询补跑引导（覆盖加载期初始化竞态）。
  // 幂等且廉价；首次成功后即停（bootstrapDone 置位）。disposer 卸载时清除。
  const bootTimers = []
  if (!bootstrapDone) {
    for (const delay of [500, 1000, 2000, 4000]) {
      bootTimers.push(setTimeout(() => ensureBootstrap(), delay))
    }
  }

  // 会话权限模式读取（enforce / remote / rpc 共用）：sessionId → mode
  // 域存储优先（新写入走 entities.setMode，重启后仍可恢复）；旧数据兼容：
  // 回退 fold 会话事件中的历史 `workhub/permission-mode`（ignorable 旧日志）。
  const modeOf = (sessionId) => {
    if (!sessionId || typeof sessionId !== 'string') return undefined
    const stored = entities.getMode(sessionId)
    if (stored) return stored
    const session = ctx.get('sessions')?.get?.(sessionId)
    return foldMode(session?.events)
  }

  // P2：ssh 传输 + 远程操作层（凭据服务按连接时惰性获取，规避异步激活竞态）
  const transport = createSshTransport({ getCredentials: () => ctx.get('credentials') })
  const remoteOps = createRemoteOperations({
    entities,
    getApproval: () => ctx.get('approval'),
    transport,
    modeOf,
  })

  // 原生 OS 沙箱/审批接线：bash/pwsh 按会话所在 work-hub 工作区解析沙箱策略
  // （read-only → OS 拒写；workspace-write → 根=工作区、越界审批；
  // danger-full-access → 直接执行）；escalation 命中只读工作区时，
  // 目标主机全只读 → 直接拒绝，主机存在可写工作区 → 交还审批链。
  installSandboxPolicyBridge(ctx, entities, modeOf)
  installApprovalRejectBridge(ctx, entities, modeOf)

  // 输入框下方权限选择器的宿主命令：/workhub-permission <mode>
  // （client 端 popupSelect 装饰同名单选；原生 /permission 的 UI 行由
  // cordis.patch.yml 禁用 ui-permission 后不再渲染）
  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.commands.register({
      name: 'workhub-permission',
      description: 'Switch the work-hub permission mode (custom | read-only | workhub-write | full-access)',
      input: { hint: '<mode>' },
      handler: async ({ agent, rawInput }) => {
        const sid = agent?.session?.id
        const mode = rawInput.trim()
        if (mode === '') {
          return {
            kind: 'success',
            text: `current work-hub permission mode: ${modeOf(sid) ?? 'custom'} (available: ${PERMISSION_MODES.join(', ')})`,
          }
        }
        try {
          assertMode(mode)
        } catch (err) {
          return { kind: 'error', text: String(err?.message ?? err) }
        }
        // 模式写入 work-hub 域存储（entities.setMode）——不再 append 自定义会话
        // 事件：那会让会话日志在重启后无法加载（见 lib/modes.js 说明）。
        const applied = await entities.setMode(sid, mode)
        if (!applied) return { kind: 'error', text: 'work-hub: session is not bound to any work-hub' }
        return { kind: 'success', text: `work-hub permission mode: ${mode}` }
      },
    })
  })

  // P3：client 可调 RPC 层（WorkhubService 挂到根 ctx，dsh-api-gateway 自动发现；
  // 立即注册——不是 disposer；fiber 卸载时 Cordis 自动注销）
  createWorkhubService(ctx, entities, transport, modeOf)

  const disposers = [
    registerTools(ctx, entities, context, remoteOps),
    installEnforcement(ctx, entities),
    installHistoryMirror(ctx, entities),
    // 自愈：任何工具调用来自已绑定会话时，确保其上下文注入已注册（重启后无需重新 bind）
    ctx.on('tools/pre-execute', (exec, next) => {
      const sid = exec?.agent?.session?.id
      if (sid) context.ensureForSession(sid)
      ensureBootstrap()
      return next()
    }),
    // 引导兜底：registry 未就绪时，首个会话事件触发迁移补跑
    ctx.on('session/event', () => {
      ensureBootstrap()
    }),
    () => context.disposeAll(),
    () => {
      for (const t of bootTimers) clearTimeout(t)
    },
  ]

  ctx.effect(
    () => async () => {
      for (const d of disposers) {
        try {
          d?.()
        } catch {
          /* ignore */
        }
      }
      await domain.close()
    },
    'workhub teardown',
  )
}
