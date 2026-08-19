/**
 * Work Hub 管理页（Client，B1：侧边栏 2.1 + 设置页 2.2 + hero 2.3）。
 *
 * 渲染层与 DSH 原生 UI 高度同构（work-hub 概念替换 workspace，外观同原生界面）：
 * - 侧边栏（sidebar.workspaces，priority:-1 覆盖原生 WorkHubBrowser）：
 *   结构对齐 @deepseek-ai/dsh-client-ui-workspace 的 WorkspaceBrowser/Rows：
 *   分区头（标题+操作）→ 可滚动分组列表；顶部操作 = 刷新 + 加号
 *   （加号打开设置面板并定位 Work Hub section，新建入口统一收敛到设置页）；
 *   每个 work-hub = 原生 projectRow（状态灯槽 + hover 显示 chevron + 标题/meta 列
 *   + hover 显示的三点菜单与加号），展开区 = 原生 sessionRow 风格的会话列表
 *   （标题 ellipsis + 消息数/时间，active 会话高亮）。
 * - 设置页（settings.section, id=workhub）：对齐 settings-models 的 section 体系
 *   （max-width 720 / 标题 16px / intro 14px / rowCard 12px 圆角卡片 /
 *   rowIdentity+rowTag / details 网格 / 表单行）。
 * - hero（conversation.hero.workspace，priority:-1）：对齐原生 WorkspacePicker，
 *   即一个 portal Menu，锚定 conversation 根的 chip（anchorRef + getAnchorRect），
 *   列表项 = 状态灯（icon）+ 标题 + meta；点击 → sessionAnchor+startSession
 *   （会话归属由 host 端按 cwd 自动推导）。
 *
 * 类名策略：原生 CSS 均为 css-modules 哈希类（如 qDHVXG_root / YDXeBa_projectRow /
 * zGbnIq_rowCard），不是稳定公共 API；可稳定复用的是 primitives 组件自带的类
 * （Button/Input/StateDot/Menu/DisclosureRow/RiskConfirmation/Tooltip/图标，由 shell
 * CSS 提供）与 --dsw-alias-* / --ds-* 主题变量。故本文件只自定义少量 wh-* 布局类，
 * 每条的值直接抄自原生 CSS（源码处已注释），确保字体/间距/圆角/层级与原生一致。
 *
 * 机制沿用（与 npx 根真实源码对齐）：
 * - Host RPC 走 `connection.rpc.call('/api', 'workhub/<method>', { args })`；
 *   返回 `{ ok:true, value } | { ok:false, error:{message} }`；
 * - 当前会话 id = `useSessions((s) => s.current)`（slots 框架对 root 槽自动注入）；
 * - "新开会话"：RPC `workhub/sessionAnchor` 返回原生 workspaceId，
 *   client 经 `workspaces.startSession(workspaceId)` 打开（同原生侧边栏行为）。
 */
import * as React from 'react'
import {
  Button,
  Input,
  StateDot,
  Menu,
  RiskConfirmation,
  DisclosureRow,
  Tooltip,
  IconGlobeOutline14,
  IconRefreshOutline16,
  IconPlusOutline16,
  IconEllipsisOutline16,
  IconEditOutline16,
  IconArchiveOutline20,
  IconTrashOutline16,
  IconTriangleRightFill14,
  IconChevronDownOutline14,
} from '@deepseek-ai/dsh-client-ui-primitives'

/** locale 命名空间（插件自有词典）。 */
const NS = 'workhub'
const PLUGIN_ID = 'dsh-client-ui-workhub'

/** 三级权限，与域 schema（dsh-workhub/lib/domain.js）一致。 */
const PERMISSIONS = ['read-only', 'workspace-write', 'danger-full-access']

/** Cordis 服务依赖（对应 dsh.client.inject 图边，这里是服务级）。 */
const inject = ['slots', 'locale', 'connection', 'sessions']

// ---------------------------------------------------------------------------
// 词典（zh 为 key 源，en 补全；模式同 @deepseek-ai/dsh-client-ui-message-feedback）
// ---------------------------------------------------------------------------
const zh = {
  'section.label': 'Work Hub',
  'section.title': 'Work Hub 管理',
  'section.desc': '多主机工作区 + 三级权限，会话自动归属。所有操作即时写入持久域。',
  'refresh': '刷新',
  'loading': '加载中…',
  // 反馈横幅
  'notice.hostCreated': '主机已创建',
  'notice.hubCreated': 'work-hub 已创建',
  'notice.workspaceAdded': '工作区已添加',
  'notice.workspaceRemoved': '工作区已移除',
  'notice.permissionUpdated': '权限已更新',
  'notice.hostUpdated': '主机已更新',
  'notice.hubUpdated': 'work-hub 已更新',
  'notice.hostDeleted': '主机已删除',
  'notice.hostDeleteRefused': '删除主机被拒绝',
  // 主机管理
  'hosts.title': '主机管理',
  'hosts.empty': '（无主机）',
  'hosts.namePlaceholder': '主机名（必填）',
  'hosts.descPlaceholder': '描述（可选）',
  'hosts.name': '名称',
  'hosts.type': '类型',
  'hosts.desc': '描述',
  'hosts.add': '添加主机',
  'hosts.create': '创建主机',
  'hosts.deleteLocalDisabled': '本机不可删除',
  'hosts.editSave': '保存',
  'hosts.editCancel': '取消',
  'hosts.delete': '删除',
  'hosts.deleteConfirm': '删除主机？',
  'hosts.deleteDesc': '删除该主机前请确认：若它仍被任何 work-hub 的工作区引用，删除会被拒绝。',
  'hosts.deleteAck': '我了解删除后果',
  'hosts.deleteCancel': '取消',
  'hosts.sshHost': '主机地址',
  'hosts.sshPort': '端口',
  'hosts.sshUsername': '用户名',
  'hosts.sshAuthType': '认证方式',
  'hosts.sshCredentialRef': '凭据引用',
  'hosts.cred': '凭据',
  'hosts.credAdd': '＋ 添加凭据',
  'hosts.credName': '凭据名（字母数字下划线）',
  'hosts.credKeyPath': '密钥文件路径',
  'hosts.credPassword': '口令',
  'hosts.credSave': '保存凭据',
  'hosts.credCancel': '取消',
  // work-hub 管理
  'hubs.title': 'Work-hub 管理',
  'hubs.empty': '（无 work-hub）',
  'hubs.titlePlaceholder': '标题（必填）',
  'hubs.add': '添加 work-hub',
  'hubs.create': '创建',
  'hubs.rename': '重命名',
  'hubs.renamePlaceholder': '新标题',
  'hubs.deleteHub': '删除 work-hub',
  'hubs.noWorkspace': '（无工作区）',
  'workspaces.host': '主机',
  'workspaces.dirPlaceholder': '目录（绝对路径）',
  'workspaces.permission': '权限',
  'workspaces.add': '添加工作区',
  'workspaces.remove': '移除',
  'workspaces.addCancel': '取消',
  // 设置页通用
  'section.expandHint': '单击展开',
  // 侧边栏（work-hub 浏览器）
  'sb.title': 'Work Hub',
  'sb.refresh': '刷新',
  'sb.noHub': '（无 work-hub）',
  'sb.noSession': '（无会话）',
  'sb.newHub': '新建 work-hub',
  'sb.hubTitle': '标题',
  'sb.empty': '先创建主机与 work-hub，再添加工作区。',
  'sb.menu': '操作菜单',
  'sb.menu.rename': '重命名',
  'sb.menu.delete': '删除',
  'sb.renamePlaceholder': '新标题',
  'sb.renameSave': '保存',
  'sb.renameCancel': '取消',
  'sb.delete.title': '删除 work-hub？',
  'sb.delete.desc': '将删除该 work-hub 及其全部工作区，此操作不可恢复。',
  'sb.delete.ack': '我了解删除后果',
  'sb.delete.cancel': '取消',
  'sb.delete.confirm': '确认删除',
  'sb.newSession': '新会话',
  'sb.newSessionFail': '无法新开会话',
  'sb.session.start': '新开会话',
  'sb.status.allOk': '全部主机在线',
  'sb.status.someDown': '部分主机不可达',
  'sb.status.allDown': '主机均不可达',
  'sb.status.unknown': '状态未知',
  'sb.hubMeta': '{ws} 工作区 · {ss} 会话',
  // 会话项（对齐原生 WorkspaceBrowser 的 time/rename/archive）
  'sb.session.rename': '重命名',
  'sb.session.archive': '归档会话',
  'sb.session.delete': '删除会话',
  'sb.session.deleteFail': '无法删除会话（仅空会话可删除）',
  'sb.session.running': '进行中',
  'sb.session.renamePlaceholder': '会话名称',
  'sb.time.now': '刚刚',
  'sb.time.minutes': '{n}分钟',
  'sb.time.hours': '{n}小时',
  'sb.time.days': '{n}天',
  'sb.time.months': '{n}个月',
  'sb.time.years': '{n}年',
  // hero 选择器
  'hero.empty': '（暂无 work-hub，请先在侧边栏或设置页创建）',
  'hero.meta': '{n} 工作区 · {m} 会话',
  // 权限模式选择器（输入框下方，work-hub 逻辑）
  'pm.title': 'work-hub 权限模式',
  'pm.custom': 'Custom',
  'pm.custom.desc': '按 work-hub 各工作区自身配置的权限生效',
  'pm.readOnly': 'Read Only',
  'pm.readOnly.desc': '该 work-hub 所有工作区只读',
  'pm.write': 'Workhub Write',
  'pm.write.desc': '该 work-hub 所有工作区可写',
  'pm.full': 'Full Access',
  'pm.full.desc': '该 work-hub 所有涉及主机可写',
  'pm.write.confirm.title': '启用 Workhub Write？',
  'pm.write.confirm.desc': '以下原本配置为只读的工作区将被升级为可写：',
  'pm.write.confirm.enable': '启用 Workhub Write',
  'pm.full.confirm.title': '确认启用 Full Access？',
  'pm.full.confirm.desc': 'Full access 下该 work-hub 所有涉及主机（含远程）均可写，将减少确认步骤并可直接执行更多操作。仅建议在你信任当前任务时使用。',
  'pm.full.confirm.upgrades': '以下原本只读的工作区将被升级为可写：',
  'pm.full.confirm.remote': '涉及的远程主机：',
  'pm.full.confirm.enable': '启用 Full Access',
  'pm.confirm.ack': '我已了解风险，并愿意继续',
  'pm.confirm.cancel': '取消',
}
const en = {
  'section.label': 'Work Hub',
  'section.title': 'Work Hub Management',
  'section.desc': 'Multi-host workspaces with three-level permissions; sessions auto-attach to the hub that created them. Changes persist immediately.',
  'refresh': 'Refresh',
  'loading': 'Loading…',
  'notice.hostCreated': 'Host created',
  'notice.hubCreated': 'Work-hub created',
  'notice.workspaceAdded': 'Workspace added',
  'notice.workspaceRemoved': 'Workspace removed',
  'notice.permissionUpdated': 'Permission updated',
  'notice.hostUpdated': 'Host updated',
  'notice.hubUpdated': 'Work-hub updated',
  'notice.hostDeleted': 'Host deleted',
  'notice.hostDeleteRefused': 'Cannot delete host',
  'hosts.title': 'Host Management',
  'hosts.empty': '(no hosts)',
  'hosts.namePlaceholder': 'Host name (required)',
  'hosts.descPlaceholder': 'Description (optional)',
  'hosts.name': 'Name',
  'hosts.type': 'Type',
  'hosts.desc': 'Description',
  'hosts.add': 'Add host',
  'hosts.create': 'Create host',
  'hosts.deleteLocalDisabled': 'Local host cannot be deleted',
  'hosts.editSave': 'Save',
  'hosts.editCancel': 'Cancel',
  'hosts.delete': 'Delete',
  'hosts.deleteConfirm': 'Delete host?',
  'hosts.deleteDesc': 'Confirm before deleting this host: deletion is refused while any work-hub workspace still references it.',
  'hosts.deleteAck': 'I understand the consequences',
  'hosts.deleteCancel': 'Cancel',
  'hosts.sshHost': 'Host address',
  'hosts.sshPort': 'Port',
  'hosts.sshUsername': 'Username',
  'hosts.sshAuthType': 'Auth type',
  'hosts.sshCredentialRef': 'Credential ref',
  'hosts.cred': 'Credential',
  'hosts.credAdd': '+ Add credential',
  'hosts.credName': 'Credential name (alphanumeric + underscore)',
  'hosts.credKeyPath': 'Key file path',
  'hosts.credPassword': 'Password',
  'hosts.credSave': 'Save credential',
  'hosts.credCancel': 'Cancel',
  'hubs.title': 'Work-hub Management',
  'hubs.empty': '(no work-hubs)',
  'hubs.titlePlaceholder': 'Title (required)',
  'hubs.add': 'Add work-hub',
  'hubs.create': 'Create',
  'hubs.rename': 'Rename',
  'hubs.renamePlaceholder': 'New title',
  'hubs.deleteHub': 'Delete work-hub',
  'hubs.noWorkspace': '(no workspaces)',
  'workspaces.host': 'Host',
  'workspaces.dirPlaceholder': 'Directory (absolute path)',
  'workspaces.permission': 'Permission',
  'workspaces.add': 'Add workspace',
  'workspaces.remove': 'Remove',
  'workspaces.addCancel': 'Cancel',
  'section.expandHint': 'Click to expand',
  'sb.title': 'Work Hub',
  'sb.refresh': 'Refresh',
  'sb.noHub': '(no work-hub)',
  'sb.noSession': '(no session)',
  'sb.newHub': 'New work-hub',
  'sb.hubTitle': 'Title',
  'sb.empty': 'Create a host and a work-hub first, then add a workspace.',
  'sb.menu': 'Actions',
  'sb.menu.rename': 'Rename',
  'sb.menu.delete': 'Delete',
  'sb.renamePlaceholder': 'New title',
  'sb.renameSave': 'Save',
  'sb.renameCancel': 'Cancel',
  'sb.delete.title': 'Delete work-hub?',
  'sb.delete.desc': 'This deletes the work-hub and all its workspaces. This cannot be undone.',
  'sb.delete.ack': 'I understand the consequences',
  'sb.delete.cancel': 'Cancel',
  'sb.delete.confirm': 'Delete',
  'sb.newSession': 'New session',
  'sb.newSessionFail': 'Cannot start a new session',
  'sb.session.start': 'Start new session',
  'sb.status.allOk': 'All hosts online',
  'sb.status.someDown': 'Some hosts unreachable',
  'sb.status.allDown': 'All hosts unreachable',
  'sb.status.unknown': 'Status unknown',
  'sb.hubMeta': '{ws} ws · {ss} s',
  'sb.session.rename': 'Rename',
  'sb.session.archive': 'Archive session',
  'sb.session.delete': 'Delete session',
  'sb.session.deleteFail': 'Cannot delete session (only empty sessions can be deleted)',
  'sb.session.running': 'Running',
  'sb.session.renamePlaceholder': 'Session name',
  'sb.time.now': 'now',
  'sb.time.minutes': '{n}min',
  'sb.time.hours': '{n}h',
  'sb.time.days': '{n}d',
  'sb.time.months': '{n}mo',
  'sb.time.years': '{n}y',
  'hero.empty': '(no work-hubs yet — create one in the sidebar or Settings)',
  'hero.meta': '{n} ws · {m} sessions',
  // Permission-mode selector (below the input; work-hub logic)
  'pm.title': 'work-hub permission mode',
  'pm.custom': 'Custom',
  'pm.custom.desc': 'Use each workspace permission as configured in the work-hub',
  'pm.readOnly': 'Read Only',
  'pm.readOnly.desc': 'All workspaces of this work-hub become read-only',
  'pm.write': 'Workhub Write',
  'pm.write.desc': 'All workspaces of this work-hub become writable',
  'pm.full': 'Full Access',
  'pm.full.desc': 'All hosts involved in this work-hub become writable',
  'pm.write.confirm.title': 'Enable Workhub Write?',
  'pm.write.confirm.desc': 'These workspaces currently read-only will become writable:',
  'pm.write.confirm.enable': 'Enable Workhub Write',
  'pm.full.confirm.title': 'Enable Full Access?',
  'pm.full.confirm.desc': 'Full access makes every host involved in this work-hub (including remote) writable and reduces confirmation steps. Only use it when you trust the current task.',
  'pm.full.confirm.upgrades': 'These workspaces currently read-only will become writable:',
  'pm.full.confirm.remote': 'Remote hosts involved:',
  'pm.full.confirm.enable': 'Enable Full Access',
  'pm.confirm.ack': 'I understand the risks and want to continue',
  'pm.confirm.cancel': 'Cancel',
}

