/**
 * 真实远程主机联调探针：连 workhub 域 → 取 my-server 主机与只读工作区 →
 * 用真实 ssh2 传输 + remoteOps 权限层测：连通性 / 只读读放行 / 只读写拒绝。
 * 凭据从 ~/.dsh/.credentials.yaml 按 credentialRef 读取（不打印值）。
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { Storage } from '@deepseek-ai/dsh-storage'
import { apply as applyJson, name as jsonName, Config as JsonConfig, inject as jsonInject } from '@deepseek-ai/dsh-storage-json'
import { apply as applyDomain, name as domainName, Config as DomainConfig, inject as domainInject } from '@deepseek-ai/dsh-storage-domain'
import YAML from 'js-yaml'
import { createEntityLayer } from '../packages/dsh-workhub/lib/entities.js'
import { createSshTransport } from '../packages/dsh-workhub/lib/ssh.js'
import { createRemoteOperations } from '../packages/dsh-workhub/lib/remote.js'
import { spec as workhubSpec } from '../packages/dsh-workhub/lib/domain.js'

const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const ctx = new Context()
const disposers = []
disposers.push(ctx.plugin(Storage))
disposers.push(ctx.plugin({ apply: applyJson, name: jsonName, Config: JsonConfig, inject: jsonInject }, { root: join(dshHome, 'storages') }))
disposers.push(ctx.plugin({ apply: applyDomain, name: domainName, Config: DomainConfig, inject: domainInject }, { backend: 'json' }))
await new Promise((r) => setTimeout(r, 300))
const domain = await ctx.get('storageDomain').open(workhubSpec)
const entities = createEntityLayer(domain)

const credsYaml = YAML.load(readFileSync(join(dshHome, '.credentials.yaml'), 'utf8')) ?? {}
const fakeCredentials = {
  resolve: async (ref) => {
    const key = ref?.name ?? ref
    const value = credsYaml[key]
    return value === undefined ? undefined : { value: String(value) }
  },
}

const sshHost = entities.listHosts().find((h) => h.type === 'ssh')
if (!sshHost) {
  console.log('NO ssh host found')
  process.exit(0)
}
console.log('host:', JSON.stringify({
  name: sshHost.name,
  type: sshHost.type,
  access: { host: sshHost.access?.host, port: sshHost.access?.port, username: sshHost.access?.username, authType: sshHost.access?.auth?.type, credentialRef: sshHost.access?.auth?.credentialRef },
}))
const ws = entities.listAllWorkspaces().find((w) => w.hostId === sshHost.id)
console.log('remote workspace:', JSON.stringify({ dir: ws?.dir, permission: ws?.permission }))

const transport = createSshTransport({ credentials: fakeCredentials })
const remoteOps = createRemoteOperations({ entities, getApproval: () => undefined, transport, modeOf: () => undefined })
const agent = { session: { id: 'probe' } }

// 1) 连通性（hostStatuses 同款 ping）
try {
  const r = await transport.exec(sshHost, 'true')
  console.log('PING ok:', JSON.stringify(r))
} catch (err) {
  console.log('PING FAIL:', String(err?.message ?? err))
}

// 2) 只读工作区：读放行（需真实连接）
const ls = await remoteOps.listDir({ workspaceId: ws.id, path: '' })
console.log('READ ls:', JSON.stringify(ls).slice(0, 600))
const rf = await remoteOps.readFile({ workspaceId: ws.id, path: 'ai-process-s17-content' })
console.log('READ file:', JSON.stringify(rf).slice(0, 300))

// 3) 只读工作区：写拒绝（权限层，无需真正连接）
const wf = await remoteOps.writeFile({ workspaceId: ws.id, path: 'wh-test.txt', content: 'x', agent })
console.log('WRITE (expect denied):', JSON.stringify(wf))

// 4) 只读工作区：exec 拒绝
const ex = await remoteOps.exec({ workspaceId: ws.id, command: 'ls', agent })
console.log('EXEC (expect denied):', JSON.stringify(ex))

// 5) 沙箱探测
const probe = await remoteOps.probe({ hostId: sshHost.id })
console.log('PROBE:', JSON.stringify(probe))

for (const f of disposers) await f?.dispose?.()
process.exit(0)
