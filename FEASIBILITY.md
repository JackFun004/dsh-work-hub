# work-hub 插件可行性分析

> 基于对当前部署（`@deepseek-ai/dsh` rc.6/rc.7，profile `web`）的实际代码与类型探查。
> 结论：**整体可行**，四条核心需求都能在 DSH 原生扩展点上落地；其中"远程权限执行"需要明确设计边界（见 §5）。

---

## 1. 平台现状核对（探查结论）

| 能力 | 现状 | 证据 |
| --- | --- | --- |
| 工作区模型 | 单一本地目录（`fs.realpath` 规范化），无"主机"概念；会话按 cwd 挂接到工作区 | `dsh-workspace` 的 `Workspace`/`workspaceRegistry` 类型 |
| 文件沙箱权限 | 恰好三级：`'read-only' \| 'workspace-write' \| 'danger-full-access'` | `dsh-sandbox` `SandboxMode` |
| 权限预设 | preset = 沙箱模式 + 审批策略（默认 `workspace-write + ask`、`danger-full-access + never`） | `dsh-permission-presets` |
| 提示词注入 | `ctx.systemPrompt`：`section()/context()/variable()/tools()`，文本可为**每次组装求值的 provider**；`AssembleContext` 携带 `scope` | `dsh-system-prompt` |
| 工具管线 | `tools.register/restrict/guard`；`tools/pre-execute`、`tools/execute`、`tools/post-execute` 均为**作用域(scope)过滤**的 waterfall | `dsh-tools` |
| 文件写拦截 | `fs/write-intent`、`fs/edit-intent`（waterfall）、`fs/observed`（emit） | `dsh-fs` |
| fs 抽象 | 单槽位抽象 `FileSystem`；`FsTarget` 为后端不透明标识，**文档明示远程后端可用 URI/文件 id** | `dsh-fs` |
| 持久化 | `storageDomain.open(spec)` → KvTable 域（`~/.dsh/storages/*.json`），`dsh-workspace` 即此模式；另有 `settings`（`settings.yaml`） | `dsh-storage-domain`、`dsh-settings-file` |
| 凭据 | `credentials`：`credentialRef` + `resolve/set/unset`，本地实现写入 `~/.dsh/.credentials.yaml` | `dsh-credentials-local` |
| 会话历史 | 每会话 append-only JSONL（`sessionPersistence`）；`session/event` 事件（scope 过滤）；`sessionQuery` 跨会话检索 | `dsh-session-persistence-jsonl`、`dsh-session` |
| 远程接入 | 无内置远程执行；但 Host 运行在 Node.js 进程，**真实 npm 包可用 `require('ssh2')`** | 部署结构 |
| MCP | 已有 `dsh-mcp-client`：可连 stdio / HTTP(SSE) MCP 服务器，工具以 `mcp__<server>__<name>` 暴露 | `dsh-mcp-client` |
| 浏览器插件 | 包内 `dsh.client` 声明 + 预构建 `lib/client.js`，由 `clientModules` 扫描并服务 `/plugins/<id>/client.js`；UI 注册进 Slot | `dsh-client-modules`、`dsh-client-ui-workspace` |
| 插件装载 | 插件 = npm 包 + 组成文件中的一行 `{ id, name, config }`；profile = bundle(`dsh-base`+`dsh-web-app`) + `cordis.patch.yml` 叠加 | `~/.dsh/profiles/web/` |
| 动态插件(Host) | **无 `require/import/process/fetch`**，仅有 `ctx/harness/console/btoa/atob/TextEncoder/TextDecoder` | Host Builtin 清单 |

---

## 2. 四条需求逐条可行性

### 需求 1：主机添加与信息持久化（SSH 为主、可扩展）

**可行。** 设计：

- **持久化**：work-hub 自建 storage-domain 域（`workhub.hosts` / `workhub.workhubs` / `workhub.workspaces`），与 `dsh-workspace` 同机制，落在 `~/.dsh/storages/`。可选的描述字段自然放进记录。
- **接入方式扩展**：主机记录带 `access.type` 判别字段（`ssh` | `local` | 未来 `mcp`/`k8s`…），work-hub 维护"接入方式 → 访问 provider"注册表。`local` 复用现有 `ctx.fs`/`ctx.shell`；`ssh` 用 `ssh2`（真实 npm 包，Host 侧可 require；动态插件做不到，这正是必须做"原生包"而非动态插件的原因之一）。
- **凭据**：SSH 私钥/口令用 `credentialRef`（`file:~/.ssh/…` 或 `env:…`），不落明文到域存储；`credentials` 的"每次操作重新解析"语义天然支持换钥。

> 注意：`ctx.fs` / `ctx.shell` 是单槽位服务，work-hub **不能**全局替换它们（本地沙箱语义必须保留）。远程文件/执行由 work-hub 自己的 provider 与工具承担（见需求 2）。