// ---------------------------------------------------------------------------
// 样式：值全部抄自原生 CSS（源码注释到类），只依赖 --dsw-alias-* / --ds-* 主题变量
// ---------------------------------------------------------------------------
const CSS = [
  // ===== 侧边栏浏览器（对齐 ui-workspace WorkspaceBrowser/Rows）=====
  // 根：qDHVXG_root（--dsh-session-list-edge-inset 由 shell 的 sidebar-inline-padding 派生）
  '.wh-sbRoot{--dsh-session-list-edge-inset:var(--dsh-sidebar-inline-padding);--dsh-session-list-scrollbar-width:8px;--dsh-session-list-scrollbar-offset:2px;box-sizing:border-box;min-height:0;padding-right:var(--dsh-session-list-edge-inset);flex-direction:column;flex:1;display:flex}',
  // 分区头：qDHVXG_sectionHeader
  '.wh-sbSectionHeader{box-sizing:border-box;height:36px;color:var(--dsw-alias-label-tertiary);border-radius:12px;flex:none;justify-content:flex-end;align-items:center;gap:4px;margin-bottom:4px;padding-left:4px;display:flex;overflow:hidden}',
  // 分区标题：qDHVXG_sectionLabel
  '.wh-sbSectionLabel{white-space:nowrap;min-width:0;max-width:45%;flex:1;line-height:20px;overflow:hidden}',
  '.wh-sbHeaderActions{flex:none;align-items:center;gap:4px;margin-left:auto;display:flex}',
  // 图标按钮：qDHVXG_iconButton（wide 28px / rail 36px）
  '.wh-iconBtn{cursor:pointer;width:28px;height:28px;color:var(--dsw-alias-label-secondary);background:0 0;border:none;border-radius:50%;flex:none;justify-content:center;align-items:center;padding:0;display:inline-flex}',
  '.wh-iconBtn:hover{background:var(--dsw-alias-interactive-bg-hover)}',
  '.wh-iconBtn:disabled{opacity:.5;cursor:default}',
  '.wh-iconBtnRail{width:36px;height:36px;color:var(--dsw-alias-label-primary)}',
  // 列表区：qDHVXG_listArea / qDHVXG_list
  '.wh-sbListArea{min-height:0;margin-left:-4px;margin-right:calc(-1 * var(--dsh-session-list-edge-inset));flex-direction:column;flex:1;padding-left:4px;display:flex;overflow:visible}',
  '.wh-sbList{min-height:0;margin-left:-4px;margin-right:var(--dsh-session-list-scrollbar-offset);padding-left:4px;padding-right:calc(var(--dsh-session-list-edge-inset) - var(--dsh-session-list-scrollbar-width) - var(--dsh-session-list-scrollbar-offset));scrollbar-gutter:stable;flex:1;padding-bottom:16px;overflow-y:auto}',
  // 分组：qDHVXG_groupSection
  '.wh-sbGroup{position:relative}',
  '.wh-sbGroup + .wh-sbGroup{margin-top:4px}',
  '.wh-sbGroup .wh-sbBody > * + *{margin-top:2px}',
  // work-hub 头行：YDXeBa_projectRow（34px）
  '.wh-projectRow{box-sizing:border-box;cursor:pointer;user-select:none;color:var(--dsw-alias-label-primary);border-radius:8px;align-items:center;gap:6px;padding:0 8px;display:flex;height:34px}',
  '.wh-projectRow:hover,.wh-projectRow.wh-menuOpen{background:var(--dsw-alias-interactive-bg-hover)}',
  // active（当前会话所属）hub：沿用原生 selected/菜单打开态底色
  '.wh-projectRow.wh-active{background:var(--dsw-alias-interactive-bg-hover)}',
  // 槽位：YDXeBa_slot（16px）；hover 时状态灯槽按原生 folder→chevron 交换隐藏
  '.wh-rowSlot{width:16px;height:20px;color:var(--dsw-alias-label-tertiary);flex:none;justify-content:center;align-items:center;display:inline-flex}',
  '.wh-projectRow:hover .wh-statusSlot{display:none}',
  '.wh-chevron{display:none}',
  '.wh-projectRow:hover .wh-chevron{display:inline-flex}',
  '.wh-arrow{transition:transform .15s var(--ds-ease-in-out)}',
  '.wh-arrowOpen{transform:rotate(90deg)}',
  // 标题列：YDXeBa_projectText（title + meta）
  '.wh-projectText{flex-direction:column;flex:1;gap:2px;min-width:0;display:flex}',
  '.wh-title{text-overflow:ellipsis;white-space:nowrap;min-width:0;font-size:14px;line-height:20px;overflow:hidden}',
  '.wh-meta{text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:20px;overflow:hidden}',
  // 行操作区：YDXeBa_rowActions（hover/菜单打开时出现）
  '.wh-sbRowActions{flex:none;align-items:center;gap:4px;display:none}',
  '.wh-projectRow:hover .wh-sbRowActions,.wh-projectRow.wh-menuOpen .wh-sbRowActions{display:inline-flex}',
  // 会话行：YDXeBa_sessionRow（32px）
  '.wh-sessionRow{box-sizing:border-box;cursor:pointer;user-select:none;color:var(--dsw-alias-label-primary);border-radius:8px;align-items:center;gap:6px;padding:0 8px;display:flex;height:32px;width:100%;background:0 0;border:none;font:inherit;text-align:left}',
  '.wh-sessionRow:hover,.wh-sessionRow.wh-selected{background:var(--dsw-alias-interactive-bg-hover)}',
  '.wh-sessionRow .wh-title{flex:1;margin:0 6px 0 4px}',
  '.wh-time{color:var(--dsw-alias-label-tertiary);flex:0 1 auto;max-width:45%;font-size:12px;line-height:20px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  // 会话行 hover/menuOpen：时间（含进行中灯）隐藏，三点操作区出现（对齐原生
  // `.YDXeBa_sessionRow:hover .YDXeBa_time,.YDXeBa_sessionRow.YDXeBa_menuOpen .YDXeBa_time{display:none}`
  // 与 `.YDXeBa_sessionRow:hover .YDXeBa_rowActions,.YDXeBa_sessionRow.YDXeBa_menuOpen .YDXeBa_rowActions{display:inline-flex}`）
  '.wh-sessionRow:hover .wh-time,.wh-sessionRow.wh-menuOpen .wh-time{display:none}',
  '.wh-sessionRow:hover .wh-sbRowActions,.wh-sessionRow.wh-menuOpen .wh-sbRowActions{display:inline-flex}',
  // 进行中（当前 active 会话）右侧动态灯：原生 StateDot ongoing 的脉动矩阵
  '.wh-timeRunning{display:inline-flex;align-items:center;justify-content:center;height:20px;color:var(--dsw-alias-state-business-primary)}',
  // 会话重命名内联行
  '.wh-sessionRename{padding:1px 8px;min-width:0}',
  // 展开区
  '.wh-sbBody{padding:4px 0 6px}',
  '.wh-sbSection{display:flex;flex-direction:column;gap:2px;margin-top:6px;min-width:0}',
  // 空态/状态文案：qDHVXG_empty / searchStatus
  '.wh-empty{color:var(--dsw-alias-label-tertiary);padding:8px 12px;font-size:12px;line-height:18px}',
  // 内联表单（重命名 / 工作区管理）
  '.wh-inlineForm{display:flex;flex-wrap:nowrap;gap:8px;align-items:center;margin:0 0 14px}',
  '.wh-inlineForm .wh-field{flex:1 1 100px;min-width:80px}',
  // 工作区行（展开区内）：目录 code 一律 ellipsis
  '.wh-wsRow{display:flex;align-items:center;gap:8px;padding:2px 8px;min-width:0}',
  '.wh-wsDir{font-family:var(--ds-font-family-code);font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary);flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.wh-wsHost{flex:none;max-width:35%;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  // 紧凑选择框（对齐原生 input：border-l2 / radius-6~8 / layer-1）
  '.wh-selectSm{box-sizing:border-box;flex:none;height:24px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:0 4px;font:inherit;font-size:12px}',
  '.wh-selectGrow{flex:1;min-width:0}',
  '.wh-selectSm:focus,.wh-select:focus{outline:none;border-color:var(--dsw-alias-state-business-primary)}',
  '.wh-select:disabled,.wh-selectSm:disabled{opacity:.55;cursor:default}',
  // rail 折叠态（对齐原生 rail：36px 图标按钮列 + 状态灯）
  '.wh-rail{display:flex;flex-direction:column;align-items:center;gap:14px;padding:2px 0}',
  // 危险文字按钮（展开项内的删除）：圆角边框 + danger 语义色，
  // 对齐 settings-models 的 deleteConfirm（border-color:state-error-primary，
  // 见 zGbnIq_deleteConfirm）与 rowActions 行内 28px 规格
  '.wh-dangerBtn{box-sizing:border-box;border:1px solid var(--dsw-alias-state-error-primary);border-radius:8px;color:var(--dsw-alias-state-error-primary)}',
  '.wh-dangerBtn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger)}',
  '.wh-delDivider{border-top:1px solid var(--dsw-alias-border-l2);padding-top:12px;margin-top:8px}',

  // ===== 设置 section（对齐 settings-models 的 section / rowCard / details 体系）=====
  '.wh-section{max-width:720px;width:100%;color:var(--dsw-alias-label-primary);flex-direction:column;gap:12px;display:flex}',
  '.wh-sectionHead{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;min-width:0}',
  '.wh-sectionHeadText{min-width:0;flex:1}',
  // 标题：zGbnIq_title / intro
  '.wh-sectionTitle{color:var(--dsw-alias-label-primary);margin:0;font-size:16px;font-weight:500;line-height:24px}',
  '.wh-sectionIntro{color:var(--dsw-alias-label-tertiary);margin:2px 0 0;font-size:14px;line-height:22px}',
  // 分组标题：qSYn7G_catalogHeading（h3 + tabular 计数）
  '.wh-groupTitle{display:flex;align-items:baseline;gap:7px;margin:8px 2px 0;padding:0 2px;min-width:0}',
  '.wh-groupTitle h3{margin:0;font-size:13px;font-weight:600;line-height:20px}',
  '.wh-groupTitle span{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;font-size:12px;line-height:18px}',
  // 卡片列表：zGbnIq_rows / rowCard
  '.wh-rows{flex-direction:column;gap:8px;margin:8px 0 0;padding:0;list-style:none;display:flex}',
  '.wh-rowCard{border:1px solid var(--dsw-alias-border-l2);border-radius:12px;flex-direction:column;gap:10px;padding:12px 14px;display:flex;min-width:0}',
  '.wh-rowHead{align-items:center;gap:10px;display:flex;min-width:0}',
  '.wh-rowIdentity{align-items:center;gap:6px;min-width:0;display:inline-flex;flex:1}',
  '.wh-rowName{color:var(--dsw-alias-label-primary);font-size:14px;font-weight:500;line-height:22px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.wh-rowTag{border:1px solid var(--dsw-alias-border-l3);color:var(--dsw-alias-label-secondary);border-radius:4px;flex:none;padding:1px 6px;font-size:11px;line-height:16px}',
  // DisclosureRow 标题槽内的主机身份（name ellipsis + type tag），保证不越界
  '.wh-hostTitle{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%}',
  '.wh-hostTitle .wh-rowName{flex:1 1 auto;min-width:0}',
  '.wh-rowActions{align-items:center;gap:4px;margin-left:auto;display:inline-flex;flex:none}',
  // 详情网格：qSYn7G_details（76px 标签列，value 防溢出）
  '.wh-details{grid-template-columns:76px minmax(0,1fr);gap:6px 10px;margin:4px 0 0;display:grid}',
  '.wh-detailRow{display:contents}',
  '.wh-dt{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:17px}',
  '.wh-dd{overflow-wrap:anywhere;min-width:0;color:var(--dsw-alias-label-secondary);margin:0;font-size:12px;line-height:17px}',
  '.wh-codeInline{font-family:var(--ds-font-family-code);font-size:12px;line-height:17px;color:var(--dsw-alias-label-primary)}',
  // 表单行 / 列
  '.wh-formRow{display:flex;align-items:center;gap:8px;margin-top:10px;flex-wrap:wrap}',
  '.wh-formCol{display:flex;flex-direction:column;gap:8px;margin-top:10px}',
  '.wh-formCol .wh-formRow{margin-top:0}',
  '.wh-field{flex:1 1 120px;min-width:120px}',
  '.wh-fieldSm{flex:0 1 72px;min-width:72px}',
  // select 文本防溢出（对齐原生 select.zGbnIq_input 的 max-width:240px）
  '.wh-select{box-sizing:border-box;flex:1 1 140px;min-width:140px;max-width:240px;height:32px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:0 10px;font:inherit;font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  // work-hub 管理（DisclosureRow 内部工作区行）
  '.wh-hubBody,.wh-hostBody{padding:2px 0 4px;min-width:0}',
  '.wh-wsRowS{display:flex;align-items:center;gap:8px;padding:6px 2px;border-top:1px solid var(--dsw-alias-border-l2);min-width:0}',
  // 添加按钮 / 添加卡片 / 内联添加模型按钮（对齐 settings-models addButton/addCard/addModelButton）
  '.wh-addBtn{box-sizing:border-box;height:44px;font:inherit;cursor:pointer;color:var(--dsw-alias-label-primary);background:0 0;border:1px dashed var(--dsw-alias-border-l3);border-radius:12px;justify-content:center;align-items:center;gap:6px;min-width:180px;padding:0 14px;font-size:14px;line-height:22px;display:inline-flex}',
  '.wh-addBtn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
  '.wh-addBtn:disabled{opacity:.4;cursor:default}',
  '.wh-addCard{background:var(--dsw-alias-bg-module-platform);border-radius:12px;flex-direction:column;gap:14px;padding:14px 16px;display:flex}',
  '.wh-addModelBtn{box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2);height:28px;color:var(--dsw-alias-label-primary);font:inherit;cursor:pointer;background:0 0;border-radius:14px;align-self:flex-start;align-items:center;gap:4px;padding:0 10px;font-size:12px;line-height:18px;display:inline-flex}',
  '.wh-addModelBtn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
  '.wh-addModelBtn:disabled{opacity:.4;cursor:default}',
  // SSH 字段内嵌区
  '.wh-sshRow{border:1px dashed var(--dsw-alias-border-l2);border-radius:10px;padding:10px 12px;background:var(--dsw-alias-bg-layer-1)}',
  // 编辑区（对齐 settings-models 编辑表单：左上小字标签 + 下方输入框）
  '.wh-editCol{flex-direction:column;gap:12px;display:flex;min-width:0}',
  '.wh-editField{flex-direction:column;gap:6px;display:flex;min-width:0}',
  '.wh-editLabel{color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:500;line-height:18px}',
  // 输入框宽度：长值通栏，短值收窄（不要一律超长）。
  // Input 原语是 span 包裹原生 input，className 落在外层 span 上
  // （@deepseek-ai/dsh-client-ui-primitives Input()：<span.wrap><input></span>），
  // shell 内层 input 若 content-box，width:100%+padding/border 会右溢卡片、
  // 并吃掉两列网格的 12px 列间距。故显式 box-sizing:border-box + min-width:0，
  // 并用后代选择器把内层原生 input 一并约束为 border-box 满宽（本项目从不传 icon，
  // 内层 input 是唯一子元素，`> input` 稳定）。
  '.wh-editInput{box-sizing:border-box;width:100%;max-width:100%;min-width:0}',
  '.wh-editInput > input{box-sizing:border-box;width:100%;min-width:0}',
  '.wh-editInputMd{align-self:flex-start;width:min(280px,100%);box-sizing:border-box;max-width:100%;min-width:0}',
  '.wh-editInputMd > input{box-sizing:border-box;width:100%;min-width:0}',
  '.wh-editInputSm{align-self:flex-start;width:110px;box-sizing:border-box;max-width:100%;min-width:0}',
  '.wh-editInputSm > input{box-sizing:border-box;width:100%;min-width:0}',
  // SSH 字段网格：统一列宽与 12px 间距（行列均显式声明，与 wh-editCol 行距一致；
  // 内层 input 的 border-box 修复（见上）保证列间距不被 content-box 输入框吃掉）
  '.wh-editGrid{grid-template-columns:repeat(2,minmax(0,1fr));column-gap:12px;row-gap:12px;align-items:start;display:grid}',
  '.wh-editFieldFull{grid-column:1/-1}',
  '.wh-editSelect{box-sizing:border-box;width:100%;max-width:240px;height:32px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:0 10px;font:inherit;font-size:14px}',
  '.wh-editSelectSm{align-self:flex-start;width:140px}',
  '.wh-editActions{justify-content:flex-end;align-items:center;gap:8px;display:flex}',
  // 设置页"添加项"卡片/按钮与上一项之间加边距（原生 settings-models rows 间距 8px + 12px）
  '.wh-rows + .wh-addBtn,.wh-rows + .wh-addCard{margin-top:12px}',
  // 反馈横幅（tinted，文本防溢出）
  '.wh-banner{display:flex;align-items:center;gap:8px;border-radius:12px;padding:8px 12px;font-size:13px;line-height:20px;min-width:0}',
  '.wh-banner > span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.wh-bannerError{color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent)}',
  '.wh-bannerNotice{color:var(--dsw-alias-state-success-primary);background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent)}',

  // ===== hero 选择器（对齐原生 WorkspacePicker：Menu 列表项 + 状态行）=====
  '.wh-heroStatus{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary);margin-top:4px;font-size:12px;line-height:18px}',
  '.wh-heroError{color:var(--dsw-alias-state-error-primary)}',
  // Menu 列表项 label（原生 .itemLabel 内自绘布局：标题 flex + meta 固定）
  '.wh-menuLabel{display:flex;align-items:center;gap:10px;min-width:0}',
  '.wh-menuLabelTitle{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.wh-menuLabelMeta{flex:none;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}',
  // 权限 chip（替换原生 PermissionSelect：视觉同款 pill，28px / 圆角 24 / 次要文字色）
  // 隐藏原生 chip：类名来自 dsh-client-ui-conversation 的 PermissionSelect.module.css
  // （.Sh0Q9G_trigger 为其 trigger 根类；DSH 升级若变类名需同步更新）。
  '.Sh0Q9G_trigger{display:none}',
  // 原生 chip 藏匿后，其容器 .modes 仍占位（原生 chip 被 Menu 包装层包裹，
  // 无法用 :has 判空折叠）：本 chip 用自有容器 .wh-permWrap 左移 16px，
  // 抵消空 .modes 的双 gap（16+16=32px → 16px，与原生一致）。plan 激活时
  // .modes 有内容，chip 位于 plan 之后，视觉同样合理。
  '.wh-permWrap{margin-left:-16px}',
  '.wh-permTrigger{min-width:0;max-width:220px;height:28px;color:var(--dsw-alias-label-secondary);cursor:pointer;background:transparent;border:none;border-radius:24px;outline:none;align-items:center;gap:4px;padding:0 4px 0 8px;font-size:13px;font-weight:500;line-height:20px;display:inline-flex}',
  '.wh-permTrigger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
  '.wh-permTrigger:focus-visible{box-shadow:0 0 0 2px var(--dsw-alias-border-l3)}',
  '.wh-permTrigger:disabled{color:var(--dsw-alias-label-dimmed);cursor:default}',
  '.wh-permIcon{flex:none;display:inline-flex}',
  '.wh-permIcon svg{width:14px;height:14px}',
  '.wh-permLabel{text-overflow:ellipsis;white-space:nowrap;min-width:0;overflow:hidden}',
  '.wh-permChevron{display:inline-flex;flex:0 0 auto;color:var(--dsw-alias-label-caption);transition:transform 120ms ease}',
  '.wh-permChevronOpen{transform:rotate(180deg)}',
  // 窄容器下隐藏文字只留图标（对齐原生 @container 规则）
  '@container (width<=460px){.wh-permTrigger:has(.wh-permIcon) .wh-permLabel{display:none}}',
].join('')

