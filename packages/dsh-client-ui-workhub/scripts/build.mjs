#!/usr/bin/env node
/**
 * 构建 client bundle → lib/client.js。
 *
 * 产物格式与 npx 根 @deepseek-ai/dsh-client-ui-* 各包的 lib/client.js 严格对齐：
 *
 *   window.__ModuleLoader__.load({
 *     id: "<package-name>",
 *     factory: (require) => {
 *       var module = { exports: {} };
 *       var exports = module.exports;
 *       Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
 *       var react = require("react");
 *       ... // CJS 正文（esbuild 输出）
 *       return module.exports;
 *     }
 *   });
 *   //# sourceMappingURL=client.js.map
 *
 * 依据（npx 根真实源码）：
 * - @deepseek-ai/dsh-client-ui-message-feedback/lib/client.js（完整示例）
 * - @deepseek-ai/dsh-client-ui-workspace/lib/client.js（首/尾）
 * - @deepseek-ai/dsh-client-modules/lib/client.js：__ModuleLoader__.load 注册
 *   { id, factory }；factory 收到同步 require；require 的 spec 按
 *   seed（react 等，@deepseek-ai/dsh-client-web/lib/index.js getStaticModules）
 *   → static → 图行（/plugins/<id>/client.js）解析。
 *
 * 因此所有运行期依赖必须 external（由浏览器模块表解析），esbuild 不做解析；
 * zod 等不被 seed/图行提供的包不得 import。
 *
 * 用法：node scripts/build.mjs   （需先安装 devDependency esbuild）
 */
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const id = pkg.name

const banner = [
  'window.__ModuleLoader__.load({',
  '\tid: ' + JSON.stringify(id) + ',',
  '\tfactory: (require) => {',
  '\t\tvar module = { exports: {} };',
  '\t\tvar exports = module.exports;',
  '\t\tObject.defineProperty(exports, Symbol.toStringTag, { value: "Module" });',
].join('\n')

const footer = ['\t\treturn module.exports;', '\t}', '});'].join('\n')

await build({
  entryPoints: [join(root, 'src/index.js')],
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: ['es2020'],
  outfile: join(root, 'lib/client.js'),
  sourcemap: true,
  // 运行期依赖一律 external：浏览器侧 __ModuleLoader__ 按 seed/图行解析。
  external: [
    'react',
    'react/jsx-runtime',
    'react-dom',
    'react-dom/client',
    '@deepseek-ai/cordis',
    '@deepseek-ai/dsh-client-ui-slots',
    '@deepseek-ai/dsh-client-web-react',
    '@deepseek-ai/dsh-client-ui-primitives',
    '@deepseek-ai/dsh-client-runtime/client',
  ],
  logLevel: 'info',
  banner: { js: banner },
  footer: { js: footer },
})
