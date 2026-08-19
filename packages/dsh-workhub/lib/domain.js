/**
 * work-hub 持久域声明。
 *
 * 一个 storage-domain 单元 `workhub`（version 1），四张表：
 * - hosts:      主机（P1 仅 `local` 类型；`type` 字段为后续 ssh/mcp 等接入方式预留）
 * - workhubs:   work-hub 本体（含对话历史索引 sessions）
 * - workspaces: 工作区（归属 work-hub + 主机，带三级权限）
 * - bindings:   会话 ↔ work-hub 绑定（sessionId 为键）
 *
 * zod schema 在"可读边界"校验存储记录（open 时对已存记录 parse）。
 */
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import z from 'zod'
import { PERMISSION_MODES } from './modes.js'

/** 三级权限：与 DSH 沙箱 SandboxMode 语义一一对应。 */
export const PERMISSIONS = ['read-only', 'workspace-write', 'danger-full-access']

export const permissionSchema = z.enum(PERMISSIONS)

/** SSH 接入参数（type='ssh' 时必填）。凭据一律引用 credentialRef，不落明文。 */
export const hostAccessSchema = z.object({
  /** 主机地址（hostname/IP）。 */
  host: z.string(),
  port: z.number().int().positive().default(22),
  username: z.string(),
  auth: z.object({
    type: z.enum(['key', 'password']),
    /** ~/.dsh/.credentials.yaml 中的引用键（resolve 得 PEM 私钥或口令）。 */
    credentialRef: z.string(),
  }),
})

export const hostSchema = z.object({
  id: z.string(),
  /** 展示名，用户自定义。 */
  name: z.string(),
  /** 接入方式：'local' | 'ssh'（未来 mcp 等扩展）。 */
  type: z.string(),
  /** 可选描述。 */
  description: z.string().optional(),
  /** SSH 接入参数；local 主机无此字段（旧记录不受影响）。 */
  access: hostAccessSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export const workspaceSchema = z.object({
  id: z.string(),
  workHubId: z.string(),
  hostId: z.string(),
  /** 本地主机为规范化的绝对路径；远程主机为远端目录（P2）。 */
  dir: z.string(),
  permission: permissionSchema,
  createdAt: z.string(),
})

export const sessionEntrySchema = z.object({
  sessionId: z.string(),
  title: z.string().optional(),
  lastActiveAt: z.string().optional(),
  /** 用户/助手消息计数。 */
  messageCount: z.number(),
  /**
   * 会话级 work-hub 权限模式（输入框下方选择器）。缺省 undefined = custom。
   * 注意：模式**不写入会话事件日志**——DSH 会话读取器只认识 harness 内置
   * 事件类型，插件自定义事件（如旧的 `workhub/permission-mode`）会让日志在
   * 重启后无法加载（SessionFormatUnsupportedError）。模式是 work-hub 域状态，
   * 存这里（sessions 索引条目），重启后由 entities.getMode 恢复。
   */
  mode: z.enum(PERMISSION_MODES).optional(),
})

export const workHubSchema = z.object({
  id: z.string(),
  title: z.string(),
  /** 参与主机 id 列表（信息性；工作区已各带 hostId）。 */
  hostIds: z.array(z.string()),
  workspaceIds: z.array(z.string()),
  /** 该 work-hub 的对话历史索引。 */
  sessions: z.array(sessionEntrySchema),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export const bindingSchema = z.object({
  sessionId: z.string(),
  workHubId: z.string(),
  since: z.string(),
})

export const spec = defineDomain({
  name: 'workhub',
  version: 1,
  tables: {
    hosts: domainTable(hostSchema),
    workhubs: domainTable(workHubSchema),
    workspaces: domainTable(workspaceSchema),
    bindings: domainTable(bindingSchema),
  },
})