const CSS_TAG = `${PLUGIN_ID}/WorkHub.module.css`
if (typeof document !== 'undefined' && document.querySelector(`style[data-plugin-css="${CSS_TAG}"]`) === null) {
  const tag = document.createElement('style')
  tag.dataset.plugin = PLUGIN_ID
  tag.dataset.pluginCss = CSS_TAG
  tag.textContent = CSS
  document.head.appendChild(tag)
}

/** 便捷 React.createElement 别名。 */
const h = React.createElement

/** 拼接条件 className（无 clsx 依赖）。 */
function cx(...parts) {
  return parts.filter(Boolean).join(' ')
}

// ---------------------------------------------------------------------------
// 小部件与状态工具
// ---------------------------------------------------------------------------

/** hostStatuses 单条 → StateDot state（缺失/未知 → done，健康常绿，不出现加载态）。 */
function dotForStatus(status) {
  if (status && status.status === 'unreachable') return 'error'
  return 'done'
}

/**
 * 聚合某 work-hub 涉及主机的连接状态：
 * 全 ok=done（绿）、有 unreachable=warning（黄）、全 unreachable=error（红）；
 * local 主机在 hostStatuses 里恒为 ok；无涉及主机（空 hostIds）或无 statuses
 * 数据 → done（绿，用户语义：无涉及主机 = 健康常绿）。状态灯位永不再出现
 * ongoing 加载动画。
 */
function aggregateHubStatus(statuses, hostIds) {
  if (!statuses || !hostIds || hostIds.length === 0) return { state: 'done' }
  const rows = statuses.filter((s) => hostIds.includes(s.hostId))
  if (rows.length === 0) return { state: 'done' }
  const unreachable = rows.filter((s) => s.status === 'unreachable')
  if (unreachable.length === 0) return { state: 'done' }
  if (unreachable.length === rows.length) return { state: 'error', reason: unreachable[0]?.reason }
  return { state: 'warning', reason: `${unreachable.length}/${rows.length} unreachable` }
}

/**
 * 紧凑相对时间（对齐原生 workspace relativeTime 分桶：
 * now / 5min / 3h / 2d / 4mo / 1y，分钟粒度；unit 名同原生 time.* 词典键）。
 * @param updatedAt - ISO 时间串或 epoch ms；缺失/非法返回 null。
 */
function relativeTime(updatedAt, now) {
  const MIN = 6e4
  const HOUR = 36e5
  const DAY = 864e5
  const at = typeof updatedAt === 'number' ? updatedAt : Date.parse(String(updatedAt))
  if (Number.isNaN(at)) return null
  const diff = Math.max(0, now - at)
  if (diff < MIN) return { unit: 'now', n: 0 }
  if (diff < HOUR) return { unit: 'minutes', n: Math.floor(diff / MIN) }
  if (diff < DAY) return { unit: 'hours', n: Math.floor(diff / HOUR) }
  if (diff < 30 * DAY) return { unit: 'days', n: Math.floor(diff / DAY) }
  if (diff < 365 * DAY) return { unit: 'months', n: Math.floor(diff / (30 * DAY)) }
  return { unit: 'years', n: Math.floor(diff / (365 * DAY)) }
}

/** 相对时间文案（词典 key：sb.time.*，对齐原生 time.now/minutes/hours/days/months/years）。 */
function timeLabel(updatedAt, now, t) {
  const r = relativeTime(updatedAt, now)
  if (r === null) return ''
  return r.unit === 'now' ? t('sb.time.now') : t(`sb.time.${r.unit}`, { n: r.n })
}

// ---------------------------------------------------------------------------
// 设置页（2.2）— 对齐 settings-models 的 section 体系
// ---------------------------------------------------------------------------

/**
 * 凭据选择器：下拉选已有凭据（workhub 约定 {名}_SERVER_KEY/_PSW_CREDENTIAL），
 * 或展开"添加凭据"小表单（凭据名 + 类型 + 口令/密钥文件路径）。
 * props: { credentials, value, onSelect(ref,type), call, refreshCredentials, busy, disabled, t }
 */
