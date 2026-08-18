/**
 * 本机假 SSH 服务器（用于无真实远程主机时的端到端联调）。
 *
 * 基于 ssh2 的 Server API：密码认证 test/testpass，exec 用 /bin/sh -c 真实执行，
 * SFTP 读写/列目录以 ROOT 为根（越界一律 FAILURE）。仅供本地测试。
 *
 * 用法：
 *   ssh-keygen -t ed25519 -N '' -f /tmp/wh-test-hostkey
 *   node scripts/ssh-test-server.mjs  [port 默认 2222]  [root 默认 /tmp/wh-remote-ws]
 */
import { readFileSync, openSync, readSync, writeSync, closeSync, readdirSync, statSync, constants, mkdirSync, rmSync, realpathSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { timingSafeEqual } from 'node:crypto'
// 从插件包的真实 node_modules 导入 ssh2（npx 每次启动 dsh web 会清理 npx 根里的树外包，包内最稳）。
import ssh2 from '../packages/dsh-workhub/node_modules/ssh2/lib/index.js'

const { Server } = ssh2

// ssh2 1.16 主模块不再导出 sftp 常量；SFTP v3 协议值在此定义（与 ssh2-streams 一致）。
const OPEN_MODE = { READ: 1, WRITE: 2, APPEND: 4, CREAT: 8, TRUNC: 16, EXCL: 32 }
const STATUS_CODE = {
  OK: 0, EOF: 1, NO_SUCH_FILE: 2, PERMISSION_DENIED: 3, FAILURE: 4,
  BAD_MESSAGE: 5, NO_CONNECTION: 6, CONNECTION_LOST: 7, OP_UNSUPPORTED: 8,
}

const PORT = Number(process.argv[2] ?? 2222)
// 统一 canonical 路径空间（macOS /tmp -> /private/tmp），与 work-hub realpath 后的工作区 dir 一致
const ROOT = realpathSync(process.argv[3] ?? '/tmp/wh-remote-ws')
mkdirSync(ROOT, { recursive: true })

const USER = 'test'
const PASS = 'testpass'

function checkValue(input, allowed) {
  const autoReject = input.length !== allowed.length
  if (autoReject) allowed = input
  const isMatch = timingSafeEqual(input, allowed)
  return !autoReject && isMatch
}

function withinRoot(p) {
  const abs = resolve(p)
  return abs === ROOT || abs.startsWith(ROOT + '/')
}

new Server(
  { hostKeys: [readFileSync('/tmp/wh-test-hostkey')] },
  (client) => {
    client.on('authentication', (ctx) => {
      if (ctx.username !== USER || ctx.method !== 'password' || !checkValue(Buffer.from(ctx.password), Buffer.from(PASS))) {
        return ctx.reject()
      }
      ctx.accept()
    })

    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept()

        // ---- exec：/bin/sh -c 真实执行 ----
        session.on('exec', (acceptExec, rejectExec, info) => {
          const stream = acceptExec()
          execFile('/bin/sh', ['-c', info.command], { timeout: 20000 }, (err, stdout, stderr) => {
            const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0
            if (stdout) stream.write(stdout)
            if (stderr) stream.stderr.write(stderr)
            stream.exit(code)
            stream.end()
          })
        })
        session.on('pty', (acceptPty) => acceptPty())

        // ---- SFTP：真实文件系统，根限定 ROOT ----
        session.on('sftp', (acceptSftp) => {
          const sftp = acceptSftp()
          const log = (name, ...rest) => console.log(`[sftp] ${name}`, ...rest.map((x) => (typeof x === 'object' ? JSON.stringify(x) : x)))
          for (const ev of ['OPEN', 'READ', 'WRITE', 'CLOSE', 'STAT', 'FSTAT', 'OPENDIR', 'READDIR', 'REALPATH', 'REMOVE', 'MKDIR', 'RMDIR', 'RENAME']) {
            sftp.on(ev, (...args) => log(ev, ...args.slice(0, 3)))
          }
          const handles = new Map()
          let handleCount = 1

          const fail = (reqid) => sftp.status(reqid, STATUS_CODE.FAILURE)

          sftp.on('OPEN', (reqid, filename, flags, attrs) => {
            if (!withinRoot(filename)) return fail(reqid)
            let f = 'r'
            if (flags & OPEN_MODE.WRITE) {
              if (flags & OPEN_MODE.APPEND) f = 'a'
              else if (flags & OPEN_MODE.TRUNC) f = 'w'
              else f = 'r+'
            }
            try {
              const fd = openSync(filename, f, 0o600)
              const handle = Buffer.alloc(4)
              handle.writeUInt32BE(handleCount, 0, true)
              handles.set(handleCount++, fd)
              sftp.handle(reqid, handle)
            } catch (err) {
              console.log('[sftp] OPEN error:', filename, 'f=', f, '->', err.message)
              sftp.status(reqid, err.code === 'ENOENT' ? STATUS_CODE.NO_SUCH_FILE : STATUS_CODE.FAILURE)
            }
          })

          sftp.on('READ', (reqid, handle, offset, length) => {
            const fd = handles.get(handle.readUInt32BE(0, true))
            if (fd === undefined) return fail(reqid)
            const buf = Buffer.alloc(length)
            try {
              const n = readSync(fd, buf, 0, length, offset)
              if (n === 0) return sftp.status(reqid, STATUS_CODE.EOF)
              sftp.data(reqid, buf.subarray(0, n))
            } catch {
              fail(reqid)
            }
          })

          sftp.on('WRITE', (reqid, handle, offset, data) => {
            const fd = handles.get(handle.readUInt32BE(0, true))
            if (fd === undefined) return fail(reqid)
            try {
              writeSync(fd, data, 0, data.length, offset)
              sftp.status(reqid, STATUS_CODE.OK)
            } catch {
              fail(reqid)
            }
          })

          sftp.on('CLOSE', (reqid, handle) => {
            const fd = handles.get(handle.readUInt32BE(0, true))
            if (fd === undefined) return fail(reqid)
            try {
              closeSync(fd)
            } catch {
              /* ignore */
            }
            handles.delete(handle.readUInt32BE(0, true))
            sftp.status(reqid, STATUS_CODE.OK)
          })

          const attrsOf = (st) => ({
            mode: st.mode,
            uid: st.uid,
            gid: st.gid,
            size: st.size,
            atime: Math.floor(st.atimeMs / 1000),
            mtime: Math.floor(st.mtimeMs / 1000),
          })

          sftp.on('STAT', (reqid, path) => {
            if (!withinRoot(path)) return fail(reqid)
            try {
              sftp.attrs(reqid, attrsOf(statSync(path)))
            } catch (err) {
              sftp.status(reqid, err.code === 'ENOENT' ? STATUS_CODE.NO_SUCH_FILE : STATUS_CODE.FAILURE)
            }
          })
          sftp.on('FSTAT', (reqid, handle) => {
            const fd = handles.get(handle.readUInt32BE(0, true))
            if (fd === undefined) return fail(reqid)
            try {
              sftp.attrs(reqid, attrsOf(statSync(`/dev/fd/${fd}`)))
            } catch {
              fail(reqid)
            }
          })

          sftp.on('OPENDIR', (reqid, path) => {
            if (!withinRoot(path)) return fail(reqid)
            try {
              const handle = Buffer.alloc(4)
              handle.writeUInt32BE(handleCount, 0, true)
              // 关键：记录读取位置；ssh2 客户端会循环 READDIR 直到收到 EOF，必须跟踪位置并在末尾发 EOF
              handles.set(handleCount++, { dir: path, pos: 0 })
              sftp.handle(reqid, handle)
            } catch {
              fail(reqid)
            }
          })

          sftp.on('READDIR', (reqid, handle) => {
            const entry = handles.get(handle.readUInt32BE(0, true))
            if (!entry?.dir) return fail(reqid)
            try {
              const all = readdirSync(entry.dir)
              const batch = all.slice(entry.pos, entry.pos + 100)
              entry.pos += batch.length
              if (batch.length === 0) return sftp.status(reqid, STATUS_CODE.EOF)
              const names = batch.map((name) => {
                const st = statSync(join(entry.dir, name))
                return { filename: name, longname: '', attrs: attrsOf(st) }
              })
              sftp.name(reqid, names)
            } catch (err) {
              sftp.status(reqid, err.code === 'ENOENT' ? STATUS_CODE.NO_SUCH_FILE : STATUS_CODE.FAILURE)
            }
          })

          sftp.on('REALPATH', (reqid, path) => {
            const abs = resolve(path)
            if (!withinRoot(abs)) return fail(reqid)
            sftp.name(reqid, [{ filename: abs, longname: '', attrs: {} }])
          })

          sftp.on('REMOVE', (reqid, path) => {
            if (!withinRoot(path)) return fail(reqid)
            try {
              rmSync(path, { force: true })
              sftp.status(reqid, STATUS_CODE.OK)
            } catch {
              fail(reqid)
            }
          })

          sftp.on('unknown', (reqid, data) => sftp.status(reqid, STATUS_CODE.OP_UNSUPPORTED))
        })
      })
    })
  },
)
  .listen(PORT, '127.0.0.1', () => {
    console.log(`[wh-test-ssh] listening on 127.0.0.1:${PORT}, root=${ROOT}, user=${USER}`)
  })