### 需求 2：工作区三级权限（只读 / 工作区可写 / 完全访问）

**可行，且直接复用平台三级语义**（`SandboxMode` 三个值正好对应）。按"目标在哪台主机"分两条执行路径：

- **本机（local）**：标准 `fs`/`bash` 工具天然受会话沙箱约束；work-hub 再叠加两层精确控制：
  1. `tools.guard` + `tools/pre-execute`（scope 过滤）：当目标路径属于某 work-hub 工作区时，按该工作区权限放行/拒绝；
  2. `fs/write-intent`、`fs/edit-intent` waterfall：对 `read-only` 工作区内的写/编辑直接拒绝。
- **远程（ssh）**：work-hub 自带工具（`workhub_exec` / `workhub_read` / `workhub_write` / `workhub_list`）在工具层强制权限——`read-only` 拒写拒执行、`workspace-write` 执行走"沙箱 → 审批"两级（见 §5）、`danger-full-access` 不限。
- **审批联动**：可把权限提升接入现有 `approval`（如写远程或越级操作先 `ask`），复刻 preset 的"模式 + 审批"组合。

**边界诚实声明（详见 §5）**：远程强制点按"现场有什么"自动选择——远程有标准沙箱工具（bwrap/seatbelt 等）就用沙箱包命令（与本地同构）；没有沙箱或命令超出沙箱能力，就转 DSH 原生审批（AI 给指令、人在 Web 批准后执行）；只读工作区直接拒绝执行。

### 需求 3：work-hub 上下文注入

**可行，机制现成。** `systemPrompt.context()`（或 `section()`）注册一个 provider，每次组装时读取"当前会话绑定的 work-hub"（绑定关系持久化在域中，键为 sessionId），输出其工作区清单 + 主机信息（主机名、接入方式、权限级别，**不含密钥**）。scope 过滤保证每会话只看到自己的 work-hub。

辅助：`shellEnv` 注册 `DSH_WORKHUB_*` 变量，让 bash 里也能读到当前 work-hub（如 `DSH_WORKHUB_ID`、`DSH_WORKHUB_WORKSPACE_*`）。

### 需求 4：基于 work-hub 的对话历史持久化

**可行，两条互补路径：**

- **原生复用（推荐主干）**：`workspaceRegistry.attachSession()` 已提供"工作区 → 会话"的持久挂接与排序（会话按 cwd 归属）。work-hub 的工作区继续用这套机制，那么"该 work-hub 的对话历史"= 其下所有工作区的挂接会话，恢复对话 = 原生会话恢复。零新存储、天然支持"上次会话继续"。
- **自有索引（补充）**：监听 `session/event`（scope 过滤），把消息事件镜像进 work-hub 历史域（KvTable/追加文档），供列表、搜索（`sessionQuery` 可跨会话检索）与"某 work-hub 的全部上下文"聚合展示。

---

## 3. 推荐架构

**形态：原生 npm 包（不是动态插件）。** 动态 Cordis 插件无 `require`、进程内临时、无跨重启持久化语义，只适合做验证原型；原生包才能承载 ssh2、密钥管理、持久域与客户端 UI。

```
work-hub/                       # 本仓库（monorepo 两个包）
├── packages/dsh-workhub/       # Host 端核心
│   ├── lib/index.js            # 插件入口：ctx.workhub 等
│   ├── src/…                   # 源码
│   └── package.json            # deps: ssh2, @deepseek-ai/* ; dsh.client 声明
└── packages/dsh-client-ui-workhub/   # 浏览器管理 UI
    ├── lib/client.js           # 预构建 bundle（clientModules 直接服务）
    └── package.json            # dsh.client: { platform: web, inject: [...] }
```

**Host 侧服务**（均为 Cordis Service，注册进 `ctx`）：
- `workhub` —— 注册表：hosts / workhubs / workspaces / session↔work-hub 绑定 / 历史索引（storage-domain）。
- `workhub.access` —— 接入方式 provider 注册表（`ssh`、`local`…）。每个 provider 提供 `probeSandbox()`（探测远程可用 runner 并缓存）与两种执行模式：`sandboxed`（profile 包命令）/ `approved`（走 `ctx.approval`）。
- 远程 provider：`workhub.ssh.exec / sftp`（封装 ssh2，连接池 + 每次操作重解析凭据）。

