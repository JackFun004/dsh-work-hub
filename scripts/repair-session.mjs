/**
 * 会话日志修复工具：把 workhub/permission-mode 事件标记为 ignorable
 * （harness 对未知类型但带 ignorable 的事件容忍，会话可恢复加载）。
 *
 * 用法：node scripts/repair-session.mjs <sessionId> [--dry-run]
 * 每个会话文件逐 zstd 帧解码 → 逐行解析 → 命中事件加 ignorable:true →
 * 逐帧重压拼接写回（写前备份 .bak）。
 */
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const SESSION_ID = process.argv[2]
const DRY = process.argv.includes('--dry-run')
if (!SESSION_ID) {
  console.error('usage: node scripts/repair-session.mjs <sessionId> [--dry-run]')
  process.exit(1)
}

const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const sessionDir = join(dshHome, 'sessions', `--D-temp-project-dsh-work-hub--`, SESSION_ID)
const file = join(sessionDir, 'session.jsonl.zstd')
if (!existsSync(file)) {
  console.error('no log at', file)
  process.exit(1)
}

const buf = readFileSync(file)
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const frames = []
let offset = 0
let found = 0
while (offset < buf.length) {
  if (buf.readUInt32LE(offset) !== 0xfd2fb528) {
    console.error('frame magic missing at', offset)
    process.exit(1)
  }
  const next = buf.indexOf(MAGIC, offset + 4)
  const end = next === -1 ? buf.length : next
  const compressed = buf.subarray(offset, end)
  const plain = zstdDecompressSync(compressed).toString('utf8')
  const lines = plain.split('\n')
  const out = []
  for (const line of lines) {
    if (line.trim() === '') {
      out.push(line)
      continue
    }
    let rec
    try {
      rec = JSON.parse(line)
    } catch {
      out.push(line) // 非 JSON 行（理论上不存在）原样保留
      continue
    }
    if (rec && rec.type === 'workhub/permission-mode' && rec.ignorable !== true) {
      rec.ignorable = true
      found++
    }
    out.push(JSON.stringify(rec))
  }
  frames.push({ compressed, plain: out.join('\n') })
  if (next === -1) break
  offset = next
}

console.log(`session=${SESSION_ID} frames=${frames.length} patchedEvents=${found} dryRun=${DRY}`)
if (found === 0) {
  console.log('no workhub/permission-mode events found — nothing to patch')
  process.exit(0)
}

if (DRY) {
  // 验证重压后仍可完整解码
  let chars = 0
  for (const f of frames) {
    const re = zstdCompressSync(f.plain)
    chars += zstdDecompressSync(re).toString('utf8').length
  }
  console.log('dry-run OK: re-encode/decode round-trip chars =', chars)
  process.exit(0)
}

const backup = file + '.bak-repair'
copyFileSync(file, backup)
const out = Buffer.concat(frames.map((f) => zstdCompressSync(f.plain)))
writeFileSync(file, out)
console.log(`repaired -> ${file} (backup: ${backup})`)
