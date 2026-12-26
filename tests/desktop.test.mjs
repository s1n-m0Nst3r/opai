import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTypeScript } from './load-typescript.mjs'

function client() {
  const sent = []
  const window = { ipc: { postMessage: (value) => sent.push(JSON.parse(value)) } }
  loadTypeScript(new URL('../src/renderer/src/desktop.ts', import.meta.url), window)
  return { sent, api: window.api, receive: window.receiveOpaiMessage }
}

test('desktop replies correlate by request id even when responses arrive out of order', async () => {
  const { sent, api, receive } = client()
  const ports = api.scan()
  const startup = api.startup.services()
  const hosts = api.hosts.save('127.0.0.1 test.local\r\n', 'previous')
  assert.deepEqual(
    sent.map((r) => r.method),
    ['ports:scan', 'startup:services', 'hosts:save']
  )
  assert.deepEqual(sent[2].args, ['127.0.0.1 test.local\r\n', 'previous'])
  receive({ id: sent[2].id, data: { ok: false, code: 'conflict', error: '冲突' } })
  receive({ id: sent[0].id, data: { ok: true, data: { connections: [] } } })
  receive({ id: sent[1].id, data: { ok: true, data: { services: [] } } })
  assert.equal((await hosts).code, 'conflict')
  assert.deepEqual((await ports).data.connections, [])
  assert.deepEqual((await startup).data.services, [])
})

test('progress events remain independent of pending calls and unsubscribe cleanly', async () => {
  const { sent, api, receive } = client()
  const events = []
  const stop = api.cleanup.onScan((value) => events.push(value.scanId))
  const roots = ['C:\\项目 (本地)\\压缩 & 文档']
  const pending = api.cleanup.startScan({ roots })
  const unsubscribe = api.dependencies.onProgress((value) => events.push(value.phase))
  receive({ event: 'cleanup:scan', data: { scanId: 'one' } })
  receive({ event: 'dependencies:progress', data: { phase: 'copying' } })
  stop()
  unsubscribe()
  receive({ event: 'cleanup:scan', data: { scanId: 'two' } })
  receive({ event: 'dependencies:progress', data: { phase: 'completed' } })
  assert.deepEqual(events, ['one', 'copying'])
  assert.deepEqual(sent[0].args, [{ roots }])
  receive({ id: sent[0].id, data: { ok: true, data: { scanId: 'one' } } })
  assert.equal((await pending).data.scanId, 'one')
})