**挂载与注入**：
- 权限执行：本机走 `tools.guard` + `tools/pre-execute` + `fs/write-intent`/`fs/edit-intent`；远程走自有工具 `workhub_exec`（沙箱优先 → 越界/无沙箱转审批）、`workhub_read`、`workhub_write`、`workhub_list`。
- 上下文：`systemPrompt.context()`（每会话）+ `shellEnv` 贡献 `DSH_WORKHUB_*`。
- 历史：`session/event` 镜像 + 原生 `workspaceRegistry.attachSession` 复用。
- 客户端 UI：`dsh.client` 行 + Slot 注册（主机管理、work-hub 创建/选择、工作区选择器 + 权限下拉、历史列表）。

**装载**：`~/.dsh/profiles/web/package.json` 加依赖（或本地 workspace）→ `cordis.patch.yml` 插入一行（`id: workhub`，`name: 包名`，可选 `config`）。

---

## 4. 关键技术风险与对策

| 风险 | 说明 | 对策 |
| --- | --- | --- |
| 远程权限的承诺边界 | 远程强制点**不做远程部署**：探测远程是否已有标准沙箱（bwrap/seatbelt），有则包命令（与本地同构）；没有或命令超出沙箱，转审批（AI 给指令、人批准）。审批是人工闸门而非 OS 边界，但命令先展示后人批准，不存在"命令自行绕过" | 探测链（按远程平台）+ 沙箱 profile 构造（镜像 `dsh-sandbox-local` 的 bwrap 语义）+ 复用 `ctx.approval`；远程工作区标注执行模式（沙箱强制 / 审批 / 只读）并注入上下文 |
| ssh2 引入 | Host 是 Node.js，ssh2 为纯 JS，预期无原生编译问题 | P2 阶段先做一个最小连接冒烟测试 |
| 插件装载方式 | loader 按 id 从组成树解析，name 解析到 profile 的 node_modules | P1 验证：往 profile `package.json` 加依赖安装后能否被 `cordis.patch.yml` 引用 |
| 客户端 bundle 构建 | 外部包（非 checkout 内）的 client.js 需自带构建链；checkout 的 `dev:web` HMR 不覆盖外部包 | P3 用 esbuild 预构建出 `lib/client.js`，遵循 client-modules 的 bundle 约定 |
| scope→会话映射 | **已实测（P0）**：`systemPrompt` 注入与 `tools/pre-execute` 拒绝均按会话生效；`ctx.get('tools')` 是 ToolRuntime（无 guard），拒绝用 pre-execute 瀑布 `{kind:'deny'/'ask'}`；un-scoped 事件（fs/write-intent）按上下文树分发，监听必须注册在根 ctx | 见 `P0-SPIKE.md`；原生包在 host 组成层（root）挂载即满足写拦截位置要求 |
| 存储域 spec | 域机制可用；开域校验走 zod `schema.parse`，spec 构造需 `require('zod')`（仅原生包） | hosts/workhubs/workspaces 域全部放原生包；动态插件经 workspaceRegistry 间接触达持久化 |
| 密钥管理 | 不能把明文口令放进域存储 | 一律走 `credentialRef`；UI 只展示 `describe()`（configured/source，无值） |

---

## 5. 远程权限：探测沙箱，无沙箱则审批（定稿）

**原则：远程不做任何部署（无包装脚本、无 agent）。** 强制点按"远程现场有什么"三选一，全部由 work-hub 自动探测与切换：

| 场景 | 强制点 | 机制 |
| --- | --- | --- |
| 远程有标准沙箱工具 | **远程 OS 内核**（与本地同构） | work-hub 按远程平台探测可用 runner（Linux：`bwrap`（后备 landlock-run）；macOS：`sandbox-exec`/Seatbelt；Windows：无 → 直接落入审批），探测结果缓存进主机记录（带 TTL，可强制重探）。执行时用与本地 `dsh-sandbox-local` 同构的 profile 把命令包起来：`bwrap --ro-bind / / --bind <ws> <ws> --chdir <ws> --unshare-all … <cmd>`。**命令自身无法解除约束**，与本地同等强度 |
| 无沙箱，或命令超出沙箱 | **人（审批）** | 复用 DSH 原生 `ctx.approval`：AI 给出指令 → Web 审批卡片展示（主机、工作区、权限级别、完整命令、AI 说明的目的）→ 人批准后执行，拒绝则返回拒绝给模型。审批是人工闸门而非 OS 边界，但**命令先展示后人批准，不存在命令自行绕过** |
| 只读工作区 | work-hub 工具层 | 只暴露读操作，执行一律拒绝（不进入审批） |

**"超出沙箱"的判定（两种互补）**：

1. **静态预检**：命令含网络（`curl`/`nc`/`git clone`…）、守护进程（`nohup &`/`systemctl`）、写工作区外（`/etc`、`/opt`…）、`sudo` 等 → 直接走审批，省一次失败尝试。
2. **profile 先行（主路径）**：先沙箱内执行；沙箱拒绝（文件效应越界）或 runner 失败 → 工具返回结构化结果"该命令超出工作区沙箱"，模型改为提交审批请求。**沙箱本身就是探测器**，无需完整静态分析。

