# dsh-client-ui-workhub

work-hub 的 Settings 管理页（P3，纯 Client UI 包）。在 `settings.section` 注册一节
「Work Hub」：列出 hosts / work-hubs / workspaces / 归属摘要，支持创建 host（local）、
创建 work-hub、添加/移除工作区。会话归属由 host 端按 cwd 自动推导，UI 无绑定概念。
所有读写经 Host Remote `workhub/*`（`packages/dsh-workhub/lib/rpc-service.js`）落地持久域。

## 目录

```
package.json          dsh.client 声明 + exports["./client"]
lib/index.js          Host 加载桩（空 apply，纯 UI 插件）
lib/client.js         ← 构建产物（node scripts/build.mjs 生成，勿手改）
src/index.js          页面源码（纯 JS + React.createElement，无 JSX/TS）
scripts/build.mjs     esbuild 构建（严格对齐 __ModuleLoader__ 格式）
```

## 机制（源码依据，npx 根）

| 点 | 依据 |
| --- | --- |
| bundle 格式 `window.__ModuleLoader__.load({ id, factory })` | `@deepseek-ai/dsh-client-ui-message-feedback/lib/client.js`（完整）、`@deepseek-ai/dsh-client-ui-workspace/lib/client.js`（首/尾） |
| 模块解析：seed（react 等）→ 图行 `/plugins/<id>/client.js` | `@deepseek-ai/dsh-client-modules/lib/client.js`（makeRequire）、`@deepseek-ai/dsh-client-web/lib/index.js`（getStaticModules） |
| 槽注册 `settings.section`（list/root；id+order+label；inject 面打进 props） | `@deepseek-ai/dsh-client-ui-settings-general/lib/client.js`（589-599 行）、`@deepseek-ai/dsh-client-web-react/lib/index.js`（standardKit/renderEntry） |
| 当前会话 ID `useSessions((s) => s.current)` | `@deepseek-ai/dsh-client-runtime/lib/client.js`（buildListSnapshot 的 `current` 字段） |
| Host RPC 统一通道 `connection.rpc.call('/api', 'workhub/<m>', { args })` | `@deepseek-ai/dsh-client-connection/lib/client.js`（createWebConnectionRpc）；Host 端 `@deepseek-ai/dsh-api-gateway/lib/index.js`（TypertGatewayService 对带 `typertRemote` + `@Remote` 标记的服务做 SRC 反射，无需 `typert.host.js`） |

## 构建

```bash
cd packages/dsh-client-ui-workhub
npm install --no-save esbuild        # 或加入 devDependencies 后 npm install
node scripts/build.mjs               # 产出 lib/client.js (+ .map)
```

> 装载前**必须**先构建：`dsh-client-modules` 在启动时若发现 `dsh.client` 声明但
> `exports["./client"]` 文件缺失，会以 `MissingClientBundleError` 阻止激活
> （`@deepseek-ai/dsh-client-modules/lib/index.js` initialBundleRevision）。

## 装载（需重启 `dsh web` 生效）

**推荐**：直接用 `dsh-workhub-installer` 一键装载（`packages/dsh-workhub-installer`，
跨平台 junction/符号链接，幂等）——它会同时处理下面 1、2 两步：

```bash
npm exec --yes --package=<repo>/packages/dsh-workhub-installer -- \
  dsh-workhub-install --profile web --source <repo>/packages
```

等效手工配置：

### 1. 软链包（两处）

```bash
# profile plugins 目录（与 dsh-workhub 同款组织方式）
ln -s <repo>/packages/dsh-client-ui-workhub \
      ~/.dsh/profiles/web/plugins/dsh-client-ui-workhub

# 包名可解析（loader 的 entry name 必须是包名，client-modules/typert-loader 用它
# 做 require.resolve("dsh-client-ui-workhub/package.json")；与 @deepseek-ai/*
# 一致放在共享 node_modules 软链农场）
ln -s <repo>/packages/dsh-client-ui-workhub \
      ~/.dsh/profiles/node_modules/dsh-client-ui-workhub
```

### 2. cordis.patch.yml 追加行

```yaml
- insert:
    - id: ui-workhub
      name: 'dsh-client-ui-workhub'
```

### 3. 包内依赖解析（构建/运行）

运行时 `react` 等由浏览器 seed 提供，不需要包内 node_modules；构建 esbuild 只需
`esbuild` 自身。仓库内已按 dsh-workhub 同款预建软链（供编辑器/工具解析）：

```
packages/dsh-client-ui-workhub/node_modules/@deepseek-ai -> <npx 根>/node_modules/@deepseek-ai
packages/dsh-client-ui-workhub/node_modules/react      -> <npx 根>/node_modules/react
```

## Host 侧配套（已随 P3 落地）

`packages/dsh-workhub`：
- `lib/rpc-service.js`（新）：`WorkhubService extends TypertRemoteService`，方法
  `@Remote` 标记：`listAll` / `status` / `createHost` / `createWorkHub` /
  `addWorkspace` / `removeWorkspace` / `bindSession`；复用 `createEntityLayer`。
- `lib/entities.js`：`workHubOf()`/`listBindings()` 由 `workhubs.sessions` 索引反查推导
  （`bindings` 表停用写入；`bindSession` 保留为兼容入口）。
- `lib/index.js`：`createWorkhubService(ctx, entities)` 一行接入（fiber 卸载自动注销）。
- `package.json`：新增依赖 `@deepseek-ai/dsh-typert-protocol`（包内 `node_modules`
  的 `@deepseek-ai` 软链已指向 npx 根，运行时可直接解析）。

Host 端无需生成 `typert.host.js` / 导出 `./typert`：`dsh-api-gateway` 的
`TypertGatewayService.collectSrcClaims` 在首次 `/api` 调用时对根 ctx 上带
`typertRemote` 绑定 + Remote 标记的服务做 SRC 反射自动认领端点
（`@deepseek-ai/dsh-api-gateway/lib/index.js` 66-85、136-212 行）。
