/**
 * work-hub 对话历史镜像 + 会话自动归属。
 *
 * 监听 `session/event`（Scoped<Session>，根 ctx 注册可见全部会话）：
 * 1. 自动归属：任一事件下，若该会话尚不在任何 work-hub 的 sessions 索引，
 *    则按 session.cwd 推导归属（匹配工作区目录 dir，或锚定会话目录
 *    $DSH_HOME/workhub/<hubId>），命中即把该会话并入 hub 的 sessions 索引
 *    （attachSession，update 原子合并、幂等）。
 * 2. 消息计数：仅对 user/assistant message 事件，按新归属把消息计进该
 *    work-hub 的 sessions 索引（messageCount / lastActiveAt）；无归属不计数。
 *
 * 恢复对话本身走 DSH 原生会话恢复（sessionId 即钥匙）。
 */
const MESSAGE_TYPES = new Set(['user/message', 'assistant/message'])

export function installHistoryMirror(ctx, entities) {
  return ctx.on('session/event', async (session, event) => {
    const sid = session?.id
    if (!sid) return
    const type = event?.type
    const isMessage = typeof type === 'string' && MESSAGE_TYPES.has(type)
    // 自动归属：会话尚无归属且 cwd 命中某 work-hub → 并入其会话索引
    // （attachSession 用 update 原子合并，多个会话并发归属不会互相覆盖）
    if (!entities.workHubOf(sid)) {
      const hub = entities.hubForCwd(session?.cwd)
      if (hub) {
        try {
          await entities.attachSession(hub.id, sid)
        } catch {
          /* ignore */
        }
      }
    }
    if (!isMessage) return
    try {
      await entities.recordMessage(sid)
    } catch {
      /* ignore */
    }
  })
}
