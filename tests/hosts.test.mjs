import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { loadTypeScript } from './load-typescript.mjs'

const hosts = loadTypeScript(new URL('../src/shared/hosts.ts', import.meta.url))
const { HostsError, HostsStore } = loadTypeScript(
  new URL('../src/main/services/hosts.ts', import.meta.url)
)

const sample = [
  '# Copyright (c) 1993-2009 Microsoft Corp.',
  '#',
  '# 127.0.0.1 localhost',
  '127.0.0.1\tlocalhost',
  '10.0.0.5\tdev.local  intranet.local  # 开发环境',
  '',
  '# 192.168.1.20 build.local',
  '::1\tipv6.local'
]
  .join('\r\n')
  .concat('\r\n')

function draft(overrides = {}) {
  return {
    address: '10.0.0.9',
    hostnames: ['api.local'],
    comment: '',
    enabled: true,
    ...overrides
  }
}

async function setup(context) {
  const root = await fs.mkdtemp(join(tmpdir(), 'opai-hosts-test-'))
  context.after(async () => {
    const parent = await fs.realpath(tmpdir())
    const resolved = await fs.realpath(root)
    if (
      dirname(resolved).toLowerCase() === parent.toLowerCase() &&
      resolved.includes('opai-hosts-test-')
    )
      await fs.rm(root, { recursive: true, force: true })
  })
  return root
}

test('parses entries while keeping comments, blank lines and disabled mappings', () => {
  const document = hosts.parseHosts(sample)
  assert.equal(hosts.serializeHosts(document), sample)
  assert.equal(document.eol, '\r\n')
  assert.equal(document.trailingNewline, true)

  const entries = hosts.listEntries(document)
  assert.equal(entries.length, 5)
  assert.deepEqual(
    entries.map((entry) => ({
      index: entry.index,
      address: entry.address,
      hostnames: entry.hostnames,
      comment: entry.comment,
      enabled: entry.enabled
    })),
    [
      { index: 2, address: '127.0.0.1', hostnames: ['localhost'], comment: '', enabled: false },
      { index: 3, address: '127.0.0.1', hostnames: ['localhost'], comment: '', enabled: true },
      {
        index: 4,
        address: '10.0.0.5',
        hostnames: ['dev.local', 'intranet.local'],
        comment: '开发环境',
        enabled: true
      },
      {
        index: 6,
        address: '192.168.1.20',
        hostnames: ['build.local'],
        comment: '',
        enabled: false
      },
      { index: 7, address: '::1', hostnames: ['ipv6.local'], comment: '', enabled: true }
    ]
  )
})

test('ignores ordinary comments and malformed lines', () => {
  const document = hosts.parseHosts(
    '# This is a normal comment\r\n# Example: 10.0.0.1 host\r\nnot-an-ip host\r\n0.0.0.0 ads.local'
  )
  const entries = hosts.listEntries(document)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].address, '0.0.0.0')
  assert.deepEqual(entries[0].hostnames, ['ads.local'])
})

test('parses empty and single-line files', () => {
  assert.deepEqual(hosts.parseHosts(''), { lines: [], eol: '\r\n', trailingNewline: false })
  const single = hosts.parseHosts('127.0.0.1 localhost')
  assert.deepEqual(single.lines, ['127.0.0.1 localhost'])
  assert.equal(single.trailingNewline, false)
  assert.equal(hosts.serializeHosts(single), '127.0.0.1 localhost')
  assert.equal(hosts.serializeHosts(hosts.parseHosts('a\nb\n')), 'a\nb\n')
})

