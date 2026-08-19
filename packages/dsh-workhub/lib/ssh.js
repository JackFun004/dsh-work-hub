/**
 * SSH 传输层（ssh2 封装）：连接、执行、SFTP 文件读写/列表、沙箱探测。
 *
 * 设计：全部方法挂在返回的 transport 对象上，便于测试时注入 fake transport
 * 直接验证 lib/remote.js 的权限决策矩阵，无需真实远程主机。
 *
 * 凭据：一律经 `credentials.resolve(credentialRef)` 按次解析（换钥即生效），
 * 域中不落任何明文。
 *
 * ssh2 为惰性导入：仅在真正连接时 `import('ssh2')`，模块加载不依赖 ssh2，
 * 冒烟测试（fake transport）与插件装载在 ssh2 缺失时仍可用。
 */
import { credentialRef } from '@deepseek-ai/dsh-credentials'

/** 远程沙箱探测：按平台找标准 runner（与 dsh-sandbox-local 探测链同思路）。 */
export async function probeRemoteSandbox(transport, hostRecord) {
  const probe = 'command -v bwrap 2>/dev/null; command -v sandbox-exec 2>/dev/null; true'
  const res = await transport.exec(hostRecord, probe)
  const out = `${res.stdout}\n${res.stderr}`.trim()
  if (out.includes('bwrap')) return { runner: 'bwrap', available: true, reason: out }
  if (out.includes('sandbox-exec')) return { runner: 'sandbox-exec', available: true, reason: out }
  return { runner: null, available: false, reason: out || 'no runner found' }
}

/** bwrap 工作区可写 profile（镜像 dsh-sandbox-local 的 bwrap 语义）。 */
export function bwrapCommand(workspaceDir, command) {
  const args = [
    'bwrap',
    '--ro-bind', '/', '/',
    '--bind', workspaceDir, workspaceDir,
    '--chdir', workspaceDir,
    '--unshare-all',
    '--die-with-parent',
    'bash', '-c',
    command,
  ]
  return args.map((a) => (a.includes(' ') ? `'${a}'` : a)).join(' ')
}

/** 静态预检：明显超出工作区沙箱的命令 → 直接走审批。 */
const OUT_OF_SCOPE_PATTERNS = [
  /(^|[\s;&|])(curl|wget|nc|ncat|socat|ssh|scp|sftp|git clone|nohup|systemctl|journalctl|sudo|su |docker|kubectl|helm|mkfs|fdisk|parted|dd|reboot|shutdown|halt|passwd|useradd|usermod|chown|chmod|iptables)(\s|$)/,
  /[\s;&|](exit|poweroff|init|mount|umount)(\s|$)/,
  /(&\s*$)|(;\s*(reboot|shutdown|halt|exit)\s*$)/,
]
export function requiresApproval(command) {
  if (typeof command !== 'string' || !command.trim()) return false
  return OUT_OF_SCOPE_PATTERNS.some((re) => re.test(command))
}

/**
 * 创建真实 ssh2 传输。
 * @param deps { credentials?: { resolve(ref): Promise<ResolvedCredential|undefined> } }
 */
export function createSshTransport(deps = {}) {
  async function connect(hostRecord) {
    const { Client } = await import('ssh2')
    const access = hostRecord.access
    if (!access) throw new Error('work-hub: host is not an ssh host (missing access)')
    const ref = access.auth.credentialRef
    // 惰性获取：apply 时 credentials 服务可能尚未就绪（异步激活竞态），每次连接实时取
    const credentials = typeof deps.getCredentials === 'function' ? deps.getCredentials() : deps.credentials
    if (!credentials) {
      throw new Error(`work-hub: credentials service is unavailable (ctx.get('credentials') is undefined)`)
    }
    const cred = await credentials.resolve(credentialRef(ref))
    if (!cred || !cred.value) {
      throw new Error(`work-hub: credential '${ref}' is unresolved for host '${hostRecord.name}' (see ~/.dsh/.credentials.yaml)`)
    }
    const value = cred.value
    const conn = new Client()
    await new Promise((resolve, reject) => {
      const onError = (err) => {
        conn.removeListener('ready', onReady)
        reject(err)
      }
      const onReady = () => {
        conn.removeListener('error', onError)
        resolve(conn)
      }
      conn.once('ready', onReady)
      conn.once('error', onError)
      conn.connect({
        host: access.host,
        port: access.port ?? 22,
        username: access.username,
        readyTimeout: 10000,
        ...(access.auth.type === 'key'
          ? { privateKey: value }
          : { password: value }),
      })
    })
    return conn
  }

  async function withConn(hostRecord, fn) {
    const conn = await connect(hostRecord)
    try {
      return await fn(conn)
    } finally {
      conn.end()
    }
  }

  const transport = {
    async exec(hostRecord, command) {
      return withConn(hostRecord, (conn) =>
        new Promise((resolve, reject) => {
          conn.exec(command, (err, stream) => {
            if (err) return reject(err)
            let stdout = ''
            let stderr = ''
            stream.on('close', (code) => resolve({ code, stdout, stderr }))
            stream.on('data', (d) => {
              stdout += d.toString()
            })
            stream.stderr.on('data', (d) => {
              stderr += d.toString()
            })
          })
        }),
      )
    },

    async readFile(hostRecord, path) {
      return withConn(hostRecord, (conn) =>
        new Promise((resolve, reject) => {
          conn.sftp((err, sftp) => {
            if (err) return reject(err)
            sftp.readFile(path, 'utf8', (err2, data) => (err2 ? reject(err2) : resolve(String(data))))
          })
        }),
      )
    },

    async writeFile(hostRecord, path, content) {
      return withConn(hostRecord, (conn) =>
        new Promise((resolve, reject) => {
          conn.sftp((err, sftp) => {
            if (err) return reject(err)
            sftp.writeFile(path, content, (err2) => (err2 ? reject(err2) : resolve(true)))
          })
        }),
      )
    },

    async listDir(hostRecord, path) {
      return withConn(hostRecord, (conn) =>
        new Promise((resolve, reject) => {
          conn.sftp((err, sftp) => {
            if (err) return reject(err)
            sftp.readdir(path, (err2, list) => {
              if (err2) return reject(err2)
              // 只挑选数字标量字段：e.attrs 是 ssh2-streams Stats 实例，整体展开会带出 undefined/私有字段，
              // 违反工具的 lossless-JSON 输出约束
              const entries = list.map((e) => {
                const a = e.attrs ?? {}
                const out = { name: e.filename }
                if (typeof a.size === 'number') out.size = a.size
                if (typeof a.mode === 'number') out.mode = a.mode
                if (typeof a.uid === 'number') out.uid = a.uid
                if (typeof a.gid === 'number') out.gid = a.gid
                if (typeof a.atime === 'number') out.atime = a.atime
                if (typeof a.mtime === 'number') out.mtime = a.mtime
                return out
              })
              resolve(entries)
            })
          })
        }),
      )
    },
  }

  transport.probeSandbox = (hostRecord) => probeRemoteSandbox(transport, hostRecord)
  return transport
}
