/**
 * work-hub 会话级权限模式（输入框下方选择器）。
 *
 * 模式是"会话级覆盖"：会话归属某 work-hub 后，选择器决定该会话下
 * work-hub 各工作区的**生效权限**——
 * - `custom`（默认）：按各工作区自身配置的 permission 生效（现状）；
 * - `read-only`：全部工作区只读；
 * - `workhub-write`：全部工作区可写（workspace-write 语义）；
 * - `full-access`：全部涉及主机可写（danger-full-access 语义，远程直通）。
 *
 * 持久化：模式是 work-hub 域状态，写入 workhubs.sessions 索引条目的 `mode`
 * 字段（entities.setMode，重启后由 getMode 恢复）。
 *
 * 注意：**不要**再用会话事件持久化模式——DSH 会话读取器只接受 harness 内置
 * 事件类型，`workhub/permission-mode` 等插件自定义事件会让会话日志在重启后
 * 无法加载（SessionFormatUnsupportedError，除非事件带 `ignorable` 标记，而
 * `session.append` 无法写入该标记）。旧日志里已存在的该类型事件由
 * `foldMode`（会话事件 fold）继续兼容读取；新写入一律走域存储。
 */
export const PERMISSION_MODES = ['custom', 'read-only', 'workhub-write', 'full-access']

export const DEFAULT_MODE = 'custom'

/** 会话事件日志 → 最近一次模式（无则 undefined）。 */
export function foldMode(events) {
  if (!Array.isArray(events)) return undefined
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (ev && ev.type === 'workhub/permission-mode' && ev.data && typeof ev.data.mode === 'string') {
      return ev.data.mode
    }
  }
  return undefined
}

/** 校验模式名；非法抛错。 */
export function assertMode(mode) {
  if (!PERMISSION_MODES.includes(mode)) {
    throw new Error(`work-hub: permission mode must be one of ${PERMISSION_MODES.join(', ')}`)
  }
  return mode
}

/**
 * 工作区存储权限 × 会话模式 → 生效权限。
 * custom 返回原权限；其余模式整体覆盖。
 */
export function effectivePermission(workspacePermission, mode) {
  switch (mode) {
    case 'read-only':
      return 'read-only'
    case 'workhub-write':
      return 'workspace-write'
    case 'full-access':
      return 'danger-full-access'
    default:
      return workspacePermission
  }
}