test('adds, edits, disables and removes entries without touching other lines', () => {
  let document = hosts.parseHosts(sample)
  document = hosts.addHostEntry(
    document,
    draft({ comment: '接口', hostnames: ['api.local', 'www.api.local'] })
  )
  assert.equal(
    hosts.serializeHosts(document),
    sample.concat('10.0.0.9\tapi.local www.api.local\t# 接口\r\n')
  )

  let added = hosts.listEntries(document).find((entry) => entry.hostnames.includes('api.local'))
  document = hosts.setHostEntryEnabled(document, added.index, false)
  assert.equal(document.lines[added.index], '# 10.0.0.9\tapi.local www.api.local\t# 接口')
  assert.equal(
    hosts.listEntries(document).find((entry) => entry.index === added.index).enabled,
    false
  )

  document = hosts.setHostEntryEnabled(document, added.index, true)
  assert.equal(document.lines[added.index], '10.0.0.9\tapi.local www.api.local\t# 接口')

  document = hosts.updateHostEntry(document, added.index, draft({ address: '10.0.0.10' }))
  added = hosts.listEntries(document).find((entry) => entry.index === added.index)
  assert.equal(added.address, '10.0.0.10')
  assert.deepEqual(added.hostnames, ['api.local'])

  document = hosts.removeHostEntry(document, added.index)
  assert.equal(hosts.serializeHosts(document), sample)
  assert.equal(hosts.listEntries(document).length, 5)
})

test('appends new entries before trailing blank lines', () => {
  const document = hosts.parseHosts('127.0.0.1 a\r\n\r\n')
  const added = hosts.addHostEntry(document, draft({ address: '10.1.1.1', hostnames: ['b.local'] }))
  assert.equal(hosts.serializeHosts(added), '127.0.0.1 a\r\n10.1.1.1\tb.local\r\n\r\n')
})

test('validates addresses, hostnames and drafts', () => {
  for (const value of ['127.0.0.1', '0.0.0.0', '255.255.255.255', '192.168.001.1'])
    assert.equal(hosts.isIPv4(value), value !== '192.168.001.1', value)
  for (const value of ['::1', '2001:db8::1', 'fe80::1%1', '::ffff:192.168.0.1', '1:2:3:4:5:6:7:8'])
    assert.equal(hosts.isIPv6(value), value !== 'fe80::1%1', value)
  for (const value of ['1:2:3:4:5:6:7:8:9', '12345::1', 'gggg::1', '127.0.0.1'])
    assert.equal(hosts.isIPv6(value), false, value)

  assert.equal(hosts.isHostname('example.com'), true)
  assert.equal(hosts.isHostname('localhost'), true)
  assert.equal(hosts.isHostname('my-app.local.'), true)
  assert.equal(hosts.isHostname('本地.test'), true)
  assert.equal(hosts.isHostname('a..b'), false)
  assert.equal(hosts.isHostname(''), false)

  assert.deepEqual(hosts.normalizeHostnames(' a.com,b.com;  c.com a.com '), [
    'a.com',
    'b.com',
    'c.com'
  ])

  assert.equal(
    hosts.validateHostsDraft({ address: '', hostnames: ['a.com'], comment: '' }),
    '请输入 IP 地址。'
  )
  assert.equal(
    hosts.validateHostsDraft({ address: 'not-an-ip', hostnames: ['a.com'], comment: '' }),
    '请输入有效的 IPv4 或 IPv6 地址。'
  )
  assert.equal(
    hosts.validateHostsDraft({ address: '127.0.0.1', hostnames: [], comment: '' }),
    '请至少输入一个域名。'
  )
  assert.equal(
    hosts.validateHostsDraft({ address: '127.0.0.1', hostnames: ['bad host'], comment: '' }),
    '域名“bad host”格式不正确。'
  )
  assert.equal(
    hosts.validateHostsDraft({ address: '127.0.0.1', hostnames: ['a.com', 'A.com'], comment: '' }),
    '域名“A.com”重复了。'
  )
  assert.equal(
    hosts.validateHostsDraft({ address: '::1', hostnames: ['a.com'], comment: 'a\nb' }),
    '备注不能包含换行。'
  )
  assert.equal(
    hosts.validateHostsDraft({ address: '::1', hostnames: ['a.com'], comment: 'ok' }),
    null
  )
})

