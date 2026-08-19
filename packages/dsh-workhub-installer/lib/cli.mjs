#!/usr/bin/env node
/**
 * dsh-workhub-installer — work-hub 插件一键安装器（跨平台：Windows / macOS / Linux）。
 *
 * 用法：
 *   npx dsh-workhub-install [--profile web] [--source <packages-root>] [--skip-ssh2]
 *
 * 做四件事（全部幂等，重复执行安全）：
 *   1. `~/.dsh/profiles/<profile>/plugins/` 下建 dsh-workhub、dsh-client-ui-workhub
 *      目录链接（Windows 用 junction、POSIX 用符号链接——都不需要管理员权限）；
 *   2. `~/.dsh/profiles/node_modules/` 下建 dsh-client-ui-workhub 链接
 *      （client-modules 按包名 require.resolve 用）；
 *   3. `cordis.patch.yml` 幂等追加 workhub + ui-workhub 两个 insert 行；
 *   4. 确保 dsh-workhub 包内可解析 ssh2（P2 远程用；惰性导入，缺失不影响装载，
 *      仅远程主机功能不可用，缺失时给出提示；`--skip-ssh2` 可跳过）。
 *
 * 链接源解析（按优先级）：
 *   a) `--source <dir>`：dir 内含 dsh-workhub / dsh-client-ui-workhub 两个包目录；
 *   b) 本包两个兄弟目录（仓库布局 packages/ 下三个包并列）；
 *   c) 发布场景：经 createRequire 解析已安装的 'dsh-workhub' / 'dsh-client-ui-workhub'。
 *
 * 生效：重装/更新后需重启 `dsh web`（loader 只在启动时读组成）。
 * 卸载：删除上述链接与 cordis.patch.yml 中对应 insert 行即可。
 */
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync, rmSync, cpSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACKAGES_ROOT = resolve(HERE, '..')
const DSH_HOME = process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? process.env.HOME ?? tmpdir(), '.dsh')
const WORKHUB = 'dsh-workhub'
const CLIENT_UI = 'dsh-client-ui-workhub'
const HOST_ROW_ID = 'workhub' // 与插件自身 name 一致（README 约定）
const UI_ROW_ID = 'ui-workhub'
const PATCH_MARKER = `- id: ${HOST_ROW_ID}`

function parseArgs(argv) {
  const out = { profile: 'web', source: undefined, skipSsh2: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--profile') out.profile = argv[++i]
    else if (a === '--source') out.source = argv[++i]
    else if (a === '--skip-ssh2') out.skipSsh2 = true
    else if (a === '--help' || a === '-h') {
      out.help = true
    }
  }
  return out
}

/** 目录链接：Windows junction（无需管理员），POSIX 符号链接。返回 'created' | 'exists'。 */
function linkDir(target, linkPath) {
  if (existsSync(linkPath)) return 'exists'
  mkdirSync(dirname(linkPath), { recursive: true })
  const type = process.platform === 'win32' ? 'junction' : 'dir'
  symlinkSync(target, linkPath, type)
  return 'created'
}

/** 解析两个插件包目录。找不到任一包则抛错。 */
function resolvePackages(source) {
  const candidates = []
  if (source) candidates.push(resolve(source))
  candidates.push(PACKAGES_ROOT)
  for (const root of candidates) {
    const wh = join(root, WORKHUB)
    const ui = join(root, CLIENT_UI)
    if (existsSync(join(wh, 'package.json')) && existsSync(join(ui, 'package.json'))) {
      return { workhub: wh, clientUi: ui, sourceRoot: root }
    }
  }
  // 发布场景：包作为本安装器依赖被安装
  const require = createRequire(import.meta.url)
  try {
    const wh = dirname(require.resolve(`${WORKHUB}/package.json`))
    const ui = dirname(require.resolve(`${CLIENT_UI}/package.json`))
    return { workhub: wh, clientUi: ui, sourceRoot: dirname(wh) }
  } catch {
    /* fall through */
  }
  throw new Error(
    `cannot locate plugin packages: pass --source <packages-root> (dir containing '${WORKHUB}' and '${CLIENT_UI}')`,
  )
}

