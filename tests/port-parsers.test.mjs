import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'

const source = readFileSync(
  new URL('../src/main/services/port-parsers.ts', import.meta.url),
  'utf8'
)
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
})
const { parseNetstat, parseTasklist } = await import(
  `data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`
)

test('tasklist CSV preserves Chinese names and ignores localized messages', () => {
  const names = parseTasklist(
    '信息: 正在查询\r\n"工具,服务.exe","145","Console","1","1,024 K"\r\n"node.exe","900","Console","1","20 K"'
  )
  assert.equal(names.size, 2)
  assert.equal(names.get(145), '工具,服务.exe')
  assert.equal(names.get(900), 'node.exe')
})

test('IPv4 and IPv6 TCP/UDP use the correct PID and state columns', () => {
  const rows = parseNetstat(
    `
活动连接
  Proto Local Address Foreign Address State PID
  TCP 0.0.0.0:8080 0.0.0.0:0 LISTENING 900
  TCP [::1]:3000 [::1]:57200 ESTABLISHED 901
  UDP 127.0.0.1:5353 *:* 902
  UDP [fe80::123%12]:5353 *:* 903
`,
    new Map([[900, 'node.exe']])
  )
  assert.equal(rows.length, 4)
  assert.deepEqual(
    rows.map((item) => item.protocol),
    ['TCP6', 'UDP', 'UDP6', 'TCP']
  )
  assert.equal(rows.find((item) => item.pid === 900).processName, 'node.exe')
  assert.equal(rows.find((item) => item.pid === 901).remoteAddress, '[::1]:57200')
  assert.equal(rows.find((item) => item.pid === 902).state, 'BOUND')
  assert.equal(rows.find((item) => item.pid === 903).port, 5353)
})

test('wildcard remote endpoints remain empty and IPv6 local endpoints remain exact', () => {
  const [row] = parseNetstat('TCP [::]:443 [::]:0 LISTENING 4')
  assert.equal(row.localAddress, '[::]:443')
  assert.equal(row.remoteAddress, null)
  assert.equal(row.canTerminate, false)
})

test('PID 0 and system PID 4 are protected; unknown names remain explicit', () => {
  const rows = parseNetstat(
    'TCP 127.0.0.1:10 127.0.0.1:11 TIME_WAIT 0\nTCP 0.0.0.0:20 0.0.0.0:0 LISTENING 4\nUDP 0.0.0.0:30 *:* 900'
  )
  assert.deepEqual(
    rows.map((item) => item.canTerminate),
    [false, false, true]
  )
  assert.equal(rows[0].pid, 0)
  assert.equal(rows[0].processName, 'System Idle Process')
  assert.equal(rows[2].processName, '未知进程')
})

test('malformed lines and invalid ports are ignored', () => {
  const rows = parseNetstat(
    'TCP x:65536 x:0 LISTENING 900\nTCP x:0 x:0 LISTENING 900\nTCP x:80 x:0 LISTENING nope\nUDP x:53\nHello world\nTCP x:80 x:0 LISTENING 900'
  )
  assert.equal(rows.length, 1)
  assert.equal(rows[0].port, 80)
})

test('duplicate sockets receive distinct stable row IDs and ports sort numerically', () => {
  const input = 'UDP 0.0.0.0:100 *:* 900\nUDP 0.0.0.0:20 *:* 901\nUDP 0.0.0.0:100 *:* 900'
  const rows = parseNetstat(input)
  assert.deepEqual(
    rows.map((item) => item.port),
    [20, 100, 100]
  )
  assert.equal(new Set(rows.map((item) => item.id)).size, 3)
  assert.deepEqual(
    rows.map((item) => item.id),
    parseNetstat(input).map((item) => item.id)
  )
})
