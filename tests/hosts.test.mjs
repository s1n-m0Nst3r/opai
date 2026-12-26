import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTypeScript } from './load-typescript.mjs'

const hosts = loadTypeScript(new URL('../src/shared/hosts.ts', import.meta.url))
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
