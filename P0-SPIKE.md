# work-hub P0 Spike：五钩子验证报告

> 2025-08-17 · 动态 Cordis 插件 `whspk-1`（5 个 Package，run-1~5）· 本机 profile `web`
> 目的：在动手写原生包前，把架构里"需实测"的五个钩子钉死。

## 验证结果总览

| 钩子 | 结果 | 证据 |
| --- | --- | --- |
| ① `systemPrompt` 上下文注入进入真实组装 | ✅ 通过 | 真实组装含 `workhub.spike.context`；注入文本出现在模型运行时快照 |
| ② 工具按会话拒绝（pre-execute / guard） | ✅ 通过 | `deny=true` 的 marker 调用被拒绝并返回自定义理由 |
| ③ storage-domain 持久域 | ✅ 通过（含边界发现） | workspaceRegistry 全往返通过；storageDomain.open 一次开域可写，**二次开域需真实 zod schema** |
| ④ `fs/write-intent` 写拦截 | ✅ 机制可用 / ⚠️ 动态插件无法观察 | 观察策略同款机制在根 ctx 正常运作；un-scoped 事件按上下文树分发，会话子 fiber 监听不可见 |
| ⑤ `ctx.approval.request` 审批流 | ✅ 通过 | Web 审批卡片出现，批准后返回 `allowed-once` |

---

## ① systemPrompt 上下文注入 —— ✅ 通过（双证据）

- 注册：`ctx.get('systemPrompt').context({ name: 'workhub.spike.context', order: 150, text: () => '…' })` 返回 disposer（`disposer-ok`），无抛错。
- **真实组装**：`system-prompt/assemble` 瀑布监听器观察到每次真实模型步骤的组装，`contexts` 列表为 `[sandbox:policy, approval:policy, workhub.spike.context]` —— 我们的贡献与平台自带的运行时上下文并列。
- **直接证据**：插件运行期间，本次会话的真实系统提示中出现注入文本 `[WORKHUB-SPIKE] active work-hub: demo-hub | …`（运行时上下文快照）。停止插件后快照中该文本消失，证明生命周期清理正确。
- `systemPrompt.assemble({})` 直接调用也返回同一上下文列表。

**架构确认**：work-hub 用 `systemPrompt.context()`（provider 形式，每次组装求值当前会话绑定的 work-hub）注入工作区/主机清单，路径成立。

## ② 工具按会话拒绝 —— ✅ 通过

- **修正**：`ctx.get('tools')` 返回的是 `ToolRuntime`，其上**没有 `guard`**（Service 目录中的 `guard` 属注册表层）。改用 `tools/pre-execute` 瀑布的 `{ kind: 'deny', reason }` 分支，效果等同且是 guard 的前置环节。
- 观察：`tools/pre-execute` 监听器记录到本会话每一次真实工具调用（bash/write/marker/verify），scope 过滤机制对会话子 fiber 生效。
- 拒绝：`workhub_spike_marker` 传 `deny:true` → 调用被拒绝，错误文本即我们返回的 `workhub-spike pre-execute: marker call with deny=true was rejected`。

**架构确认**：远程/本机工具的权限拒绝可在会话粒度用 pre-execute 瀑布实现（`deny` 直接拒绝；work-hub 未来还可返回 `{ kind: 'ask' }` 接入审批）。

## ③ storage-domain 持久域 —— ✅ 通过（含重要边界）

- `workspaceRegistry`（与 work-hub 同款的 storage-domain 机制，包内真实 zod）：`create → list 可见 → delete → 消失` 全往返通过；`~/.dsh/storages/workspace.json` 落盘。
- `storageDomain.open` 直接调用：**首次开域**用鸭子类型 spec（`valueSchema: { safeParse }`）即成功 —— open、`table.put('k1')`、`get` 读回、`close` 全通过，落盘 `~/.dsh/storages/workhub_spike.json`。
- **二次开域失败**：`domain 'workhub_spike': stored record 'k1' in table 'spike' does not match its schema`。原因：开域时对已存记录执行 `schema.parse(record)`（zod 的 throw 语义），鸭子类型 fake 缺 `parse` 方法。

**结论**：持久域机制本身完全可用（数据落盘、读写、校验边界都真实存在）；但 **zod spec 的构造依赖 `require('zod')`，只有原生包能做** —— 动态插件无 require。work-hub 的 hosts/workhubs/workspaces 域放在原生包里，此限制不构成架构障碍，反而是"必须原生包"的又一条论据。

## ④ fs/write-intent 写拦截 —— ✅ 机制可用 / ⚠️ 动态插件观察不到

- 平台证据：`dsh-fs-observation-policy` 正是通过 `fs/write-intent` / `fs/edit-intent` 瀑布拦截每次写（`FS_NOT_OBSERVED` 拒绝未读先写）——机制在生产中真实运作。
- 动态插件现象：直接 `fs.writeText` 成功但监听不触发；走标准 `write` 工具同样不触发。
- 根因（读 Cordis 源码确认）：`dispatch` 只读取**派发上下文自身** `_hooks`（经原型链含祖先，不含后代）。write 工具在会话级 ctx 派发瀑布 → 插件（会话子 fiber）ctx 上的监听不可见。scope 事件（pre-execute）因 scope 过滤机制路由而可见，un-scoped 事件不行。
- 动态 ctx 的 `waterfall` 被 guard 拒绝（`Framework internals … withheld by design`），无法在同 ctx 自派发验证。

**架构确认**：本地写拦截（`fs/write-intent` / `fs/edit-intent` 监听）**必须注册在根 ctx**——原生包挂载在 host 组成层（root）正是此位置，届时可见所有会话的写派发。动态插件只适合 scope 事件类钩子。

## ⑤ approval.request 审批流 —— ✅ 通过

- 工具内调用 `ctx.approval.request({ agent: exec.agent, toolName, reason })` → Web 出现审批卡片 → 人工批准 → 返回 `outcome: "allowed-once"`。
- `exec.agent`（ToolRunContext）提供了审批所需的 agent 引用；审批发生在打开回合内（工具执行期），审计对写进会话日志。

**架构确认**：work-hub 的"无沙箱 → 审批执行"路径可完整复用 `ctx.approval`，无需自建审批 UI；审批卡片由 `dsh-user-approval` 渲染。

---

## 对架构的增量结论

1. **拒绝工具调用用 `tools/pre-execute` 瀑布（`{kind:'deny'}` / `{kind:'ask'}`），不要依赖 ToolRuntime 上的 guard**。
2. **本地写拦截（fs/write-intent、fs/edit-intent）注册在原生包的根 ctx**；本机工作区三级权限 = pre-execute（路径级拒绝）+ write-intent（文件级拦截）双保险。
3. **storage-domain 域 spec 用真实 zod（原生包 require）**；动态插件只能经 workspaceRegistry 这类既有服务间接触达持久化。
4. **审批回退路径零新增**：`approval.request` + `dsh-user-approval` 现成可用。
5. 动态插件在本次 spike 中证明可承担：上下文注入、pre-execute 拒绝、审批发起——这些恰好是"会话级"钩子；而"根 ctx 级"钩子（写拦截、全局工具治理）属于原生包。

## 待 P1 验证的项（动态插件无法覆盖）

- 原生包在 host 组成层挂载后，`fs/write-intent` 对标准 write/edit 工具的拦截（预期与 observation-policy 同机制）。
- zod spec 域的跨重启重开与记录校验。
- ssh2 在 Host 运行时的最小连接冒烟。