test('store reads, writes and backs up the hosts file', async (context) => {
  const root = await setup(context)
  const file = join(root, 'hosts')
  const backups = join(root, 'backups')
  await fs.writeFile(file, sample, 'utf8')
  const store = new HostsStore(file, backups, false)

  const initial = await store.read()
  assert.equal(initial.exists, true)
  assert.equal(initial.content, sample)
  assert.equal(initial.writable, true)
  assert.equal(initial.digest.length, 64)
  assert.equal(initial.draft, null)
  assert.ok(initial.modifiedAt)

  const content = sample.replace('10.0.0.5', '10.0.0.6')
  const saved = await store.write(content, initial.digest)
  assert.equal(saved.content, content)
  assert.equal(await fs.readFile(file, 'utf8'), content)
  assert.ok(saved.lastBackup)
  assert.equal(await fs.readFile(saved.lastBackup, 'utf8'), sample)

  await assert.rejects(
    () => store.write(`${content}127.0.0.1 other.local\r\n`, initial.digest),
    (error) => error instanceof HostsError && error.code === 'conflict'
  )
  assert.equal(await fs.readFile(file, 'utf8'), content)
})

test('store creates a missing hosts file and strips a byte order mark', async (context) => {
  const root = await setup(context)
  const file = join(root, 'nested', 'hosts')
  const store = new HostsStore(file, join(root, 'backups'), false)

  const missing = await store.read()
  assert.equal(missing.exists, false)
  assert.equal(missing.content, '')
  assert.equal(missing.digest, '')

  const created = await store.write('\uFEFF127.0.0.1 localhost\r\n', '')
  assert.equal(created.exists, true)
  assert.equal(created.content, '127.0.0.1 localhost\r\n')
  const bytes = await fs.readFile(file)
  assert.notDeepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf])
})

test('store decodes UTF-16 and GB18030 hosts files', async (context) => {
  const root = await setup(context)
  const file = join(root, 'hosts')
  const store = new HostsStore(file, join(root, 'backups'), false)

  const text = '127.0.0.1\tlocalhost\r\n'
  await fs.writeFile(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]))
  assert.equal((await store.read()).content, text)

  const gb18030 = Buffer.concat([
    Buffer.from('# ', 'ascii'),
    Buffer.from([0xd6, 0xd0, 0xce, 0xc4]),
    Buffer.from('\r\n127.0.0.1\ta.local\r\n', 'ascii')
  ])
  await fs.writeFile(file, gb18030)
  assert.equal((await store.read()).content, '# 中文\r\n127.0.0.1\ta.local\r\n')
})

test('store rejects NUL bytes and oversized content', async (context) => {
  const root = await setup(context)
  const file = join(root, 'hosts')
  await fs.writeFile(file, sample, 'utf8')
  const store = new HostsStore(file, join(root, 'backups'), false)
  const snapshot = await store.read()

  await assert.rejects(
    () => store.write('127.0.0.1 a\0b\r\n', snapshot.digest),
    (error) => error instanceof HostsError && error.code === 'invalid'
  )
  await assert.rejects(
    () => store.write('x'.repeat(hosts.hostsMaxFileSize + 1), snapshot.digest),
    (error) => error instanceof HostsError && error.code === 'invalid'
  )
  assert.equal(await fs.readFile(file, 'utf8'), sample)
})

test('store keeps at most ten backups', async (context) => {
  const root = await setup(context)
  const file = join(root, 'hosts')
  const backups = join(root, 'backups')
  await fs.writeFile(file, '127.0.0.1 a\r\n', 'utf8')
  const store = new HostsStore(file, backups, false)
  let snapshot = await store.read()
  for (let index = 0; index < 12; index++) {
    snapshot = await store.write(
      `127.0.0.1 a\r\n10.0.0.${index}\tentry-${index}.local\r\n`,
      snapshot.digest
    )
  }
  const names = (await fs.readdir(backups)).filter((name) => name.endsWith('.bak'))
  assert.equal(names.length, 10)
})

test('store reports a read-only hosts file and refuses to save it', async (context) => {
  const root = await setup(context)
  const file = join(root, 'hosts')
  await fs.writeFile(file, sample, 'utf8')
  await fs.chmod(file, 0o444)
  try {
    const store = new HostsStore(file, join(root, 'backups'), true)
    const snapshot = await store.read()
    assert.equal(snapshot.writable, false)
    assert.equal(snapshot.canElevate, true)
    await assert.rejects(
      () => store.write(`${sample}127.0.0.1 other.local\r\n`, snapshot.digest),
      (error) => error instanceof HostsError && error.code === 'permission'
    )
    assert.equal(await fs.readFile(file, 'utf8'), sample)
  } finally {
    await fs.chmod(file, 0o666).catch(() => undefined)
  }
})
