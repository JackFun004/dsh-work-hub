/**
 * Work Hub 管理页（P3）— Host 加载桩（纯 UI 插件）。
 *
 * 空 apply 让该包能作为 loader entry 出现在 host 组成层；浏览器半区经
 * `exports["./client"]` + package.json 的 `dsh.client` 声明装载。
 * 模式同 @deepseek-ai/dsh-client-ui-message-feedback/lib/index.js
 * （npx 根真实源码）。
 */
export function apply() {}
