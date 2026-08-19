/**
 * work-hub 凭据管理（对接 DSH credentials 服务与 ~/.dsh/.credentials.yaml）。
 *
 * 约定：YAML 键名 = `{凭据名}_SERVER_KEY`（SSH 密钥）或 `{凭据名}_PSW_CREDENTIAL`
 * （口令）；凭据名限 `[A-Za-z_][A-Za-z0-9_]*`（保证合成后的键名也是合法 ref）。
 * 列出：服务无列键 API → 直接读 YAML 并按约定后缀过滤；
 * 写入：走官方 `credentials.set`（跨进程写锁 + 原子写 + watcher 热发布）。
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import YAML from 'js-yaml'
import { credentialRef } from '@deepseek-ai/dsh-credentials'

export const CRED_KEY_SUFFIX = { key: '_SERVER_KEY_CREDENTIAL', password: '_SERVER_PSW_CREDENTIAL' }
export const CRED_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

export function credentialsFile() {
  return join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), '.credentials.yaml')
}

/** 由凭据名与类型合成 YAML 键名。 */
export function credRefOf(name, type) {
  return `${name}${CRED_KEY_SUFFIX[type]}`
}

/** 列出符合 work-hub 约定的既有凭据：[{ name, type, ref }]。文件缺失/解析失败 → []。 */
export function listWorkhubCredentials() {
  let doc = {}
  try {
    doc = YAML.load(readFileSync(credentialsFile(), 'utf8')) ?? {}
  } catch {
    return []
  }
  if (typeof doc !== 'object' || doc === null) return []
  const out = []
  for (const [ref, value] of Object.entries(doc)) {
    if (value === undefined || value === null || value === '') continue
    const m = /^(.*)_(SERVER_KEY_CREDENTIAL|SERVER_PSW_CREDENTIAL)$/.exec(ref)
    if (!m) continue
    out.push({ name: m[1], type: m[2] === 'SERVER_KEY_CREDENTIAL' ? 'key' : 'password', ref })
  }
  return out
}

/**
 * 添加凭据：校验凭据名/类型 → 取口令或读密钥文件 → 检查重名 → credentials.set。
 * @param credentials - DSH credentials 服务（ctx.get('credentials')）。
 * @returns { name, type, ref }
 */
export async function addWorkhubCredential(credentials, { name, type, password, keyFilePath } = {}) {
  if (typeof name !== 'string' || !CRED_NAME_RE.test(name)) {
    throw new Error('work-hub: credential name must match /^[A-Za-z_][A-Za-z0-9_]*$/')
  }
  if (type !== 'key' && type !== 'password') {
    throw new Error('work-hub: credential type must be "key" or "password"')
  }
  if (!credentials) throw new Error('work-hub: credentials service unavailable')
  const ref = credRefOf(name, type)
  // 先查重（fail fast，避免重复读密钥文件）
  try {
    const info = await credentials.describe(credentialRef(ref))
    if (info && info.available === true) {
      throw new Error(`work-hub: credential '${ref}' already exists`)
    }
  } catch (err) {
    if (/already exists/.test(String(err?.message ?? err))) throw err
    // describe 失败（如键名非法）→ 放行到 set 统一报错
  }
  let value
  if (type === 'key') {
    if (typeof keyFilePath !== 'string' || keyFilePath === '') {
      throw new Error('work-hub: keyFilePath is required for key credentials')
    }
    try {
      value = readFileSync(keyFilePath, 'utf8')
    } catch (err) {
      throw new Error(`work-hub: cannot read key file '${keyFilePath}': ${String(err?.message ?? err)}`)
    }
    if (!value.trim()) throw new Error('work-hub: key file is empty')
  } else {
    if (typeof password !== 'string' || password === '') {
      throw new Error('work-hub: password is required for password credentials')
    }
    value = password
  }
  await credentials.set(credentialRef(ref), value)
  return { name, type, ref }
}
