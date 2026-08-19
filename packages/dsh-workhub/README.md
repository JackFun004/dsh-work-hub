# dsh-workhub

work-hub 的 DSH 原生插件（Host 端，P1 本机 + P2 SSH）。

## 能力

- **持久域** `workhub`（storage-domain，`~/.dsh/storages/workhub.json`）：
  - `hosts`：主机（`local` / `ssh`；`access` 字段为 ssh 接入参数，凭据走 `credentialRef`）
  - `workhubs`：work-hub（含对话历史索引 `sessions`）
  - `workspaces`：工作区（host + 目录 + 三级权限 `read-only | workspace-write | danger-full-access`）
  - `bindings`：会话 ↔ work-hub 归属（**已停用写入**，保留表结构兼容；归属统一由
    `workhubs.sessions` 索引反查 + `session/event` 按 cwd 自动推导）
- **工具**（模型可见）：
  - 管理：`workhub_status` / `workhub_list_hosts` / `workhub_create_host`（local|ssh）/ `workhub_remove_host` /
    `workhub_list` / `workhub_create` / `workhub_delete` / `workhub_add_workspace` / `workhub_remove_workspace` / `workhub_bind`
  - 远程（ssh）：`workhub_exec` / `workhub_read` / `workhub_write` / `workhub_ls` / `workhub_probe`
- **权限执行（本机）**：
  - `fs/write-intent`、`fs/edit-intent` 以 `prepend` 先于单槽位观察策略执行，只读工作区内写/编辑直接抛错拒绝；
  - `tools/pre-execute` 对 write/edit 工具按 `file_path` 预检拒绝；
  - 会话沙箱（workspace-write）本身已阻止对会话工作区根之外目录的写入。
- **权限执行（远程，P2）**：read-only 拒绝执行/写；workspace-write 沙箱优先（bwrap 包装，与本地同构），
  静态预检越界或远程无沙箱 → `ctx.approval` 审批（AI 给指令、人批准后执行）；danger-full-access 直接执行。
  `workhub_probe` 探测远程沙箱 runner（结果内存缓存 60s）。
- **上下文注入**：按会话归属注册 `systemPrompt.context`（`workhub.context`），每次组装渲染当前 work-hub
  的工作区/主机（含类型）/权限/历史摘要；`tools/pre-execute` 自愈——重启后已归属会话再次活动即自动恢复注入。
- **历史镜像**：`session/event` 对尚无归属的会话按 `session.cwd` 自动归属（工作区目录或锚定会话目录
  `$DSH_HOME/workhub/<hubId>`），并对 `user/message`、`assistant/message` 计数。

## 本机联调（无真实远程主机时）

`scripts/ssh-test-server.mjs` 基于 ssh2 Server API 的假 SSH 服务器（密码 test/testpass，
root=/tmp/wh-remote-ws，exec 真实执行、SFTP 真实读写、路径限根内）。启动：

```bash
ssh-keygen -t ed25519 -N '' -f /tmp/wh-test-hostkey   # 首次
node scripts/ssh-test-server.mjs                        # 或 python3 -c "...start_new_session=True..." 脱离会话进程树
```

凭据：`~/.dsh/.credentials.yaml` 加 `WH_LOCAL_TEST: testpass`（**重启 dsh web 前配好**，进程启动时加载）。

已知教训：① npx 每次启动会清 npx 根 node_modules 的树外包 → ssh2 放包内真实 node_modules；
② credentials 服务在 apply 时有异步激活竞态 → 传输层用惰性 getter；③ 假服务器 READDIR 必须
跟踪位置并返回 EOF，否则 ssh2 客户端循环读取导致 OOM；④ `/tmp` 与 `/private/tmp` 是符号链接，
路径判定用 realpath 统一。

## 装载（一键，跨平台）

**推荐**：用 `dsh-workhub-installer` 一键装载（Windows 用 junction、macOS/Linux 用符号链接，
无需管理员权限；幂等，可重复执行）：

```bash
# 仓库内开发期（--source 指向 packages 根）
npm exec --yes --package=<repo>/packages/dsh-workhub-installer -- \
  dsh-workhub-install --profile web --source <repo>/packages

# 发布后（安装器包携带两个插件依赖）
npx dsh-workhub-install --profile web
```

安装器做四件事（全部幂等）：
1. `~/.dsh/profiles/web/plugins/{dsh-workhub,dsh-client-ui-workhub}` 目录链接；
2. `~/.dsh/profiles/node_modules/dsh-client-ui-workhub` 链接（client-modules 按包名解析）；
3. `cordis.patch.yml` 幂等追加 `workhub` + `ui-workhub` 两个 insert 行；
4. 确保 `dsh-workhub` 包内可解析 `ssh2`（P2 远程；惰性导入，缺失仅远程不可用）。

等效手工配置（已装好时）：