function CredentialSelect(props) {
  const { credentials, value, onSelect, call, refreshCredentials, busy, disabled, t } = props
  const [addOpen, setAddOpen] = React.useState(false)
  const [credName, setCredName] = React.useState('')
  const [credType, setCredType] = React.useState('key')
  const [credPassword, setCredPassword] = React.useState('')
  const [credKeyPath, setCredKeyPath] = React.useState('')
  const [credError, setCredError] = React.useState(null)
  const [credBusy, setCredBusy] = React.useState(false)

  const onChange = (ref) => {
    if (ref === '__add') {
      setAddOpen(true)
      return
    }
    setAddOpen(false)
    const cred = credentials.find((c) => c.ref === ref)
    if (onSelect) onSelect(ref, cred ? cred.type : 'key')
  }

  const onSaveCredential = async () => {
    setCredBusy(true)
    setCredError(null)
    try {
      const request = { name: credName.trim(), type: credType }
      if (credType === 'key') request.keyFilePath = credKeyPath.trim()
      else request.password = credPassword
      const res = await call('workhub/addCredential', { request })
      if (!res || res.ok !== true) {
        setCredError((res && res.error && res.error.message) || 'addCredential failed')
        return
      }
      if (typeof refreshCredentials === 'function') await refreshCredentials()
      if (onSelect) onSelect(res.value.ref, credType)
      setAddOpen(false)
      setCredName('')
      setCredPassword('')
      setCredKeyPath('')
    } catch (err) {
      setCredError(err instanceof Error ? err.message : String(err))
    } finally {
      setCredBusy(false)
    }
  }

  const options = credentials.map((c) =>
    h('option', { key: c.ref, value: c.ref }, `${c.name} (${c.type})`),
  )
  // 当前值不在列表（历史/手填 ref）时补一项，避免 select 空白
  if (value && !credentials.some((c) => c.ref === value)) {
    options.unshift(h('option', { key: value, value }, value))
  }
  options.push(h('option', { key: '__add', value: '__add' }, t('hosts.credAdd')))

  return h(
    React.Fragment,
    null,
    h('select', { className: 'wh-editSelect wh-editSelectSm', value: value, disabled: disabled || busy || credBusy, onChange: (e) => onChange(e.target.value) }, options),
    addOpen
      ? h(
          'div',
          { className: 'wh-credAdd' },
          h(
            'div',
            { className: 'wh-editGrid' },
            h(
              'label',
              { className: 'wh-editField' },
              h('span', { className: 'wh-editLabel' }, t('hosts.credName')),
              h(Input, { className: 'wh-editInputMd', placeholder: t('hosts.credName'), value: credName, disabled: credBusy, onChange: (e) => setCredName(e.target.value) }),
            ),
            h(
              'label',
              { className: 'wh-editField' },
              h('span', { className: 'wh-editLabel' }, t('hosts.sshAuthType')),
              h(
                'select',
                { className: 'wh-editSelect wh-editSelectSm', value: credType, disabled: credBusy, onChange: (e) => setCredType(e.target.value) },
                h('option', { value: 'key' }, 'key'),
                h('option', { value: 'password' }, 'password'),
              ),
            ),
            h(
              'label',
              { className: 'wh-editField wh-editFieldFull' },
              h('span', { className: 'wh-editLabel' }, credType === 'key' ? t('hosts.credKeyPath') : t('hosts.credPassword')),
              h(Input, {
                className: 'wh-editInputMd',
                type: credType === 'password' ? 'password' : 'text',
                placeholder: credType === 'key' ? t('hosts.credKeyPath') : t('hosts.credPassword'),
                value: credType === 'key' ? credKeyPath : credPassword,
                disabled: credBusy,
                onChange: (e) => (credType === 'key' ? setCredKeyPath(e.target.value) : setCredPassword(e.target.value)),
              }),
            ),
          ),
          credError ? h('div', { className: 'wh-banner wh-bannerError' }, h('span', null, credError)) : null,
          h(
            'div',
            { className: 'wh-editActions' },
            h(Button, { type: 'button', variant: 'primary', size: 'sm', disabled: credBusy || !credName.trim() || (credType === 'key' ? !credKeyPath.trim() : !credPassword), onClick: onSaveCredential }, t('hosts.credSave')),
            h(Button, { type: 'button', variant: 'ghost', size: 'sm', disabled: credBusy, onClick: () => setAddOpen(false) }, t('hosts.credCancel')),
          ),
        )
      : null,
  )
}

