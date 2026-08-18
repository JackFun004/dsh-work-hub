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

export const name = 'workhub'

/** 硬依赖：域设施（域数据必须就绪才能挂载）。 */
export const inject = ['storageDomain']

export async function apply(ctx) {
  const domain = await ctx.storageDomain.open(spec)
  const entities = createEntityLayer(domain)
  const context = installContextInjection(ctx, entities)

  // P2：ssh 传输 + 远程操作层（凭据服务按连接时惰性获取，规避异步激活竞态）
  const transport = createSshTransport({ getCredentials: () => ctx.get('credentials') })
  const remoteOps = createRemoteOperations({
    entities,
    getApproval: () => ctx.get('approval'),
    transport,
  })

  // P3：client 可调 RPC 层（WorkhubService 挂到根 ctx，dsh-api-gateway 自动发现；
  // 立即注册——不是 disposer；fiber 卸载时 Cordis 自动注销）
  createWorkhubService(ctx, entities, transport)

  const disposers = [
    registerTools(ctx, entities, context, remoteOps),
    installEnforcement(ctx, entities),
    installHistoryMirror(ctx, entities),
    // 自愈：任何工具调用来自已绑定会话时，确保其上下文注入已注册（重启后无需重新 bind）
    ctx.on('tools/pre-execute', (exec, next) => {
      const sid = exec?.agent?.session?.id
      if (sid) context.ensureForSession(sid)
      return next()
    }),
    () => context.disposeAll(),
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