```
~/.dsh/profiles/web/plugins/dsh-workhub -> <repo>/packages/dsh-workhub   （软链/junction）
~/.dsh/profiles/web/plugins/dsh-client-ui-workhub -> <repo>/packages/dsh-client-ui-workhub
~/.dsh/profiles/node_modules/dsh-client-ui-workhub -> <repo>/packages/dsh-client-ui-workhub
~/.dsh/profiles/web/cordis.patch.yml:
  - insert:
      - id: workhub
        name: './plugins/dsh-workhub/lib/index.js'
      - id: ui-workhub
        name: 'dsh-client-ui-workhub'
```

生效需重启 `dsh web`（loader 只在启动时读组成）。

## 启动引导（默认本机 + 旧 workspace 自动迁移）

插件 apply 时自动执行（`lib/bootstrap.js`，幂等可重复跑）：

1. **默认本机**：hosts 表为空时自动创建 `本机`（type=local）——装好即有一台可用主机，
   设置页不再引导"添加主机"。
2. **workspace 迁移**：对 workspaceRegistry 中每个既有原生 workspace：
   - 建同名 work-hub（同标题已存在或该目录已登记则复用，改名也不重复建）；
   - 把其目录登记为该 hub 的本机工作区（`workspace-write`）；
   - 把其会话并入该 hub 的会话索引（两路取并：registry `sessionIds` +
     `sessionPersistence.list()` 按 cwd 精确匹配兜底）——旧会话立即出现在左侧
     work-hub 列表，无需手工绑定。
3. registry 在 apply 时可能尚未完成 init：引导会短轮询补跑（500ms~4s），并在每次
   工具调用/会话事件时惰性重试；最终结果打印 `[workhub] bootstrap: ...` 日志。

UI 侧不再显示"快速开始"三步引导（`dsh-client-ui-workhub` 已移除 StepGuide）。

## P3：Client 可调 RPC 层（dsh-client-ui-workhub 配套）

- `lib/rpc-service.js`（新）：`WorkhubService extends TypertRemoteService`
  （`@deepseek-ai/dsh-typert-protocol`），方法用 `Remote(exportName)` 装饰器标记
  （纯 JS 复刻 TS 编译产物的 `__esDecorate`/`__runInitializers` helper，
  见 `dsh-message-feedback/lib/index.js` 同款）。暴露端点：
  `workhub/listAll`、`workhub/status`、`workhub/createHost`、`workhub/createWorkHub`、
  `workhub/addWorkspace`、`workhub/removeWorkspace`、`workhub/bindSession`。
- Host 端无需生成 `typert.host.js` / 导出 `./typert`：`dsh-api-gateway` 的
  `TypertGatewayService.collectSrcClaims` 在首次 `/api` 调用时对根 ctx 上带
  `typertRemote` 绑定 + Remote 标记的服务做 SRC 反射自动认领端点
  （`@deepseek-ai/dsh-api-gateway/lib/index.js`）。SRC 约束：方法参数须为简单
  标识符（wire 名 = 参数名），本层统一 `request` 参数。
- `lib/entities.js`：`workHubOf()`/`listBindings()` 由 `workhubs.sessions` 索引反查推导
  （`bindings` 表停用写入；`bindSession` 保留为 merge 语义的兼容入口）；`lib/index.js` 在 apply 里
  `createWorkhubService(ctx, entities)` 接入（fiber 卸载自动注销）。
- `package.json` 新增依赖 `@deepseek-ai/dsh-typert-protocol`。
- Client 端装载见 `packages/dsh-client-ui-workhub/README.md`（settings.section 注册 +
  经 `connection.rpc.call('/api', ...)` 统一通道调用）。

## 开发

```bash
node scripts/smoke.mjs   # 独立冒烟（24 项断言）：域 CRUD/跨上下文持久化/写拦截/注入渲染/历史/工具注册
```

依赖解析：`packages/dsh-workhub/node_modules` 为指向 npx 根 node_modules 的软链
（保证 zod / @deepseek-ai/* 与运行时同实例同版本）。仓库根 `node_modules` 同款软链供脚本使用。

## 已知边界（P1/P2）

- `workhub_add_workspace` 的只读路径判定为字符串前缀（规范化绝对路径）；符号链接别名场景待后续。
- 远程 `workspace-write` 的沙箱强制依赖远程已有 bwrap；无沙箱时审批是人工闸门而非 OS 边界。
- ssh2 为惰性导入：插件装载不依赖它，但远程连接需要 `ssh2` 已装入 loader 解析域（npx 根 node_modules）。
- 只读工作区若位于会话沙箱根之内，`bash > 文件` 类写入只能靠 pre-execute 启发式——不承诺。
- 远程主机（ssh）凭据引用 `~/.dsh/.credentials.yaml` 的键；解析失败时报"credential unresolved"。

## P1 已知边界（历史）

- `workhub_add_workspace` 的只读路径判定为字符串前缀（规范化绝对路径）；符号链接别名场景待 P1.5。
- 只读工作区若位于会话沙箱根之内，`bash > 文件` 类写入只能靠 pre-execute 启发式——不承诺
  （沙箱根之外的只读工作区由会话沙箱直接保证）。
- 远程主机（ssh）、远程沙箱探测、审批回退为 P2。
