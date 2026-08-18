/**
 * work-hub 上下文注入。
 *
 * 采用"按会话注册"：在绑定工具（workhub_bind）及 pre-execute 观察时对每个
 * 会话的 agent 上下文调用一次 `systemPrompt.context()`，provider 每次组装时
 * 从持久域读当前绑定并渲染（绑定变更自动反映，无需重注册）。
 *
 * 注册与 dispose 都由本插件持有；插件停止时全部注销。
 */
export function installContextInjection(ctx, entities) {
  /** sessionId -> 上下文注册的 disposer */
  const registered = new Map()

  function renderWorkHubContext(hub) {
    if (!hub) return ''
    const wsList = entities.listWorkspaces(hub.id)
    // 涉及主机从工作区推导（addWorkspace 已回填 hostIds，双保险）
    const involvedHosts = [...new Set(wsList.map((ws) => ws.hostId))]
      .map((hid) => {
        const h = entities.getHost(hid)
        return h ? `${h.name}(${h.type})` : hid
      })
    const lines = [
      `当前 work-hub：${hub.title} (id: ${hub.id})`,
      `涉及主机：${involvedHosts.length ? involvedHosts.join(', ') : '（无）'}`,
      `工作区：`,
    ]
    if (wsList.length === 0) {
      lines.push('  （无）')
    } else {
      for (const ws of wsList) {
        const h = entities.getHost(ws.hostId)
        lines.push(`  - ${ws.dir}  [host: ${h ? h.name : ws.hostId} · permission: ${ws.permission}]`)
      }
    }
    lines.push(`对话历史（本 work-hub）：${hub.sessions.length} 个会话`)
    for (const s of hub.sessions.slice(-5)) {
      lines.push(`  - ${s.sessionId}${s.title ? ` (${s.title})` : ''} · 消息 ${s.messageCount}`)
    }
    return lines.join('\n')
  }

  function ensureForSession(sessionId) {
    if (!sessionId || registered.has(sessionId)) return
    const systemPrompt = ctx.get('systemPrompt')
    if (systemPrompt === undefined) return
    let disposer
    try {
      disposer = systemPrompt.context({
        name: 'workhub.context',
        order: 150,
        text: () => renderWorkHubContext(entities.workHubOf(sessionId)),
      })
    } catch {
      return
    }
    registered.set(sessionId, disposer)
  }

  function disposeAll() {
    for (const d of registered.values()) {
      try {
        d?.()
      } catch {
        /* ignore */
      }
    }
    registered.clear()
  }

  return { ensureForSession, renderWorkHubContext, disposeAll }
}