**三档在远程侧的真实含义**：
- `read-only`：仅读工具，执行即拒。
- `workspace-write`：沙箱可用 → 沙箱内执行（等同本地）；沙箱不可用或命令越界 → 审批执行。
- `danger-full-access`：直接执行（可按 DSH preset 惯例配 `never`/`ask`）。

**一致性收益**：本机与远程共用同一套语义——"沙箱可用则沙箱，否则审批"。本机 DSH 沙箱 fail-closed；若本机 runner 缺失，同一审批回退同样适用。

**产品呈现**：每个远程工作区记录执行模式（`sandbox` / `approval` / `read-only`），注入上下文并展示在 UI，模型知道自己处于哪种保障下。

---

## 6. 分阶段实施计划（建议）

| 阶段 | 内容 | 验证点 |
| --- | --- | --- |
| **P0 spike**（✅ 已完成，见 `P0-SPIKE.md`） | 动态插件验证五钩子：① 提示词注入进入真实组装 ✅；② pre-execute 按会话拒绝 ✅；③ storage-domain/workspaceRegistry 持久化 ✅（zod spec 需原生包）；④ fs/write-intent 机制可用、须根 ctx 注册（动态插件不可观察）⚠️；⑤ approval.request Web 审批 ✅ | 五个钩子全部钉死，架构细节据此定稿 |
| **P1 核心包**（✅ 已完成并装载，见 `packages/dsh-workhub/README.md`） | `packages/dsh-workhub`：域（hosts/workhubs/workspaces/bindings）+ `local` 接入 + 三级权限执行（fs/write-intent prepend 拦截 + pre-execute deny）+ 上下文注入 + 历史镜像 + 7 个模型工具；`cordis.patch.yml` 已插入 `workhub` 行（相对路径加载，重启生效） | 独立冒烟 24/24：域 CRUD、跨上下文持久化（真实 zod）、只读写拦截、注入渲染、历史计数、工具注册；装载解析已单独验证 |
| **P2 SSH**（✅ 已完成，本机端到端联调通过） | ssh2（惰性导入，装在包内真实 node_modules，npx 清理不到）、凭据走 `credentialRef`（惰性 getter 规避 apply 竞态）、远程 fs/exec 工具、沙箱探测链（bwrap/sandbox-exec 按平台，60s 缓存）、越界判定（静态预检 + 无沙箱）转 `ctx.approval` 审批；`create_host` 支持 ssh 参数；`workhub_debug` 诊断工具 | 冒烟 37/37 + 本机假 SSH 服务器端到端：probe（sandbox-exec）/read/write/ls（真实 SFTP）/exec（审批批准后真实执行）全部通过；真实主机仅需换地址与凭据 |
| **P3 客户端 UI** | 主机/工作区/权限/历史管理界面（Slot 注册 + client.js 构建） | 浏览器可完成"建 work-hub → 选主机目录 → 设权限" |
| **P4 打磨** | 其他接入方式（MCP 桥接等）、审批体验打磨（批准记忆、批量）、文档与安全说明 | 发布为可安装包 |

工作量粗估：P0 半天～1 天；P1 约 1 周；P2 约 1～2 周；P3 约 1 周；P4 视范围。整体是一个 3～5 周量级的原生插件项目。

---

## 7. 下一步

1. **P0 spike 已完成**（`P0-SPIKE.md`）：五钩子钉死。
2. **P1 核心包已完成**（`packages/dsh-workhub`，冒烟 24/24）：域实体、local 接入、三级权限执行、上下文注入、历史镜像、7 工具；已接线 `cordis.patch.yml`。
3. **真实部署验证已完成（重启后）**：10 个工具在会话中可见并完成 host → work-hub → 工作区 → 绑定全流程；上下文注入进入真实系统提示快照；只读工作区写被 pre-execute 拒绝（错误消息含 work-hub/工作区/主机）；历史镜像随消息递增。**待下次重启生效**：涉及主机显示修复（从工作区推导）+ 删除类工具（`workhub_delete` / `workhub_remove_workspace` / `workhub_remove_host`）。
4. **P2 SSH 已完成**（待重启生效，冒烟 37/37）；下一步 **P3 最小客户端 UI**（用户可见的管理入口）或真实远程主机联调。

P1 装载的两处环境结论：loader 对裸包名按 npx 根 node_modules 解析，相对名按 profile baseUrl 解析且 **Node ESM 不支持目录导入**（行内须写显式 `lib/index.js` 路径）；包内依赖经 `packages/dsh-workhub/node_modules` 软链与运行时同实例。

需要我现在就开始 P0 spike 吗？还是你先对 §5 的权限边界、§6 的阶段划分提出调整？