function WorkHubSection(props) {
  const { t, call } = props

  const [view, setView] = React.useState(null)
  const [statuses, setStatuses] = React.useState(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState(null)
  const [notice, setNotice] = React.useState(null)
  const [busy, setBusy] = React.useState(false)

  // 主机表单（"添加主机"展开后使用）
  const [hostName, setHostName] = React.useState('')
  const [hostDescription, setHostDescription] = React.useState('')
  const [hostType, setHostType] = React.useState('local')
  const [sshHost, setSshHost] = React.useState('')
  const [sshPort, setSshPort] = React.useState('22')
  const [sshUsername, setSshUsername] = React.useState('')
  const [sshAuthType, setSshAuthType] = React.useState('key')
  const [sshCredentialRef, setSshCredentialRef] = React.useState('')
  // 主机行展开 / 添加表单 / 删除确认
  const [expandedHostId, setExpandedHostId] = React.useState(null)
  const [addHostOpen, setAddHostOpen] = React.useState(false)
  const [editDesc, setEditDesc] = React.useState('')
  const [editSshHost, setEditSshHost] = React.useState('')
  const [editSshPort, setEditSshPort] = React.useState('22')
  const [editSshUsername, setEditSshUsername] = React.useState('')
  const [editSshAuthType, setEditSshAuthType] = React.useState('key')
  const [editSshCredentialRef, setEditSshCredentialRef] = React.useState('')
  const [credentials, setCredentials] = React.useState([])
  const [deleteHostId, setDeleteHostId] = React.useState(null)
  const [deleteHostAck, setDeleteHostAck] = React.useState(false)

  // work-hub 展开与表单
  const [expandedHubId, setExpandedHubId] = React.useState(null)
  const [renameHubTitle, setRenameHubTitle] = React.useState('')
  const [addHubOpen, setAddHubOpen] = React.useState(false)
  const [hubTitle, setHubTitle] = React.useState('')
  // 展开区内的"添加工作区"内联表单：addWsFor = 当前展开添加表单的 work-hub id
  const [addWsFor, setAddWsFor] = React.useState(null)
  const [wsHostId, setWsHostId] = React.useState('')
  const [wsDir, setWsDir] = React.useState('')
  const [wsPermission, setWsPermission] = React.useState('workspace-write')
  // work-hub 删除确认
  const [deleteHubId, setDeleteHubId] = React.useState(null)
  const [deleteHubAck, setDeleteHubAck] = React.useState(false)

  const refresh = React.useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [all, st, creds] = await Promise.all([
        call('workhub/listAll', {}),
        call('workhub/hostStatuses', {}),
        call('workhub/listCredentials', {}),
      ])
      if (all && all.ok === true) setView(all.value)
      else setError((all && all.error && all.error.message) || 'workhub/listAll failed')
      // hostStatuses 失败静默降级：statuses 保持 null → 聚合状态全部 done（健康常绿）
      if (st && st.ok === true) setStatuses(st.value)
      else setStatuses(null)
      if (creds && creds.ok === true) setCredentials(creds.value.credentials ?? [])
      else setCredentials([])
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [call])

  React.useEffect(() => {
    refresh()
  }, [refresh])

  /** 统一动作：调用 + 提示 + 刷新；返回是否成功。 */
  const run = React.useCallback(
    async (method, args, okText) => {
      setBusy(true)
      setNotice(null)
      setError(null)
      try {
        const res = await call(method, args)
        if (!res || res.ok !== true) {
          setError((res && res.error && res.error.message) || `${method} failed`)
          return false
        }
        setNotice(okText)
        await refresh()
        return true
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
        return false
      } finally {
        setBusy(false)
      }
    },
    [call, refresh],
  )

  const onCreateHost = async () => {
    const request = { name: hostName.trim(), type: hostType }
    if (hostDescription.trim()) request.description = hostDescription.trim()
    if (hostType === 'ssh') {
      request.access = {
        host: sshHost.trim(),
        port: parseInt(sshPort, 10) || 22,
        username: sshUsername.trim(),
        auth: { type: sshAuthType, credentialRef: sshCredentialRef.trim() },
      }
    }
    const ok = await run('workhub/createHost', { request }, t('notice.hostCreated'))
    if (ok) {
      setHostName('')
      setHostDescription('')
      setSshHost('')
      setSshPort('22')
      setSshUsername('')
      setSshCredentialRef('')
      setAddHostOpen(false)
    }
  }

  const onCreateHub = async () => {
    const ok = await run('workhub/createWorkHub', { request: { title: hubTitle.trim() } }, t('notice.hubCreated'))
    if (ok) {
      setHubTitle('')
      setAddHubOpen(false)
    }
  }

  const onAddWorkspace = async () => {
    const ok = await run(
      'workhub/addWorkspace',
      { request: { workHubId: addWsFor, hostId: wsHostId || (hosts[0] ? hosts[0].id : ''), dir: wsDir.trim(), permission: wsPermission } },
      t('notice.workspaceAdded'),
    )
    if (ok) {
      setWsDir('')
      setAddWsFor(null)
    }
  }

  const onRemoveWorkspace = (workspaceId) => run('workhub/removeWorkspace', { request: { workspaceId } }, t('notice.workspaceRemoved'))

  const onSetPermission = (workspaceId, permission) => run('workhub/setWorkspacePermission', { request: { workspaceId, permission } }, t('notice.permissionUpdated'))

  /** 保存主机编辑：description 通用；ssh 额外提交 host/port/username/access（部分更新，实体层合并）。 */
  const onSaveHostDescription = async () => {
    if (!expandedHostId) return
    const patch = { description: editDesc.trim() }
    if (editSshHost !== '' || editSshPort !== '' || editSshUsername !== '' || editSshCredentialRef !== '') {
      patch.host = editSshHost.trim()
      patch.port = parseInt(editSshPort, 10) || undefined
      patch.username = editSshUsername.trim()
      patch.access = { type: editSshAuthType, credentialRef: editSshCredentialRef.trim() }
    }
    const ok = await run('workhub/updateHost', { request: { hostId: expandedHostId, patch } }, t('notice.hostUpdated'))
    if (ok) setExpandedHostId(null)
  }

  /** 展开主机行：编辑区字段预填当前值。 */
  const toggleHost = (host) => {
    const willOpen = expandedHostId !== host.id
    setExpandedHostId(willOpen ? host.id : null)
    if (willOpen) {
      setEditDesc(host.description ?? '')
      const acc = host.access
      setEditSshHost(acc ? acc.host : '')
      setEditSshPort(acc ? String(acc.port ?? 22) : '22')
      setEditSshUsername(acc ? acc.username : '')
      setEditSshAuthType(acc && acc.auth ? acc.auth.type : 'key')
      setEditSshCredentialRef(acc && acc.auth ? acc.auth.credentialRef : '')
    }
  }

  /** 设置页 work-hub 重命名（与侧边栏同一 RPC）。 */
  const onRenameHubSave = async (hubId) => {
    const ok = await run('workhub/renameWorkHub', { request: { workHubId: hubId, title: renameHubTitle.trim() } }, t('notice.hubUpdated'))
    if (ok) setRenameHubTitle('')
  }

  /** 设置页删除 work-hub（确认后删除）。 */
  const onDeleteHubConfirm = async () => {
    if (!deleteHubId) return
    const ok = await run('workhub/deleteWorkHub', { request: { workHubId: deleteHubId } })
    if (ok) {
      setDeleteHubId(null)
      setDeleteHubAck(false)
      if (expandedHubId === deleteHubId) setExpandedHubId(null)
    }
  }

  /** deleteHost：成功 value 为 {ok:true}；被引用时 value 为 {ok:false, reason}，展示 reason。 */
  const onDeleteHostConfirm = async () => {
    if (!deleteHostId) return
    setBusy(true)
    setNotice(null)
    setError(null)
    try {
      const res = await call('workhub/deleteHost', { request: { hostId: deleteHostId } })
      if (!res || res.ok !== true) {
        setError((res && res.error && res.error.message) || 'workhub/deleteHost failed')
        return
      }
      const value = res.value
      if (value && value.ok === false) {
        setError(value.reason || t('notice.hostDeleteRefused'))
        return
      }
      setNotice(t('notice.hostDeleted'))
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
      setDeleteHostId(null)
      setDeleteHostAck(false)
    }
  }

  const hosts = view ? view.hosts : []
  const workhubs = view ? view.workhubs : []
  const workspaces = view ? view.workspaces : []

  const hostNameOf = (hostId) => {
    const host = hosts.find((candidate) => candidate.id === hostId)
    return host ? `${host.name} (${host.type})` : hostId
  }
  const statusOf = (hostId) => {
    const row = statuses ? statuses.find((s) => s.hostId === hostId) : void 0
    return dotForStatus(row)
  }

  // ---- ① 主机管理（对齐 settings-models：极简行 → 单击行展开编辑区）----
  const hostRow = (host) => {
    const ssh = host.type === 'ssh' && host.access
    const open = expandedHostId === host.id
    return h(
      'li',
      { key: host.id, className: 'wh-rowCard', title: t('section.expandHint') },
      h(
        DisclosureRow,
        {
          icon: h(StateDot, { state: statusOf(host.id) }),
          title: h(
            'span',
            { className: 'wh-hostTitle' },
            h('span', { className: 'wh-rowName' }, host.name),
            h('span', { className: 'wh-rowTag' }, host.type),
          ),
          open,
          expandable: true,
          expandOnRowClick: true,
          onToggle: () => toggleHost(host),
        },
        h(
          'div',
          { className: 'wh-hostBody' },
          // 编辑区（对齐 settings-models 编辑表单：左上小字标签 + 下方输入框）
          h(
            'div',
            { className: 'wh-editCol' },
            h(
              'label',
              { className: 'wh-editField' },
              h('span', { className: 'wh-editLabel' }, t('hosts.desc')),
              h(Input, {
                className: 'wh-editInput',
                autoFocus: true,
                placeholder: t('hosts.descPlaceholder'),
                value: editDesc,
                disabled: busy,
                onChange: (event) => setEditDesc(event.target.value),
                onKeyDown: (event) => {
                  if (event.key === 'Enter') onSaveHostDescription()
                  if (event.key === 'Escape') setExpandedHostId(null)
                },
              }),
            ),
            ssh
              ? h(
                  'div',
                  { className: 'wh-editGrid' },
                  h(
                    'label',
                    { className: 'wh-editField' },
                    h('span', { className: 'wh-editLabel' }, t('hosts.sshHost')),
                    h(Input, { className: 'wh-editInput', value: editSshHost, disabled: busy, onChange: (event) => setEditSshHost(event.target.value) }),
                  ),
                  h(
                    'label',
                    { className: 'wh-editField' },
                    h('span', { className: 'wh-editLabel' }, t('hosts.sshPort')),
                    h(Input, { className: 'wh-editInputSm', value: editSshPort, disabled: busy, onChange: (event) => setEditSshPort(event.target.value) }),
                  ),
                  h(
                    'label',
                    { className: 'wh-editField' },
                    h('span', { className: 'wh-editLabel' }, t('hosts.sshUsername')),
                    h(Input, { className: 'wh-editInputMd', value: editSshUsername, disabled: busy, onChange: (event) => setEditSshUsername(event.target.value) }),
                  ),
                  h(
                    'label',
                    { className: 'wh-editField wh-editFieldFull' },
                    h('span', { className: 'wh-editLabel' }, t('hosts.cred')),
                    h(CredentialSelect, {
                      credentials,
                      value: editSshCredentialRef,
                      onSelect: (ref, type) => {
                        setEditSshCredentialRef(ref)
                        setEditSshAuthType(type)
                      },
                      call,
                      refreshCredentials: refresh,
                      busy,
                      disabled: busy,
                      t,
                    }),
                  ),
                )
              : null,
            h(
              'div',
              { className: 'wh-editActions' },
              h(Button, { type: 'button', variant: 'primary', size: 'sm', disabled: busy, onClick: onSaveHostDescription }, t('hosts.editSave')),
              h(Button, { type: 'button', variant: 'ghost', size: 'sm', disabled: busy, onClick: () => setExpandedHostId(null) }, t('hosts.editCancel')),
            ),
          ),
          // 删除
          h(
            'div',
            { className: 'wh-formRow' },
            h(
              Button,
              {
                type: 'button',
                variant: 'ghost',
                size: 'sm',
                className: 'wh-dangerBtn',
                disabled: busy || host.type === 'local',
                title: host.type === 'local' ? t('hosts.deleteLocalDisabled') : void 0,
                onClick: () => {
                  setDeleteHostId(host.id)
                  setDeleteHostAck(false)
                },
              },
              t('hosts.delete'),
            ),
          ),
        ),
      ),
    )
  }

  const hostsCard = h(
    'section',
    null,
    h('div', { className: 'wh-groupTitle' }, h('h3', null, t('hosts.title')), h('span', null, String(hosts.length))),
    h('ul', { className: 'wh-rows' }, hosts.length === 0 ? h('li', { className: 'wh-empty' }, t('hosts.empty')) : hosts.map(hostRow)),
    // "添加主机"按钮 → 展开添加表单（不常显，对齐 settings-models addButton/addCard）
    addHostOpen
      ? h(
          'div',
          { className: 'wh-addCard' },
          h(
            'div',
            { className: 'wh-editCol' },
            // 逐字段：左上小字标签 + 下方输入框（与编辑布局一致；统一 grid/间距）
            h(
              'label',
              { className: 'wh-editField' },
              h('span', { className: 'wh-editLabel' }, t('hosts.name')),
              h(Input, { className: 'wh-editInput', placeholder: t('hosts.namePlaceholder'), value: hostName, disabled: busy, onChange: (event) => setHostName(event.target.value) }),
            ),
            h(
              'label',
              { className: 'wh-editField' },
              h('span', { className: 'wh-editLabel' }, t('hosts.type')),
              h(
                'select',
                { className: 'wh-editSelect', value: hostType, disabled: busy, onChange: (event) => setHostType(event.target.value) },
                h('option', { value: 'local' }, 'local'),
                h('option', { value: 'ssh' }, 'ssh'),
              ),
            ),
            h(
              'label',
              { className: 'wh-editField' },
              h('span', { className: 'wh-editLabel' }, t('hosts.desc')),
              h(Input, { className: 'wh-editInput', placeholder: t('hosts.descPlaceholder'), value: hostDescription, disabled: busy, onChange: (event) => setHostDescription(event.target.value) }),
            ),
            hostType === 'ssh'
              ? h(
                  'div',
                  { className: 'wh-editGrid' },
                  h(
                    'label',
                    { className: 'wh-editField' },
                    h('span', { className: 'wh-editLabel' }, t('hosts.sshHost')),
                    h(Input, { className: 'wh-editInput', placeholder: t('hosts.sshHost'), value: sshHost, disabled: busy, onChange: (event) => setSshHost(event.target.value) }),
                  ),
                  h(
                    'label',
                    { className: 'wh-editField' },
                    h('span', { className: 'wh-editLabel' }, t('hosts.sshPort')),
                    h(Input, { className: 'wh-editInputSm', placeholder: t('hosts.sshPort'), value: sshPort, disabled: busy, onChange: (event) => setSshPort(event.target.value) }),
                  ),
                  h(
                    'label',
                    { className: 'wh-editField' },
                    h('span', { className: 'wh-editLabel' }, t('hosts.sshUsername')),
                    h(Input, { className: 'wh-editInputMd', placeholder: t('hosts.sshUsername'), value: sshUsername, disabled: busy, onChange: (event) => setSshUsername(event.target.value) }),
                  ),
                  h(
                    'label',
                    { className: 'wh-editField wh-editFieldFull' },
                    h('span', { className: 'wh-editLabel' }, t('hosts.cred')),
                    h(CredentialSelect, {
                      credentials,
                      value: sshCredentialRef,
                      onSelect: (ref, type) => {
                        setSshCredentialRef(ref)
                        setSshAuthType(type)
                      },
                      call,
                      refreshCredentials: refresh,
                      busy,
                      disabled: busy,
                      t,
                    }),
                  ),
                )
              : null,
            h(
              'div',
              { className: 'wh-editActions' },
              h(
                Button,
                {
                  type: 'button',
                  variant: 'primary',
                  size: 'sm',
                  disabled: busy || !hostName.trim() || (hostType === 'ssh' && (!sshHost.trim() || !sshUsername.trim() || !sshCredentialRef.trim())),
                  onClick: onCreateHost,
                },
                t('hosts.create'),
              ),
              h(Button, { type: 'button', variant: 'ghost', size: 'sm', disabled: busy, onClick: () => setAddHostOpen(false) }, t('hosts.editCancel')),
            ),
          ),
        )
      : h(Button, { type: 'button', className: 'wh-addBtn', disabled: busy, icon: h(IconPlusOutline16, { size: 14 }), onClick: () => setAddHostOpen(true) }, t('hosts.add')),
  )

  // ---- ② work-hub 管理（对齐 settings-models：极简行 → 单击行展开编辑区）----
  const hubRow = (hub) => {
    const hubWorkspaces = workspaces.filter((ws) => ws.workHubId === hub.id)
    const agg = aggregateHubStatus(statuses, hubWorkspaces.map((ws) => ws.hostId))
    return h(
      'li',
      { key: hub.id, className: 'wh-rowCard', title: t('section.expandHint') },
      h(
        DisclosureRow,
        {
          icon: h(StateDot, { state: agg.state }),
          title: h('span', { className: 'wh-rowName' }, hub.title),
          open: expandedHubId === hub.id,
          expandable: true,
          expandOnRowClick: true,
          onToggle: () => {
            const willOpen = expandedHubId !== hub.id
            setExpandedHubId(willOpen ? hub.id : null)
            if (willOpen) setRenameHubTitle(hub.title)
          },
        },
        h(
          'div',
          { className: 'wh-hubBody' },
          // 重命名：输入框 + 按钮同一行（与下方工作区保留间距）
          h(
            'div',
            { className: 'wh-inlineForm' },
            h(
              'div',
              { className: 'wh-field' },
              h(Input, {
                className: 'wh-editInput',
                autoFocus: true,
                placeholder: t('hubs.renamePlaceholder'),
                value: renameHubTitle,
                disabled: busy,
                onChange: (event) => setRenameHubTitle(event.target.value),
                onKeyDown: (event) => {
                  if (event.key === 'Enter') onRenameHubSave(hub.id)
                },
              }),
            ),
            h(Button, { type: 'button', variant: 'primary', size: 'sm', disabled: busy || !renameHubTitle.trim(), onClick: () => onRenameHubSave(hub.id) }, t('hubs.rename')),
          ),
          // 工作区列表（目录 ellipsis / 主机 ellipsis / 权限下拉 / 移除）
          hubWorkspaces.length === 0
            ? h('p', { className: 'wh-empty' }, t('hubs.noWorkspace'))
            : hubWorkspaces.map((ws) =>
                h(
                  'div',
                  { key: ws.id, className: 'wh-wsRowS' },
                  h('code', { className: 'wh-wsDir', title: ws.dir }, ws.dir.length > 34 ? '…' + ws.dir.slice(-33) : ws.dir),
                  h('span', { className: 'wh-wsHost' }, hostNameOf(ws.hostId)),
                  h(
                    'select',
                    {
                      className: 'wh-selectSm',
                      value: ws.permission,
                      disabled: busy,
                      title: t('workspaces.permission'),
                      onChange: (event) => onSetPermission(ws.id, event.target.value),
                    },
                    PERMISSIONS.map((permission) => h('option', { key: permission, value: permission }, permission)),
                  ),
                  h(Button, { type: 'button', variant: 'ghost', size: 'sm', className: 'wh-dangerBtn', disabled: busy, onClick: () => onRemoveWorkspace(ws.id) }, t('workspaces.remove')),
                ),
              ),
          // 添加工作区：按钮点击展开内联表单（workHubId 下拉预置为本 hub，仍可改）
          addWsFor === hub.id
            ? h(
                'div',
                { className: 'wh-addCard' },
                h(
                  'div',
                  { className: 'wh-editGrid' },
                  h(
                    'div',
                    { className: 'wh-editField' },
                    h('label', { className: 'wh-editLabel' }, t('workspaces.host')),
                    h(
                      'select',
                      { className: 'wh-editSelect', value: wsHostId || (hosts[0] ? hosts[0].id : ''), disabled: busy, onChange: (event) => setWsHostId(event.target.value) },
                      hosts.map((ht) => h('option', { key: ht.id, value: ht.id }, ht.name)),
                    ),
                  ),
                  h(
                    'div',
                    { className: 'wh-editField' },
                    h('label', { className: 'wh-editLabel' }, t('workspaces.permission')),
                    h(
                      'select',
                      { className: 'wh-editSelect', value: wsPermission, disabled: busy, onChange: (event) => setWsPermission(event.target.value) },
                      PERMISSIONS.map((permission) => h('option', { key: permission, value: permission }, permission)),
                    ),
                  ),
                  h(
                    'div',
                    { className: 'wh-editField wh-editFieldFull' },
                    h('label', { className: 'wh-editLabel' }, t('workspaces.dir')),
                    h(Input, { className: 'wh-editInput', placeholder: t('workspaces.dirPlaceholder'), value: wsDir, disabled: busy, onChange: (event) => setWsDir(event.target.value) }),
                  ),
                ),
                h(
                  'div',
                  { className: 'wh-editActions' },
                  h(Button, { type: 'button', variant: 'primary', size: 'sm', disabled: busy || !wsDir.trim(), onClick: onAddWorkspace }, t('workspaces.add')),
                  h(Button, { type: 'button', variant: 'ghost', size: 'sm', disabled: busy, onClick: () => { setAddWsFor(null); setWsDir(''); setWsHostId('') } }, t('workspaces.addCancel')),
                ),
              )
            : h(
                Button,
                {
                  type: 'button',
                  className: 'wh-addModelBtn',
                  disabled: busy,
                  icon: h(IconPlusOutline16, { size: 12 }),
                  onClick: () => {
                    setWsHostId(hosts[0] ? hosts[0].id : '')
                    setWsDir('')
                    setWsPermission('workspace-write')
                    setAddWsFor(hub.id)
                  },
                },
                t('workspaces.add'),
              ),
          // 删除 work-hub（上方分割线与工作区隔开）
          h(
            'div',
            { className: 'wh-formRow wh-delDivider' },
            h(
              Button,
              {
                type: 'button',
                variant: 'ghost',
                size: 'sm',
                className: 'wh-dangerBtn',
                disabled: busy,
                onClick: () => {
                  setDeleteHubId(hub.id)
                  setDeleteHubAck(false)
                },
              },
              t('hubs.deleteHub'),
            ),
          ),
        ),
      ),
    )
  }

  const hubsCard = h(
    'section',
    null,
    h('div', { className: 'wh-groupTitle' }, h('h3', null, t('hubs.title')), h('span', null, String(workhubs.length))),
    h('ul', { className: 'wh-rows' }, workhubs.length === 0 ? h('li', { className: 'wh-empty' }, t('hubs.empty')) : workhubs.map(hubRow)),
    // "添加 work-hub"按钮 → 展开添加表单（不常显）
    addHubOpen
      ? h(
          'div',
          { className: 'wh-addCard' },
          h(
            'div',
            { className: 'wh-formRow' },
            h('div', { className: 'wh-field' }, h(Input, { className: 'wh-editInput', placeholder: t('hubs.titlePlaceholder'), value: hubTitle, disabled: busy, onChange: (event) => setHubTitle(event.target.value), onKeyDown: (event) => { if (event.key === 'Enter') onCreateHub() } })),
            h(Button, { type: 'button', variant: 'primary', size: 'sm', disabled: busy || !hubTitle.trim(), onClick: onCreateHub }, t('hubs.create')),
            h(Button, { type: 'button', variant: 'ghost', size: 'sm', disabled: busy, onClick: () => setAddHubOpen(false) }, t('workspaces.addCancel')),
          ),
        )
      : h(Button, { type: 'button', className: 'wh-addBtn', disabled: busy, icon: h(IconPlusOutline16, { size: 14 }), onClick: () => setAddHubOpen(true) }, t('hubs.add')),
  )

  const banner =
    error !== null
      ? h('div', { className: 'wh-banner wh-bannerError', role: 'status' }, h(StateDot, { state: 'error' }), h('span', null, error))
      : notice !== null
        ? h('div', { className: 'wh-banner wh-bannerNotice', role: 'status' }, h(StateDot, { state: 'done' }), h('span', null, notice))
        : null

  // 引导已移除：插件 apply 时自动创建默认本机主机并迁移既有 workspace，
  // 设置页无需再引导"添加主机"。

  return h(
    'div',
    { className: 'wh-section' },
    h(
      'div',
      { className: 'wh-sectionHead' },
      h(
        'div',
        { className: 'wh-sectionHeadText' },
        h('h1', { className: 'wh-sectionTitle' }, t('section.title')),
        h('p', { className: 'wh-sectionIntro' }, t('section.desc')),
      ),
      h(Button, { type: 'button', variant: 'ghost', size: 'sm', disabled: busy || loading, icon: h(IconRefreshOutline16, { size: 14 }), onClick: refresh }, t('refresh')),
    ),
    banner,
    loading ? h('div', { className: 'wh-empty' }, t('loading')) : null,
    hostsCard,
    hubsCard,
    h(RiskConfirmation, {
      open: deleteHostId !== null,
      title: t('hosts.deleteConfirm'),
      description: t('hosts.deleteDesc'),
      acknowledgeLabel: t('hosts.deleteAck'),
      cancelLabel: t('hosts.deleteCancel'),
      confirmLabel: t('hosts.delete'),
      acknowledged: deleteHostAck,
      disabled: busy,
      onAcknowledgedChange: setDeleteHostAck,
      onCancel: () => {
        setDeleteHostId(null)
        setDeleteHostAck(false)
      },
      onConfirm: onDeleteHostConfirm,
    }),
    h(RiskConfirmation, {
      open: deleteHubId !== null,
      title: t('sb.delete.title'),
      description: t('sb.delete.desc'),
      acknowledgeLabel: t('sb.delete.ack'),
      cancelLabel: t('sb.delete.cancel'),
      confirmLabel: t('sb.delete.confirm'),
      acknowledged: deleteHubAck,
      disabled: busy,
      onAcknowledgedChange: setDeleteHubAck,
      onCancel: () => {
        setDeleteHubId(null)
        setDeleteHubAck(false)
      },
      onConfirm: onDeleteHubConfirm,
    }),
  )
}