/** cordis.patch.yml 幂等追加两个 insert 行（文件缺失则创建）。 */
function patchCordis(profileDir) {
  const file = join(profileDir, 'cordis.patch.yml')
  const block = [
    '',
    '# work-hub 插件（dsh-workhub + dsh-client-ui-workhub）— dsh-workhub-installer 写入，可重复执行',
    '- insert:',
    `    - id: ${HOST_ROW_ID}`,
    `      name: './plugins/${WORKHUB}/lib/index.js'`,
    '',
    `    - id: ${UI_ROW_ID}`,
    `      name: '${CLIENT_UI}'`,
    '',
    '# 权限选择器改为 work-hub 逻辑：禁用原生 /permission 的 client UI 行',
    '# （输入框下方权限控制由 ui-workhub 的 /workhub-permission 接管）',
    '- id: ui-permission',
    '  disabled: true',
    '',
  ].join('\n')
  let text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  if (text.includes(PATCH_MARKER)) return { file, action: 'skip' }
  if (text.length > 0 && !text.endsWith('\n')) text += '\n'
  writeFileSync(file, text + block, 'utf8')
  return { file, action: 'patched' }
}

/** 确保 dsh-workhub 包内可解析 ssh2（纯 JS 树，--ignore-scripts 免编译）。 */
function ensureSsh2(workhubPkgDir) {
  const nm = join(workhubPkgDir, 'node_modules')
  if (existsSync(join(nm, 'ssh2'))) return { ok: true, action: 'exists' }
  const scratch = join(tmpdir(), `wh-install-ssh2-${process.pid}`)
  const cache = join(tmpdir(), 'wh-install-npm-cache')
  try {
    mkdirSync(scratch, { recursive: true })
    mkdirSync(cache, { recursive: true })
    const res = spawnSync(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      ['install', '--prefix', scratch, '--no-save', '--cache', cache, '--loglevel=error', '--no-audit', '--no-fund', '--ignore-scripts', 'ssh2@^1.16.0'],
      { stdio: 'ignore', timeout: 180000 },
    )
    if (res.status !== 0) throw new Error(`npm install ssh2 failed (exit ${res.status})`)
    mkdirSync(nm, { recursive: true })
    for (const entry of readdirSync(join(scratch, 'node_modules'))) {
      const src = join(scratch, 'node_modules', entry)
      if (entry.startsWith('.') || entry === '.bin') continue
      const dst = join(nm, entry)
      if (!existsSync(dst)) cpSync(src, dst, { recursive: true })
    }
    return { ok: true, action: 'installed' }
  } catch (err) {
    return { ok: false, action: 'failed', reason: String(err?.message ?? err) }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(`dsh-workhub-install — one-command work-hub plugin installer

Usage:
  npx dsh-workhub-install [--profile <name>] [--source <packages-root>] [--skip-ssh2]

Options:
  --profile <name>       target dsh profile (default: web)
  --source <dir>         directory containing the dsh-workhub and
                         dsh-client-ui-workhub packages (default: sibling dirs)
  --skip-ssh2            do not attempt to install ssh2 for remote hosts
  -h, --help             show this help

Idempotent: safe to re-run. Restart 'dsh web' afterwards.`)
    return 0
  }

  const profileDir = join(DSH_HOME, 'profiles', args.profile)
  const { workhub, clientUi, sourceRoot } = resolvePackages(args.source)
  const farmDir = join(DSH_HOME, 'profiles', 'node_modules')
  const pluginsDir = join(profileDir, 'plugins')

  console.log(`dsh-workhub-installer`)
  console.log(`  dsh home : ${DSH_HOME}`)
  console.log(`  profile  : ${args.profile} (${profileDir})`)
  console.log(`  source   : ${sourceRoot}`)

  const report = []
  report.push(['plugins/dsh-workhub', linkDir(workhub, join(pluginsDir, WORKHUB))])
  report.push(['plugins/dsh-client-ui-workhub', linkDir(clientUi, join(pluginsDir, CLIENT_UI))])
  report.push(['profiles/node_modules/dsh-client-ui-workhub', linkDir(clientUi, join(farmDir, CLIENT_UI))])

  const patch = patchCordis(profileDir)
  report.push([`cordis.patch.yml (${patch.action === 'patched' ? 'patched' : 'already patched'})`, patch.action === 'patched' ? 'patched' : 'skip'])

  if (!args.skipSsh2) {
    const ssh = ensureSsh2(workhub)
    report.push(['ssh2 (P2 remote)', ssh.action === 'exists' ? 'exists' : ssh.action === 'installed' ? 'installed' : `failed — ${ssh.reason}`])
  }

  for (const [what, how] of report) console.log(`  ${how === 'created' || how === 'patched' || how === 'installed' ? '+' : '='} ${what}: ${how}`)

  console.log('')
  console.log('Done. Restart `dsh web` for the plugin to load (loader reads the composition at startup).')
  console.log('After restart: Settings → Work Hub shows a default local host; existing native workspaces')
  console.log('are auto-migrated into same-name work-hubs with their sessions.')
  return 0
}

try {
  process.exitCode = main()
} catch (err) {
  console.error(`dsh-workhub-installer error: ${err?.message ?? err}`)
  process.exitCode = 1
}
