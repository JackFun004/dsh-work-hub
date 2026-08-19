/**
 * work-hub 模型可见工具（P1）。
 *
 * 用真实包环境下的 `defineTool` + `ctx.tools.register`（与 dsh-tool-* 同款）。
 * 全部工具参数/返回值保持 lossless JSON。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { realpathSync, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const text = (value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]

function hostSummary(entities) {
  return entities.listHosts().map((h) => ({
    id: h.id,
    name: h.name,
    type: h.type,
    ...(h.description ? { description: h.description } : {}),
  }))
}

function workHubSummary(entities, hub) {
  if (!hub) return null
  return {
    id: hub.id,
    title: hub.title,
    workspaces: entities.listWorkspaces(hub.id).map((ws) => ({
      id: ws.id,
      hostId: ws.hostId,
      dir: ws.dir,
      permission: ws.permission,
    })),
    hosts: hub.hostIds.map((hid) => entities.getHost(hid)).filter(Boolean).map((h) => ({ id: h.id, name: h.name, type: h.type })),
    sessions: hub.sessions,
  }
}

export function registerTools(ctx, entities, context, remoteOps) {
  const tools = ctx.get('tools')
  if (tools === undefined) return () => {}

  const disposers = []

  const defs = [
    defineTool({
      name: 'workhub_status',
      description: '查看当前会话绑定的 work-hub：工作区清单、主机信息、权限级别与对话历史索引。',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => text(value),
      },
      execute: async (args, exec) => {
        const sid = exec?.agent?.session?.id
        if (!sid) return { error: 'no session' }
        const hub = entities.workHubOf(sid)
        return { bound: !!hub, workHub: workHubSummary(entities, hub) }
      },
    }),

    defineTool({
      name: 'workhub_list_hosts',
      description: '列出全部已添加主机（P1 仅 local 类型）。',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => text(value),
      },
      execute: async () => ({ hosts: hostSummary(entities) }),
    }),

    defineTool({
      name: 'workhub_create_host',
      description: '添加一台主机：type=local 仅需 name；type=ssh 需 host/username/authType/credentialRef（凭据引用 ~/.dsh/.credentials.yaml 中的键）。可选 description 与 port。',
      parameters: {
        name: { type: 'string', required: true, description: '主机展示名' },
        type: { type: 'string', required: true, enum: ['local', 'ssh'], description: '接入方式' },
        description: { type: 'string', description: '可选描述' },
        host: { type: 'string', description: 'ssh：主机地址（hostname/IP）' },
        port: { type: 'number', description: 'ssh：端口，默认 22' },
        username: { type: 'string', description: 'ssh：用户名' },
        authType: { type: 'string', enum: ['key', 'password'], description: 'ssh：认证方式' },
        credentialRef: { type: 'string', description: 'ssh：凭据引用键（私钥 PEM 或口令）' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => text(value),
      },
      execute: async (args) => {
        const access =
          args.type === 'ssh'
            ? {
                host: args.host,
                port: args.port ?? 22,
                username: args.username,
                auth: { type: args.authType ?? 'key', credentialRef: args.credentialRef },
              }
            : undefined
        const host = await entities.createHost({ name: args.name, type: args.type, description: args.description, access })
        return { ok: true, host }
      },
    }),

    defineTool({
      name: 'workhub_list',
      description: '列出全部 work-hub（含各自工作区与主机信息）。',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => text(value),
      },
      execute: async () => ({
        workHubs: entities.listWorkHubs().map((h) => workHubSummary(entities, h)),
        hosts: hostSummary(entities),
      }),
    }),

    defineTool({
      name: 'workhub_create',
      description: '新建一个空 work-hub（随后用 workhub_add_workspace 加入工作区）。',
      parameters: {
        title: { type: 'string', required: true, description: 'work-hub 标题' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => text(value),
      },
      execute: async (args) => {
        const hub = await entities.createWorkHub({ title: args.title })
        return { ok: true, workHub: workHubSummary(entities, hub) }
      },
    }),

    defineTool({
      name: 'workhub_add_workspace',
      description: '向 work-hub 加入工作区：指定主机、目录与权限级别（read-only | workspace-write | danger-full-access）。local 主机目录必须存在。',
      parameters: {
        workHubId: { type: 'string', required: true, description: 'work-hub id' },
        hostId: { type: 'string', required: true, description: '主机 id（见 workhub_list_hosts）' },
        dir: { type: 'string', required: true, description: '目录绝对路径（local 主机）' },
        permission: { type: 'string', required: true, enum: ['read-only', 'workspace-write', 'danger-full-access'], description: '三级权限' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => text(value),
      },
      execute: async (args) => {
        const host = entities.getHost(args.hostId)
        if (!host) return { error: `unknown host ${args.hostId}` }
        let canonical
        try {
          canonical = realpathSync(args.dir)
        } catch {
          return { error: `directory does not exist: ${args.dir}` }
        }
        const ws = await entities.addWorkspace({
          workHubId: args.workHubId,
          hostId: args.hostId,
          dir: canonical,
          permission: args.permission,
        })
        return { ok: true, workspace: ws }
      },
    }),

    defineTool({
      name: 'workhub_remove_workspace',
      description: '从 work-hub 移除一个工作区（持久）。',
      parameters: {
        workspaceId: { type: 'string', required: true, description: '工作区 id（见 workhub_list）' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => text(value),
      },
      execute: async (args) => {
        const removed = await entities.removeWorkspace(args.workspaceId)
        return { ok: removed }
      },
    }),

    defineTool({
      name: 'workhub_delete',
      description: '删除一个 work-hub（连带其工作区与绑定；持久）。',
      parameters: {
        workHubId: { type: 'string', required: true, description: 'work-hub id' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => text(value),
      },
      execute: async (args) => {
        const removed = await entities.deleteWorkHub(args.workHubId)
        return { ok: removed }
      },
    }),

    defineTool({
      name: 'workhub_remove_host',
      description: '删除一台主机（持久）。',
      parameters: {
        hostId: { type: 'string', required: true, description: '主机 id（见 workhub_list_hosts）' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => text(value),
      },
      execute: async (args) => {
        await entities.deleteHost(args.hostId)
        return { ok: true }
      },
    }),

    defineTool({
      name: 'workhub_bind',
      description: '将当前会话绑定到指定 work-hub（此后该会话的提示词注入该 work-hub 的上下文）。',
      parameters: {
        workHubId: { type: 'string', required: true, description: 'work-hub id' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => text(value),
      },
      execute: async (args, exec) => {
        const sid = exec?.agent?.session?.id
        if (!sid) return { error: 'no session' }
        const hub = await entities.bindSession(sid, args.workHubId)
        context.ensureForSession(sid)
        return { ok: true, bound: { sessionId: sid, workHubId: hub.id, title: hub.title } }
      },
    }),

    defineTool({
      name: 'workhub_debug',
      description: '诊断：credentials 服务状态、指定凭据引用是否可解析、凭据文件状态（不输出凭据值）。',
      parameters: {
        credentialRef: { type: 'string', description: '要探测的凭据引用键（可省略）' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => text(value),
      },
      execute: async (args) => {
        const home = '/Users/Admin/.dsh'
        const path = join(home, '.credentials.yaml')
        let file
        try {
          file = existsSync(path) ? { exists: true, mode: (statSync(path).mode & 0o777).toString(8), size: statSync(path).size } : { exists: false }
        } catch (err) {
          file = { error: String(err && err.message ? err.message : err) }
        }
        const credentials = ctx.get('credentials')
        const out = {
          hasCredentialsService: credentials !== undefined,
          credentialsFile: file,
        }
        const ref = args?.credentialRef ?? 'WH_LOCAL_TEST'
        if (credentials !== undefined) {
          try {
            const r = await credentials.resolve(ref)
            out.resolve = r && r.value ? { status: 'found', source: r.source } : { status: 'missing' }
          } catch (err) {
            out.resolve = { status: 'error', error: String(err && err.message ? err.message : err) }
          }
          try {
            const info = await credentials.describe(ref)
            out.describe = info
          } catch (err) {
            out.describe = { error: String(err && err.message ? err.message : err) }
          }
        }
        return out
      },
    }),

    // ---------------- 远程操作（P2，ssh 主机） ----------------
    defineTool({
      name: 'workhub_exec',
      description: '在远程主机的指定工作区执行命令（ssh 主机）。权限：只读工作区在目标主机全只读时直接拒绝，否则越界执行转审批；workspace-write 沙箱优先（bwrap），无沙箱或命令越界走审批；danger-full-access 直接执行。',
      parameters: {
        workspaceId: { type: 'string', required: true, description: '工作区 id（见 workhub_list）' },
        command: { type: 'string', required: true, description: '远程命令' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => text(value),
      },
      execute: async (args, exec) => {
        if (remoteOps === undefined) return { status: 'error', error: 'remote operations unavailable (no ssh transport)' }
        return remoteOps.exec({
          workspaceId: args.workspaceId,
          command: args.command,
          agent: exec?.agent,
          toolName: 'workhub_exec',
        })
      },
    }),

    defineTool({
      name: 'workhub_read',
      description: '读取远程主机工作区内的文件（ssh 主机；路径相对工作区或绝对，须在工作区内）。',
      parameters: {
        workspaceId: { type: 'string', required: true },
        path: { type: 'string', required: true, description: '相对工作区或绝对路径' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => text(value),
      },
      execute: async (args) => {
        if (remoteOps === undefined) return { status: 'error', error: 'remote operations unavailable (no ssh transport)' }
        return remoteOps.readFile({ workspaceId: args.workspaceId, path: args.path })
      },
    }),

    defineTool({
      name: 'workhub_write',
      description: '写远程主机工作区内的文件（ssh 主机）。只读工作区在目标主机全只读时直接拒绝，否则越界写转审批；workspace-write 仅限工作区内路径。',
      parameters: {
        workspaceId: { type: 'string', required: true },
        path: { type: 'string', required: true, description: '相对工作区或绝对路径（须在工作区内）' },
        content: { type: 'string', required: true, description: '文件内容' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => text(value),
      },
      execute: async (args, exec) => {
        if (remoteOps === undefined) return { status: 'error', error: 'remote operations unavailable (no ssh transport)' }
        return remoteOps.writeFile({ workspaceId: args.workspaceId, path: args.path, content: args.content, agent: exec?.agent })
      },
    }),

    defineTool({
      name: 'workhub_ls',
      description: '列出远程主机工作区内的目录（ssh 主机；本地主机请用系统工具）。',
      parameters: {
        workspaceId: { type: 'string', required: true },
        path: { type: 'string', description: '相对工作区或绝对路径，缺省为工作区根' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => text(value),
      },
      execute: async (args) => {
        if (remoteOps === undefined) return { status: 'error', error: 'remote operations unavailable (no ssh transport)' }
        return remoteOps.listDir({ workspaceId: args.workspaceId, path: args.path ?? '' })
      },
    }),

    defineTool({
      name: 'workhub_probe',
      description: '探测远程主机可用的沙箱 runner（bwrap/sandbox-exec），决定 workspace-write 的执行模式（沙箱/审批）。',
      parameters: {
        hostId: { type: 'string', required: true, description: '主机 id（见 workhub_list_hosts）' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => text(value),
      },
      execute: async (args) => {
        if (remoteOps === undefined) return { status: 'error', error: 'remote operations unavailable (no ssh transport)' }
        return remoteOps.probe({ hostId: args.hostId })
      },
    }),
  ]

  for (const def of defs) disposers.push(tools.register(def))
  return () => {
    for (const d of disposers) {
      try {
        d?.()
      } catch {
        /* ignore */
      }
    }
  }
}