// ---------------------------------------------------------------------------
// 侧边栏 work-hub 浏览器（2.1，替换 sidebar.workspaces，work-hub 主视角）
// ---------------------------------------------------------------------------

/**
 * hero（空白会话页）的 work-hub 选择器：替换 conversation.hero.workspace。
 * 对齐原生 WorkspacePicker：portal Menu 锚定 conversation 根提供的 chip
 * （anchorRef + getAnchorRect），列表项 = 状态灯 + 标题 + meta。
 * 点击某 work-hub → 锚定本地工作区 → 新开会话（归属由 host 端按 cwd 自动推导）。
 */
function WorkHubHeroPicker(props) {
  const { t, call, startSession, openSession, open: pickerOpen, anchorRef, onClose } = props
  const [view, setView] = React.useState(null)
  const [statuses, setStatuses] = React.useState(null)
  const [error, setError] = React.useState(null)

  const refresh = React.useCallback(async () => {
    setError(null)
    try {
      const [all, st] = await Promise.all([call('workhub/listAll', {}), call('workhub/hostStatuses', {})])
      if (all && all.ok === true) setView(all.value)
      else setError((all && all.error && all.error.message) || 'listAll failed')
      if (st && st.ok === true) setStatuses(st.value)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [call])

  React.useEffect(() => {
    refresh()
  }, [refresh])

  if (!pickerOpen) return null

  const workhubs = view ? view.workhubs : []
  const workspaces = view ? view.workspaces : []
  const settled = view !== null
  const empty = settled && workhubs.length === 0

  const onPickHub = async (hub) => {
    setError(null)
    try {
      const res = await call('workhub/sessionAnchor', { request: { workHubId: hub.id } })
      if (!res || res.ok !== true) {
        setError((res && res.error && res.error.message) || t('sb.newSessionFail'))
        return
      }
      const value = res.value
      if (typeof value.sessionId === 'string') {
        // 复用空会话：直接打开该会话
        if (typeof openSession === 'function') {
          openSession(value.sessionId)
          if (typeof onClose === 'function') onClose()
        } else {
          setError(t('sb.newSessionFail'))
        }
      } else if (typeof startSession === 'function') {
        startSession(value.workspaceId)
        if (typeof onClose === 'function') onClose()
      } else {
        setError(t('sb.newSessionFail'))
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const items = workhubs.map((hub) => {
    const hubWorkspaces = workspaces.filter((ws) => ws.workHubId === hub.id)
    const agg = aggregateHubStatus(statuses, hubWorkspaces.map((ws) => ws.hostId))
    return {
      id: hub.id,
      icon: h(StateDot, { state: agg.state }),
      label: h(
        'span',
        { className: 'wh-menuLabel' },
        h('span', { className: 'wh-menuLabelTitle' }, hub.title),
        h('span', { className: 'wh-menuLabelMeta' }, t('hero.meta', { n: hubWorkspaces.length, m: hub.sessions.length })),
      ),
    }
  })

  return h(
    'div',
    null,
    h(Menu, {
      open: pickerOpen && settled && !empty,
      anchor: null,
      portal: true,
      align: 'start',
      items,
      getAnchorRect: () => (anchorRef && anchorRef.current ? anchorRef.current.getBoundingClientRect() : null),
      onSelect: (id) => {
        const hub = workhubs.find((candidate) => candidate.id === id)
        if (hub) onPickHub(hub)
      },
      onClose: () => {
        if (typeof onClose === 'function') onClose()
      },
    }),
    error !== null
      ? h('div', { className: 'wh-heroStatus wh-heroError', role: 'status' }, error)
      : !settled
        ? h('div', { className: 'wh-heroStatus', role: 'status' }, t('loading'))
        : empty
          ? h('div', { className: 'wh-heroStatus' }, t('hero.empty'))
          : null,
  )
}

function WorkHubBrowser(props) {
  const { useSessions, t, call, open, startSession, wide, expandSidebar, renameSession, archiveSession } = props
  const sessionId = useSessions((state) => (state ? state.current : void 0))
  // 会话标题：原生 sessionTitle 快照（byId），用于侧边栏显示会话名而非 sessionId
  const sessionsById = useSessions((state) => (state && state.byId ? state.byId : {}))

  const [view, setView] = React.useState(null)
  const [statuses, setStatuses] = React.useState(null)
  const [loading, setLoading] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState(null)
  // 每个 work-hub 的展开区域：{ [hubId]: { sessions?: bool, workspaces?: bool } }
  const [openAreas, setOpenAreas] = React.useState({})
  const [menuHubId, setMenuHubId] = React.useState(null)
  const [renameHubId, setRenameHubId] = React.useState(null)
  const [renameTitle, setRenameTitle] = React.useState('')
  const [confirmHub, setConfirmHub] = React.useState(null) // { hubId, ack }
  // 会话项操作：hover 三点菜单 / 内联重命名
  const [menuSessionId, setMenuSessionId] = React.useState(null)
  const [renameSessionId, setRenameSessionId] = React.useState(null)
  const [renameSessionTitle, setRenameSessionTitle] = React.useState('')

  const refresh = React.useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [all, st] = await Promise.all([call('workhub/listAll', {}), call('workhub/hostStatuses', {})])
      if (all && all.ok === true) setView(all.value)
      else setError((all && all.error && all.error.message) || 'listAll failed')
      if (st && st.ok === true) setStatuses(st.value)
      else setStatuses(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [call])

  React.useEffect(() => {
    refresh()
  }, [refresh])

  const run = React.useCallback(
    async (method, args) => {
      setBusy(true)
      setError(null)
      try {
        const res = await call(method, args)
        if (!res || res.ok !== true) {
          setError((res && res.error && res.error.message) || method + ' failed')
          return false
        }
        await refresh()
        return true
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
        return false
      } finally {
        setBusy(false)
      }
    },
    [call, refresh],
  )

  const workhubs = view ? view.workhubs : []
  const workspaces = view ? view.workspaces : []
  // active：当前会话所属 work-hub（由各 hub.sessions 索引推导，不再用绑定）
  const activeHubId = workhubs.find((hub) => hub.sessions.some((entry) => entry.sessionId === sessionId))?.id

  // 原生行为：含当前会话的分组默认展开（仅当该组从未被手动切换过；
  // 对齐 WorkspaceBrowser 的 `Object.hasOwn(groupExpansion, currentGroup)` 守卫）
  React.useEffect(() => {
    if (activeHubId && openAreas[activeHubId] === undefined) {
      setOpenAreas((a) => ({ ...a, [activeHubId]: { sessions: true } }))
    }
  }, [activeHubId])

  /** 会话标题：有标题用标题，否则（未命名会话）显示「新会话」，不再裸显 sessionId。 */
  const sessionTitleOf = (entry) => {
    const s = sessionsById[entry.sessionId]
    if (s && typeof s.title === 'string' && s.title !== '') return s.title
    if (entry.title && typeof entry.title === 'string' && entry.title !== '') return entry.title
    return t('sb.newSession')
  }
  /** 真实 running 状态：useSessions 快照 byId 的 running 位（源码依据见 buildListSnapshot/projectList）。 */
  const sessionRunningOf = (entry) => {
    const s = sessionsById[entry.sessionId]
    return !!(s && s.running)
  }
  // 右侧 meta 仅相对时间（分钟粒度，对齐原生 timeLabel；不再显示消息条数）
  const sessionTimeOf = (entry) => (entry.lastActiveAt ? timeLabel(entry.lastActiveAt, Date.now(), t) : '')

  const toggleSessions = (hubId) => setOpenAreas((a) => ({ ...a, [hubId]: { ...(a[hubId] ?? {}), sessions: !(a[hubId]?.sessions) } }))

  /** 打开会话：归属由 host 端 sessions 索引自动反映，无需任何显式绑定。 */
  const onOpenSession = (sid) => open(sid)

  /** 会话重命名：原生注入 renameSession（ctx.sessions.binding(sid)?.session.rename），Enter 保存/Escape 取消。 */
  const onSessionRenameSave = async () => {
    if (!renameSessionId) return
    setBusy(true)
    setError(null)
    try {
      await renameSession(renameSessionId, renameSessionTitle.trim())
      setRenameSessionId(null)
      setRenameSessionTitle('')
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  /** 会话归档：原生注入 archiveSession（ctx.workspaces.archiveSession），无硬删除。 */
  const onSessionArchive = async (sid) => {
    setBusy(true)
    setError(null)
    try {
      await archiveSession(sid)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  /** 空会话删除：Remote deleteEmptySession（仅 messageCount===0 可删；从 work-hub 索引移除）。 */
  const onSessionDelete = async (sid) => {
    setBusy(true)
    setError(null)
    try {
      const res = await call('workhub/deleteEmptySession', { request: { sessionId: sid } })
      if (!res || res.ok !== true) {
        setError((res && res.error && res.error.message) || t('sb.session.deleteFail'))
        return
      }
      const value = res.value
      if (value && value.removed === false) {
        setError(value.reason || t('sb.session.deleteFail'))
        return
      }
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  /**
   * 打开设置面板并尝试定位 Work Hub section（顶部加号）。
   *
   * 调研结论（@deepseek-ai/dsh-client-ui-settings-general/lib/client.js）：
   * SettingsRoot 的面板 open 态与 activeId 都是组件内 useState（L178-190）；
   * 触发按钮 onClick 仅 setOpen(true)（L209-213）；openSection(id) 只作为渲染
   * props 注入 settings.onboarding 槽（L226），settings-section 各行 label 只是
   * slots 注册数据。dsh-client-runtime 无任何 settings 面板服务/事件，
   * layout 服务仅 toggleSidebar/openDetails/closeDetails（dsh-client-ui-layout
   * LayoutController），settingsScope 服务只读写命名空间值（dsh-client-ui-settings
   * SettingsScopeController）。即不存在"打开设置面板 / 定位 section"的公开 client API。
   *
   * 故退化为模拟用户点击（DOM 锚点均来自真实源码、稳定）：
   * ① 从本组件根（.wh-sbRoot）向上找第一个含 dialog 触发器按钮的祖先 —— 设置
   *    trigger 渲染在 sidebar.settings 槽（侧边栏脚部），带稳定属性
   *    aria-haspopup="dialog"（SettingsRoot render trigger 时固定）→ click 开面板；
   * ② 面板挂载后（[role="dialog"]），按导航项文本精确匹配 section.label（'Work Hub'）
   *    点击定位；React 异步挂载，轮询最多 2s，找不到则静默降级 —— 面板已打开，
   *    用户手动点 Work Hub 项即可。
   */
  const openHubSettings = () => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return
    const rootEl = document.querySelector('.wh-sbRoot')
    if (!rootEl) return
    let trigger = null
    let node = rootEl
    while (node && node !== document.body) {
      trigger = node.querySelector('button[aria-haspopup="dialog"]')
      if (trigger) break
      node = node.parentElement
    }
    if (trigger) trigger.click()
    const label = t('section.label')
    let attempts = 0
    const step = () => {
      const dialog = document.querySelector('[role="dialog"]')
      if (dialog) {
        const cell = Array.from(dialog.querySelectorAll('button')).find((b) => (b.textContent || '').trim() === label)
        if (cell) {
          cell.click()
          return
        }
      }
      if (++attempts < 20) window.setTimeout(step, 100)
    }
    window.setTimeout(step, 50)
  }

  const onRenameSave = async () => {
    if (!renameHubId) return
    const ok = await run('workhub/renameWorkHub', { request: { workHubId: renameHubId, title: renameTitle.trim() } })
    if (ok) {
      setRenameHubId(null)
      setRenameTitle('')
    }
  }

  const onDeleteConfirm = async () => {
    if (!confirmHub) return
    const ok = await run('workhub/deleteWorkHub', { request: { workHubId: confirmHub.hubId } })
    if (ok) setConfirmHub(null)
  }

  /**
   * 加号新开会话：sessionAnchor 返回 { sessionId }（复用空会话）→ 直接 open(sessionId)；
   * 返回 { workspaceId, dir } → workspaces.startSession（归属由 host 自动）。
   */
  const onNewSession = async (hubId) => {
    setBusy(true)
    setError(null)
    try {
      const res = await call('workhub/sessionAnchor', { request: { workHubId: hubId } })
      if (!res || res.ok !== true) {
        setError((res && res.error && res.error.message) || t('sb.newSessionFail'))
        return
      }
      const value = res.value
      if (typeof value.sessionId === 'string') {
        if (typeof open === 'function') open(value.sessionId)
        else setError(t('sb.newSessionFail'))
      } else if (typeof startSession === 'function') {
        startSession(value.workspaceId)
      } else {
        setError(t('sb.newSessionFail'))
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  /** 三点菜单选择。 */
  const onMenuSelect = (hub, id) => {
    setMenuHubId(null)
    if (id === 'rename') {
      setRenameTitle(hub.title)
      setRenameHubId(hub.id)
      setOpenAreas((a) => ({ ...a, [hub.id]: { ...(a[hub.id] ?? {}), sessions: true } }))
    } else if (id === 'delete') {
      setConfirmHub({ hubId: hub.id, ack: false })
    }
  }

  /** 该 work-hub 的聚合状态 + 提示文案。 */
  const hubStateOf = (hub) => {
    const hubWorkspaces = workspaces.filter((ws) => ws.workHubId === hub.id)
    const agg = aggregateHubStatus(statuses, hubWorkspaces.map((ws) => ws.hostId))
    const title =
      agg.state === 'done' ? t('sb.status.allOk') : agg.state === 'warning' ? t('sb.status.someDown') : agg.state === 'error' ? t('sb.status.allDown') : t('sb.status.unknown')
    return { state: agg.state, title }
  }

  // rail（折叠态）：对齐原生 rail 的 36px 图标按钮列
  if (!wide) {
    return h(
      'div',
      { className: 'wh-rail' },
      h(
        Tooltip,
        { label: t('sb.title'), side: 'bottom', delayMs: 500 },
        h(
          'button',
          { type: 'button', className: 'wh-iconBtn wh-iconBtnRail', 'aria-label': t('sb.title'), onClick: expandSidebar },
          h(IconGlobeOutline14, { size: 18 }),
        ),
      ),
    )
  }

  // wide（完整浏览）：结构同构原生 WorkspaceBrowser
  const hubItems = workhubs.map((hub) => {
    const hubWorkspaces = workspaces.filter((ws) => ws.workHubId === hub.id)
    const sessionsOpen = !!(openAreas[hub.id] ?? {}).sessions
    const st = hubStateOf(hub)
    const active = hub.id === activeHubId
    const menuOpen = menuHubId === hub.id
    return h(
      'div',
      { key: hub.id, className: 'wh-sbGroup' },
      // 头行（对齐原生 projectRow：状态灯槽 + hover chevron + 标题/meta + hover 操作区）
      h(
        'div',
        {
          className: cx('wh-projectRow', active && 'wh-active', menuOpen && 'wh-menuOpen'),
          role: 'treeitem',
          'aria-expanded': sessionsOpen,
          onClick: () => toggleSessions(hub.id),
        },
        h('span', { className: 'wh-rowSlot wh-statusSlot', title: st.title }, h(StateDot, { state: st.state })),
        h('span', { className: 'wh-rowSlot wh-chevron' }, h(IconTriangleRightFill14, { className: cx('wh-arrow', sessionsOpen && 'wh-arrowOpen') })),
        h(
          'span',
          { className: 'wh-projectText' },
          h('span', { className: 'wh-title' }, hub.title),
          h('span', { className: 'wh-meta' }, t('sb.hubMeta', { ws: hubWorkspaces.length, ss: hub.sessions.length })),
        ),
        h(
          'span',
          { className: 'wh-sbRowActions' },
          h(Menu, {
            open: menuOpen,
            anchor: h(
              'button',
              {
                type: 'button',
                className: 'wh-iconBtn',
                title: t('sb.menu'),
                'aria-label': t('sb.menu'),
                onClick: (e) => {
                  e.stopPropagation()
                  setMenuHubId(menuOpen ? null : hub.id)
                },
              },
              h(IconEllipsisOutline16, {}),
            ),
            portal: true,
            align: 'end',
            closeOnPointerLeave: true,
            items: [
              { id: 'rename', label: t('sb.menu.rename'), icon: h(IconEditOutline16, {}) },
              { type: 'separator', id: 'sep' },
              { id: 'delete', label: t('sb.menu.delete'), icon: h(IconTrashOutline16, {}), danger: true },
            ],
            onSelect: (id) => onMenuSelect(hub, id),
            onClose: () => setMenuHubId(null),
          }),
          h(
            'button',
            {
              type: 'button',
              className: 'wh-iconBtn',
              title: t('sb.session.start'),
              'aria-label': t('sb.session.start'),
              disabled: busy,
              onClick: (e) => {
                e.stopPropagation()
                onNewSession(hub.id)
              },
            },
            h(IconPlusOutline16, {}),
          ),
        ),
      ),
      // 展开区：重命名内联 / 会话列表
      sessionsOpen
        ? h(
            'div',
            { className: 'wh-sbBody' },
            // 重命名内联表单
            renameHubId === hub.id
              ? h(
                  'div',
                  { className: 'wh-inlineForm' },
                  h(
                    'div',
                    { className: 'wh-field' },
                    h(Input, {
                      autoFocus: true,
                      placeholder: t('sb.renamePlaceholder'),
                      value: renameTitle,
                      disabled: busy,
                      onChange: (event) => setRenameTitle(event.target.value),
                      onKeyDown: (event) => {
                        if (event.key === 'Enter') onRenameSave()
                        if (event.key === 'Escape') {
                          setRenameHubId(null)
                          setRenameTitle('')
                        }
                      },
                    }),
                  ),
                  h(Button, { type: 'button', variant: 'primary', size: 'sm', disabled: busy || !renameTitle.trim(), onClick: onRenameSave }, t('sb.renameSave')),
                  h(Button, { type: 'button', variant: 'ghost', size: 'sm', disabled: busy, onClick: () => { setRenameHubId(null); setRenameTitle('') } }, t('sb.renameCancel')),
                )
              : null,
            // 会话列表（对齐原生 sessionRow：标题 + 右侧时间/进行中灯 + hover 三点菜单；无分组标题）
            sessionsOpen
              ? h(
                  'div',
                  { className: 'wh-sbSection' },
                  hub.sessions.length === 0
                    ? h('div', { className: 'wh-empty' }, t('sb.noSession'))
                    : hub.sessions.map((entry) => {
                        const isActive = entry.sessionId === sessionId
                        // 内联重命名：替换该会话行为输入行（Enter 保存 / Escape 取消）
                        if (renameSessionId === entry.sessionId) {
                          return h(
                            'div',
                            { key: entry.sessionId, className: 'wh-sessionRename' },
                            h(Input, {
                              autoFocus: true,
                              placeholder: t('sb.session.renamePlaceholder'),
                              value: renameSessionTitle,
                              disabled: busy,
                              onChange: (event) => setRenameSessionTitle(event.target.value),
                              onKeyDown: (event) => {
                                if (event.key === 'Enter') onSessionRenameSave()
                                if (event.key === 'Escape') {
                                  setRenameSessionId(null)
                                  setRenameSessionTitle('')
                                }
                              },
                            }),
                          )
                        }
                        const sessionMenuOpen = menuSessionId === entry.sessionId
                        return h(
                          'div',
                          {
                            key: entry.sessionId,
                            className: cx('wh-sessionRow', isActive && 'wh-selected', sessionMenuOpen && 'wh-menuOpen'),
                            role: 'treeitem',
                            'aria-selected': isActive,
                            tabIndex: 0,
                            onClick: () => onOpenSession(entry.sessionId),
                            onKeyDown: (event) => {
                              if (event.key === 'Enter' || event.key === ' ') {
                                event.preventDefault()
                                onOpenSession(entry.sessionId)
                              }
                            },
                          },
                          h('span', { className: 'wh-title' }, sessionTitleOf(entry)),
                          h(
                            'span',
                            { className: 'wh-time', title: sessionRunningOf(entry) ? t('sb.session.running') : void 0 },
                            // 真实运行中：右侧动态灯（原生 StateDot ongoing 脉动矩阵）替代时间；
                            // 空闲（含当前选中但 agent 空闲）显示相对时间
                            sessionRunningOf(entry)
                              ? h('span', { className: 'wh-timeRunning', role: 'status', 'aria-label': t('sb.session.running') }, h(StateDot, { state: 'ongoing', size: 12 }))
                              : sessionTimeOf(entry),
                          ),
                          h(
                            'span',
                            { className: 'wh-sbRowActions' },
                            h(Menu, {
                              open: sessionMenuOpen,
                              anchor: h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'wh-iconBtn',
                                  title: t('sb.menu'),
                                  'aria-label': t('sb.menu'),
                                  onClick: (e) => {
                                    e.stopPropagation()
                                    setMenuSessionId(sessionMenuOpen ? null : entry.sessionId)
                                  },
                                },
                                h(IconEllipsisOutline16, {}),
                              ),
                              portal: true,
                              align: 'end',
                              closeOnPointerLeave: true,
                              items: [
                                { id: 'rename', label: t('sb.session.rename'), icon: h(IconEditOutline16, {}) },
                                // 空会话（0 消息）提供删除而非归档（归档对空会话无效）
                                entry.messageCount === 0
                                  ? { id: 'delete', label: t('sb.session.delete'), icon: h(IconTrashOutline16, {}), danger: true }
                                  : { id: 'archive', label: t('sb.session.archive'), icon: h(IconArchiveOutline20, { size: 16 }) },
                              ],
                              onSelect: (id) => {
                                setMenuSessionId(null)
                                if (id === 'rename') {
                                  setRenameSessionTitle(sessionTitleOf(entry))
                                  setRenameSessionId(entry.sessionId)
                                } else if (id === 'delete') {
                                  onSessionDelete(entry.sessionId)
                                } else if (id === 'archive') {
                                  onSessionArchive(entry.sessionId)
                                }
                              },
                              onClose: () => setMenuSessionId(null),
                            }),
                          ),
                        )
                      }),
                )
              : null,
          )
        : null,
    )
  })

  return h(
    'div',
    { className: 'wh-sbRoot' },
    h(
      'div',
      { className: 'wh-sbSectionHeader' },
      h('span', { className: 'wh-sbSectionLabel' }, t('sb.title')),
      h(
        'div',
        { className: 'wh-sbHeaderActions' },
        // 加号：打开设置面板并定位 Work Hub section（新建入口收敛到设置页）
        h(
          Tooltip,
          { label: t('sb.newHub'), side: 'bottom', delayMs: 500 },
          h('button', { type: 'button', className: 'wh-iconBtn', 'aria-label': t('sb.newHub'), onClick: openHubSettings }, h(IconPlusOutline16, {})),
        ),
        h(
          Tooltip,
          { label: t('sb.refresh'), side: 'bottom', delayMs: 500 },
          h(
            'button',
            { type: 'button', className: 'wh-iconBtn', 'aria-label': t('sb.refresh'), disabled: loading, onClick: refresh },
            h(IconRefreshOutline16, {}),
          ),
        ),
      ),
    ),
    error !== null ? h('div', { className: 'wh-banner wh-bannerError', role: 'status' }, h(StateDot, { state: 'error' }), h('span', null, error)) : null,
    h(
      'div',
      { className: 'wh-sbListArea' },
      h('div', { className: 'wh-sbList' }, workhubs.length === 0 ? h('div', { className: 'wh-empty' }, t('sb.noHub')) : hubItems),
    ),
    workhubs.length === 0 ? h('div', { className: 'wh-empty' }, t('sb.empty')) : null,
    h(RiskConfirmation, {
      open: confirmHub !== null,
      title: t('sb.delete.title'),
      description: t('sb.delete.desc'),
      acknowledgeLabel: t('sb.delete.ack'),
      cancelLabel: t('sb.delete.cancel'),
      confirmLabel: t('sb.delete.confirm'),
      acknowledged: confirmHub ? confirmHub.ack : false,
      disabled: busy,
      onAcknowledgedChange: (ack) => setConfirmHub((c) => (c ? { ...c, ack } : c)),
      onCancel: () => setConfirmHub(null),
      onConfirm: onDeleteConfirm,
    }),
  )
}

// ---------------------------------------------------------------------------
// 插件主体
// ---------------------------------------------------------------------------

/** 权限模式元数据（选项顺序即菜单顺序；custom 为默认项，可再次选中）。 */
const PERM_MODE_META = [
  { id: 'custom', labelKey: 'pm.custom', descKey: 'pm.custom.desc' },
  { id: 'read-only', labelKey: 'pm.readOnly', descKey: 'pm.readOnly.desc' },
  { id: 'workhub-write', labelKey: 'pm.write', descKey: 'pm.write.desc' },
  { id: 'full-access', labelKey: 'pm.full', descKey: 'pm.full.desc' },
]

// 原生权限图标（抄自 dsh-client-ui-conversation 的 permissionGlyphs，逐 path 一致）
const SHIELD_OUTLINE =
  'M8.20554 0.899994L14.7901 3.36857V7.01026C14.7901 12 11.0466 14.2103 8.20554 15.3C5.36446 14.2103 1.62012 12 1.62012 7.01026V3.36857L8.20554 0.899994Z'
const GLYPH_PATHS = {
  custom: [{ d: SHIELD_OUTLINE, stroke: true }],
  'read-only': [
    { d: SHIELD_OUTLINE, stroke: true },
    { d: 'M12.1654 5.7552L8.9447 9.41475C8.73044 9.65816 8.53628 9.8804 8.35774 10.0423C8.1713 10.2114 7.94235 10.3717 7.64016 10.4254C7.48207 10.4535 7.32 10.4552 7.16151 10.4294C6.85843 10.3801 6.62728 10.2223 6.43836 10.0559C6.25752 9.89653 6.06037 9.67732 5.84264 9.43705L4.72925 8.20897L5.63557 7.38707L6.74897 8.61594C6.98603 8.87755 7.12974 9.03533 7.24673 9.13839C7.31033 9.19443 7.34485 9.21476 7.35823 9.22122C7.38068 9.22484 7.40352 9.22515 7.42593 9.22122C7.40522 9.22502 7.42893 9.23294 7.53583 9.136C7.65132 9.03126 7.79316 8.87139 8.02643 8.60638L11.2479 4.94763L12.1654 5.7552Z', fill: true },
  ],
  'workhub-write': [
    { d: 'M8.08887 0.251709C8.20479 0.23085 8.32486 0.241168 8.43652 0.282959L15.0215 2.75171C15.2787 2.84819 15.4492 3.09414 15.4492 3.3689V7.0105C15.4492 7.10986 15.4441 7.2081 15.4414 7.30542C15.0285 7.07175 14.5905 6.87695 14.1309 6.73022V3.82495L8.20508 1.60327L2.2793 3.82495V7.0105C2.27936 9.7171 3.4745 11.5379 5.02734 12.7947C5.01025 12.9942 5 13.1962 5 13.4001C5.00001 13.7617 5.02722 14.1169 5.08008 14.4636C2.91555 13.0393 0.961014 10.752 0.960938 7.0105V3.3689C0.960938 3.09417 1.13146 2.84821 1.38867 2.75171L7.97461 0.282959L8.08887 0.251709Z', fill: true },
    { d: 'M11.3525 5.64688V6.85688H5V5.64688H11.3525Z', fill: true },
    { d: 'M9.5824 8.29376V9.50376H5V8.29376H9.5824Z', fill: true },
    { d: 'M14.6647 15.6852H10.0338C10.3878 15.3751 10.7567 15.0517 11.0772 14.7706C11.2531 14.6164 11.4144 14.4746 11.5511 14.3547H14.6647V15.6852Z', fill: true },
    { d: 'M8.14852 14.1308L7.33925 15.4976C7.22458 15.6912 7.42245 15.9194 7.63037 15.8333L9.09785 15.2254L15.0399 10.0719L14.0905 8.97733L8.14852 14.1308Z', fill: true },
  ],
  'full-access': [
    { d: SHIELD_OUTLINE, stroke: true },
    { d: 'M9.10094 4.5V8.75939H7.59888V4.5H9.10094Z', fill: true },
    { d: 'M9.10094 9.8114V11.5H7.59888V9.8114H9.10094Z', fill: true },
  ],
}

/** 权限图标（与原生 permissionGlyphs 完全同构；custom 无图标）。 */
function PermGlyph({ mode }) {
  const paths = GLYPH_PATHS[mode]
  if (!paths) return null
  return h(
    'svg',
    { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
    paths.map((p, i) =>
      h('path', {
        key: i,
        d: p.d,
        ...(p.stroke ? { stroke: 'currentColor', strokeWidth: 1.31831, strokeLinejoin: 'round' } : {}),
        ...(p.fill ? { fill: 'currentColor' } : {}),
      }),
    ),
  )
}

/**
 * 输入框下方权限 chip（work-hub 逻辑，替换原生 PermissionSelect）。
 *
 * - 数据：host RPC `workhub/permissionStatus`（模式 + 各工作区生效权限 +
 *   readOnlyUpgrades + remoteHosts）；
 * - 交互：Menu 选模式；Workhub Write 存在只读工作区时弹确认（列出将被升级的
 *   目录）；Full Access 恒弹确认（额外列出只读升级项与涉及远程主机）；
 * - 应用：RPC `workhub/setPermissionMode`（写入 work-hub 域存储，enforce/remote 按模式生效）。
 * 会话未归属 work-hub 时不渲染（归属后自动出现）。
 */
function WorkHubPermissionChip(props) {
  const { t, call } = props
  // session 作用域槽：inject 面按框架约定注入 sessionId（ui-goal 同款）；
  // 另兜底 zone.session（input.left 的 renderSlot 传入 { session, input }）。
  const sessionId = props.sessionId ?? props.session?.sessionId ?? props.session?.id
  const [status, setStatus] = React.useState('idle')
  const [data, setData] = React.useState(null)
  const [open, setOpen] = React.useState(false)
  const [confirming, setConfirming] = React.useState(null)
  const [acknowledged, setAcknowledged] = React.useState(false)

  const load = React.useCallback(async () => {
    if (!sessionId) {
      setData(null)
      return
    }
    setStatus('loading')
    try {
      // workhub RPC 信封约定：{ request: {...} }（与侧边栏 deleteEmptySession 同款）
      const res = await call('workhub/permissionStatus', { request: { sessionId } })
      if (!res.ok) throw new Error(res.error?.message ?? 'permission status failed')
      setData(res.value.bound ? res.value : null)
      setStatus('ready')
    } catch {
      setStatus('error')
    }
  }, [sessionId, call])

  React.useEffect(() => {
    load()
  }, [load])

  const apply = React.useCallback(
    async (mode) => {
      if (!sessionId) return
      setStatus('saving')
      try {
        const res = await call('workhub/setPermissionMode', { request: { sessionId, mode } })
        if (!res.ok) throw new Error(res.error?.message ?? 'mode switch failed')
        await load()
      } catch {
        setStatus('error')
      }
    },
    [sessionId, call, load],
  )

  const choose = (mode) => {
    setOpen(false)
    if (!data || mode === data.mode) return
    if (mode === 'workhub-write' && (data.readOnlyUpgrades ?? []).length > 0) {
      setAcknowledged(false)
      setConfirming('workhub-write')
      return
    }
    if (mode === 'full-access') {
      setAcknowledged(false)
      setConfirming('full-access')
      return
    }
    apply(mode)
  }

  if (status === 'idle' || status === 'loading') return null
  if (data === null) return null // 未归属 work-hub：不渲染

  const upgrades = data.readOnlyUpgrades ?? []
  const remoteHosts = data.remoteHosts ?? []
  const current = PERM_MODE_META.find((m) => m.id === data.mode) ?? PERM_MODE_META[0]
  const busy = status === 'saving'

  const dialog =
    confirming === 'workhub-write'
      ? {
          title: t('pm.write.confirm.title'),
          description: t('pm.write.confirm.desc') + '\n' + upgrades.map((u) => `· ${u.dir}`).join('\n'),
          confirmLabel: t('pm.write.confirm.enable'),
        }
      : confirming === 'full-access'
        ? {
            title: t('pm.full.confirm.title'),
            description:
              (upgrades.length > 0 ? t('pm.full.confirm.upgrades') + '\n' + upgrades.map((u) => `· ${u.dir}`).join('\n') + '\n\n' : '') +
              (remoteHosts.length > 0
                ? t('pm.full.confirm.remote') + '\n' + remoteHosts.map((h) => `· ${h.name}`).join('\n')
                : t('pm.full.confirm.desc')),
            confirmLabel: t('pm.full.confirm.enable'),
          }
        : null

  return h(
    React.Fragment,
    null,
    h('div', { className: 'wh-permWrap' }, h(Menu, {
      open,
      onClose: () => setOpen(false),
      items: PERM_MODE_META.map((m) => ({
        id: m.id,
        label: t(m.labelKey),
        ...(t(m.descKey) ? { detail: t(m.descKey) } : {}),
        icon: h(PermGlyph, { mode: m.id }),
      })),
      selectedId: data.mode,
      onSelect: choose,
      // 与原生 PermissionSelect 一致：side='top'，align 用默认 'start'
      side: 'top',
      portal: true,
      anchor: h(
        'button',
        {
          type: 'button',
          className: 'wh-permTrigger',
          'aria-haspopup': 'menu',
          'aria-expanded': open,
          disabled: busy || status === 'error',
          title: t('pm.title'),
          onClick: () => setOpen((v) => !v),
        },
        h('span', { className: 'wh-permIcon' }, h(PermGlyph, { mode: data.mode })),
        h('span', { className: 'wh-permLabel' }, t(current.labelKey)),
        h(
          'span',
          { className: open ? 'wh-permChevron wh-permChevronOpen' : 'wh-permChevron', 'aria-hidden': true },
          h(IconChevronDownOutline14, { size: 14 }),
        ),
      ),
    })),
    confirming !== null && dialog !== null
      ? h(RiskConfirmation, {
          open: true,
          title: dialog.title,
          description: dialog.description,
          acknowledgeLabel: t('pm.confirm.ack'),
          cancelLabel: t('pm.confirm.cancel'),
          confirmLabel: dialog.confirmLabel,
          acknowledged,
          disabled: busy,
          onAcknowledgedChange: setAcknowledged,
          onCancel: () => {
            setAcknowledged(false)
            setConfirming(null)
          },
          onConfirm: () => {
            const mode = confirming
            setAcknowledged(false)
            setConfirming(null)
            if (mode) apply(mode)
          },
        })
      : null,
  )
}

function apply(ctx) {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-workhub: dictionaries')
  const t = ctx.locale.bind(NS)

  // 输入框下方权限 chip：work-hub 权限模式（Custom/Read Only/Workhub Write/
  // Full Access）。原生 PermissionSelect（conversation 写死、读 permissions 投影、
  // 执行 /permission）被 CSS 隐藏（.Sh0Q9G_trigger）；本 chip 注入输入栏左侧
  // conversation.input.left（list 槽，可共存；与原生 chip 同处 .leading 集群）。
  // session 作用域槽的 inject 面按框架约定接收 sessionId（同 ui-goal input.dock）。
  const permInjected = (sessionId) => {
    const connection = ctx.get('connection')
    return {
      call: (method, args) => connection.rpc.call('/api', method, { args }),
      sessionId,
    }
  }
  ctx.slots.inject('conversation.input.left', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.left',
        id: 'workhub-permission',
        order: 20,
        inject: permInjected,
        locale: NS,
      },
      WorkHubPermissionChip,
    ),
  )

  // root 槽的 inject 面：零参函数，返回打进组件 props 的成员。
  // 这里注入 RPC 调用器（经统一 /api 通道；与 api-gateway client 同通道）。
  const injected = () => {
    const connection = ctx.get('connection')
    return {
      call: (method, args) => connection.rpc.call('/api', method, { args }),
    }
  }

  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: 'workhub',
        order: 100,
        label: () => t('section.label'),
        locale: NS,
        inject: injected,
      },
      WorkHubSection,
    ),
  )

  // 侧边栏 work-hub 浏览器：替换 sidebar.workspaces（single 槽，后注册覆盖原生）
  const browserInjected = () => {
    const connection = ctx.get('connection')
    const sessions = ctx.get('sessions')
    const workspaces = ctx.get('workspaces')
    return {
      call: (method, args) => connection.rpc.call('/api', method, { args }),
      open: (sessionId) => sessions.open(sessionId),
      // 新开会话：client 侧 workspaces.startSession（与原生侧边栏同一入口）
      startSession: (workspaceId) => {
        if (workspaces) workspaces.startSession(workspaceId)
      },
      // 会话重命名：与原生 WorkspaceBrowser browserInjected 的 renameSession 完全同构
      // （@deepseek-ai/dsh-client-ui-workspace/lib/client.js L2362-2367）
      renameSession: async (sessionId, title) => {
        const session = sessions.binding(sessionId)?.session
        if (session === undefined) throw new Error(`unknown session "${sessionId}"`)
        const result = await session.rename(title)
        if (!result.ok) throw new Error(result.error.message)
      },
      // 会话归档：与原生 archiveSession 同一入口（L2385-2387，无硬删除）
      archiveSession: (sessionId) => {
        if (workspaces) return workspaces.archiveSession(sessionId)
        return Promise.reject(new Error('workspaces service unavailable'))
      },
    }
  }
  ctx.slots.inject('sidebar.workspaces', () =>
    ctx.slots.register(
      {
        name: 'sidebar.workspaces',
        // single 槽 shadow：必须显式更低 priority（最低者渲染），覆盖原生 WorkspaceBrowser（priority 0）
        priority: -1,
        inject: browserInjected,
        locale: NS,
      },
      WorkHubBrowser,
    ),
  )

  // hero（空白会话页）work-hub 选择器：替换 conversation.hero.workspace
  const heroInjected = () => {
    const connection = ctx.get('connection')
    const workspaces = ctx.get('workspaces')
    const sessions = ctx.get('sessions')
    return {
      call: (method, args) => connection.rpc.call('/api', method, { args }),
      startSession: (workspaceId) => workspaces && typeof workspaces.startSession === 'function' ? workspaces.startSession(workspaceId) : void 0,
      // 复用空会话时直接打开（slot 自带的 open prop 是 picker 展开态，故命名 openSession）
      openSession: (sessionId) => {
        if (sessions) sessions.open(sessionId)
      },
    }
  }
  ctx.slots.inject('conversation.hero.workspace', () =>
    ctx.slots.register(
      {
        name: 'conversation.hero.workspace',
        priority: -1,
        inject: heroInjected,
        locale: NS,
      },
      WorkHubHeroPicker,
    ),
  )
}

export { apply, inject }
