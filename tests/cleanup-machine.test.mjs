import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import Module from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadTypeScript } from './load-typescript.mjs'

/**
 * machine.ts / win32.ts 像项目里其它主进程服务一样用 Vite 的 `?raw` 后缀导入 PowerShell
 * 脚本。node --test 直接编译 TypeScript 时没有 Vite，所以这里模拟 `?raw`：把脚本文件
 * 的文本作为 default 导出返回。这样测试跑的是真实脚本内容，脚本本身不进入测试的断言。
 */
const rawSuffix = /\?raw$/
const originalLoad = Module._load
Module._load = function patchedLoad(request, parent, isMain) {
  if (typeof request === 'string' && rawSuffix.test(request) && request.startsWith('.')) {
    const base = parent && parent.filename ? dirname(parent.filename) : process.cwd()
    const file = resolve(base, request.replace(rawSuffix, ''))
    return { default: readFileSync(file, 'utf8') }
  }
  return originalLoad.call(this, request, parent, isMain)
}

const cleanupDirectory = fileURLToPath(new URL('../src/main/services/cleanup/', import.meta.url))
const machine = loadTypeScript(resolve(cleanupDirectory, 'machine.ts'))
const win32 = loadTypeScript(resolve(cleanupDirectory, 'win32.ts'))

const sampleUuid = 'A1B2C3D4-E5F6-4A7B-8C9D-0E1F2A3B4C5D'
const sampleManifest = 'b'.repeat(64)
const sampleBatch = '20261117-172203-abcdef'
const isWindows = process.platform === 'win32'

function digestOf(uuid) {
  return createHash('sha256').update(`opai.uuid.v1|${uuid}`).digest('hex')
}

function localUuid(uuid = sampleUuid) {
  return { status: 'ok', normalized: uuid, digest: digestOf(uuid), digestVersion: 1 }
}

function buildPayload(overrides = {}) {
  return machine.buildCredentialPayload({
    batchId: sampleBatch,
    manifestSha256: sampleManifest,
    createdAt: '2026-11-17T09:22:03.000Z',
    hardwareUuid: localUuid(),
    ...overrides
  })
}

/** 不依赖 DPAPI 的保护器：用可识别的前缀包一层 base64。 */
function fakeProtector() {
  const calls = []
  return {
    calls,
    async protect(plaintext, entropy) {
      calls.push(['protect', entropy])
      return Buffer.from(`fake:${plaintext}`, 'utf8').toString('base64')
    },
    async unprotect(ciphertext, entropy) {
      calls.push(['unprotect', entropy])
      const text = Buffer.from(ciphertext, 'base64').toString('utf8')
      if (!text.startsWith('fake:')) throw new Error('无法解密')
      return text.slice('fake:'.length)
    }
  }
}

test('normalizeHardwareUuid 规范化合法 UUID', () => {
  assert.equal(machine.normalizeHardwareUuid(sampleUuid), sampleUuid)
  assert.equal(machine.normalizeHardwareUuid(sampleUuid.toLowerCase()), sampleUuid)
  assert.equal(machine.normalizeHardwareUuid(`  ${sampleUuid}  `), sampleUuid)
  assert.equal(machine.normalizeHardwareUuid(`{${sampleUuid}}`), sampleUuid)
  assert.equal(machine.normalizeHardwareUuid(sampleUuid.replace(/-/g, '')), sampleUuid)
  assert.equal(machine.normalizeHardwareUuid('a1b2c3d4 e5f6 4a7b 8c9d 0e1f2a3b4c5d'), sampleUuid)
})

test('normalizeHardwareUuid 拒绝占位值、空值与非法值', () => {
  const rejected = [
    '',
    '   ',
    null,
    undefined,
    42,
    {},
    'Default String',
    'To be filled by O.E.M.',
    'Not Applicable',
    'System Serial Number',
    '0123456789',
    '03000200-0400-0500-0006-000700080009',
    '00000000-0000-0000-0000-000000000000',
    'FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF',
    '00000000000000000000000000000000',
    sampleUuid.slice(0, 35),
    `${sampleUuid}0`,
    'A1B2C3D4-E5F6-4A7B-8C9D-0E1F2A3B4C5G',
    'not-a-uuid'
  ]
  for (const value of rejected) {
    assert.equal(machine.normalizeHardwareUuid(value), null, `应拒绝：${String(value)}`)
  }
})

test('uuidDigest 使用 opai.uuid.v1 前缀与 sha256，digestVersion 为 1', () => {
  assert.equal(machine.digestVersion, 1)
  assert.equal(machine.uuidDigest(sampleUuid), digestOf(sampleUuid))
  assert.equal(machine.uuidDigest(sampleUuid.toLowerCase()), digestOf(sampleUuid))
  assert.match(machine.uuidDigest(sampleUuid), /^[0-9a-f]{64}$/)
  assert.throws(() => machine.uuidDigest('Default String'), /硬件标识无效/)
})

test('validateCredentialPayload 接受合法凭据并归一化摘要', () => {
  const validation = machine.validateCredentialPayload(buildPayload())
  assert.equal(validation.ok, true)
  assert.equal(validation.payload.app, 'opai')
  assert.equal(validation.payload.kind, 'backup-source')
  assert.equal(validation.payload.batchId, sampleBatch)
  assert.equal(validation.payload.manifestSha256, sampleManifest)
  assert.deepEqual(validation.payload.hardwareUuid.digest, digestOf(sampleUuid))

  const upper = machine.validateCredentialPayload(
    buildPayload({ manifestSha256: sampleManifest.toUpperCase() })
  )
  assert.equal(upper.ok, true)
  assert.equal(upper.payload.manifestSha256, sampleManifest)
})

test('validateCredentialPayload 拒绝字段类型与应用标识（invalid）', () => {
  const base = buildPayload()
  const cases = [
    null,
    'text',
    [],
    { ...base, batchId: '' },
    { ...base, batchId: '批次 1' },
    { ...base, manifestSha256: 'abc' },
    { ...base, manifestSha256: 'z'.repeat(64) },
    { ...base, createdAt: 'not-a-date' },
    { ...base, app: 'other' },
    { ...base, kind: 'other' },
    { ...base, credentialVersion: '1' },
    { ...base, formatVersion: 1.5 },
    { ...base, hardwareUuid: null },
    { ...base, hardwareUuid: { status: 'ok', digest: 'abc', digestVersion: 1 } },
    { ...base, hardwareUuid: { status: 'ok', digest: digestOf(sampleUuid), digestVersion: 0 } },
    { ...base, hardwareUuid: { status: 'unavailable', reason: ' ' } },
    { ...base, hardwareUuid: { status: 'weird', reason: 'x' } }
  ]
  for (const value of cases) {
    const validation = machine.validateCredentialPayload(value)
    assert.equal(validation.ok, false, `应拒绝：${JSON.stringify(value)}`)
    assert.equal(validation.status, 'invalid')
    assert.ok(validation.reason.length > 0)
  }
})

test('validateCredentialPayload 对未来版本返回 unsupported', () => {
  for (const value of [
    { ...buildPayload(), credentialVersion: 2 },
    { ...buildPayload(), formatVersion: 2 }
  ]) {
    const validation = machine.validateCredentialPayload(value)
    assert.equal(validation.ok, false)
    assert.equal(validation.status, 'unsupported')
    assert.match(validation.reason, /不受支持/)
  }
})

test('buildCredentialPayload 拒绝非法输入并记录硬件标识缺失', () => {
  assert.throws(() => buildPayload({ batchId: '带 空格' }), /批次标识/)
  assert.throws(() => buildPayload({ manifestSha256: 'abc' }), /清单摘要/)
  assert.throws(
    () => buildPayload({ hardwareUuid: { status: 'ok', normalized: 'Default String' } }),
    /硬件标识无效/
  )
  const missing = machine.buildCredentialPayload({
    batchId: sampleBatch,
    manifestSha256: sampleManifest,
    hardwareUuid: { status: 'unavailable', reason: '系统未提供硬件标识。' }
  })
  assert.deepEqual(missing.hardwareUuid, {
    status: 'unavailable',
    reason: '系统未提供硬件标识。'
  })
  const fallback = machine.buildCredentialPayload({
    batchId: sampleBatch,
    manifestSha256: sampleManifest
  })
  assert.equal(fallback.hardwareUuid.status, 'unavailable')
})

test('encodeCredential / decodeCredential 用注入的保护器往返', async () => {
  const protector = fakeProtector()
  const payload = buildPayload()
  const encoded = await machine.encodeCredential(payload, protector)
  assert.ok(encoded.length > 0)
  assert.equal(Buffer.from(encoded, 'base64').toString('utf8').startsWith('fake:{'), true)
  assert.equal(protector.calls[0][1], machine.credentialEntropy)

  const decoded = await machine.decodeCredential(encoded, protector)
  assert.equal(decoded.status, 'ok')
  assert.equal(decoded.payload.batchId, sampleBatch)
  assert.equal(decoded.payload.manifestSha256, sampleManifest)
  assert.deepEqual(decoded.payload.hardwareUuid, payload.hardwareUuid)
  assert.equal(machine.credentialStatus(decoded), 'valid')
})

test('decodeCredential 区分缺失、无法解密与内容非法', async () => {
  const protector = fakeProtector()
  for (const value of [undefined, null, '', '   ']) {
    const decoded = await machine.decodeCredential(value, protector)
    assert.equal(decoded.status, 'missing')
    assert.equal(machine.credentialStatus(decoded), 'missing')
  }

  const broken = Buffer.from('plain-text', 'utf8').toString('base64')
  const unreadable = await machine.decodeCredential(broken, protector)
  assert.equal(unreadable.status, 'unreadable')
  assert.equal(machine.credentialStatus(unreadable), 'invalid')

  const notJson = Buffer.from('fake:not-json', 'utf8').toString('base64')
  const invalidJson = await machine.decodeCredential(notJson, protector)
  assert.equal(invalidJson.status, 'invalid')

  const oversized = 'a'.repeat(machine.maxCredentialBytes + 4)
  const tooLarge = await machine.decodeCredential(oversized, protector)
  assert.equal(tooLarge.status, 'invalid')
  assert.match(tooLarge.reason, /大小限制/)

  const unsupported = Buffer.from(
    `fake:${JSON.stringify({ ...buildPayload(), credentialVersion: 9 })}`,
    'utf8'
  ).toString('base64')
  const unsupportedResult = await machine.decodeCredential(unsupported, protector)
  assert.equal(unsupportedResult.status, 'unsupported')
  assert.equal(machine.credentialStatus(unsupportedResult), 'unsupported')
})

test('checkBatchCredential A：凭据与批次、本机一致 → match', async () => {
  const protector = fakeProtector()
  const decoded = await machine.decodeCredential(
    await machine.encodeCredential(buildPayload(), protector),
    protector
  )
  const check = machine.checkBatchCredential(
    decoded,
    { batchId: sampleBatch, manifestSha256: sampleManifest },
    localUuid()
  )
  assert.deepEqual(check, {
    verdict: 'match',
    reason: '备份来源凭据与本机、本批次一致。',
    hardwareCrossCheck: 'matched'
  })
})

test('checkBatchCredential B：来源机器不同 → mismatch', () => {
  const other = localUuid('FFFFFFFF-1111-2222-3333-444444444444')
  const check = machine.checkBatchCredential(
    buildPayload(),
    { batchId: sampleBatch, manifestSha256: sampleManifest },
    other
  )
  assert.equal(check.verdict, 'mismatch')
  assert.equal(check.hardwareCrossCheck, 'mismatch')
  assert.match(check.reason, /另一台机器/)
})

test('checkBatchCredential C：缺失、无法解密、版本不支持 → unconfirmed', () => {
  const expectation = { batchId: sampleBatch, manifestSha256: sampleManifest }
  for (const input of [
    null,
    undefined,
    { status: 'missing', reason: '备份中没有来源凭据。' },
    { status: 'unreadable', reason: '无法解密来源凭据。' },
    { status: 'unsupported', reason: '凭据版本 2 不受支持。' }
  ]) {
    const check = machine.checkBatchCredential(input, expectation, localUuid())
    assert.equal(check.verdict, 'unconfirmed', JSON.stringify(input))
    assert.equal(check.hardwareCrossCheck, 'missing')
    assert.ok(check.reason.length > 0)
  }

  // 通过字段校验分支：旧版本凭据对象直接传入
  const check = machine.checkBatchCredential(
    { ...buildPayload(), credentialVersion: 2 },
    expectation,
    localUuid()
  )
  assert.equal(check.verdict, 'unconfirmed')
})

test('checkBatchCredential D：字段、批次、清单不符 → invalid', () => {
  const expectation = { batchId: sampleBatch, manifestSha256: sampleManifest }
  const cases = [
    { ...buildPayload(), app: 'other' },
    { ...buildPayload(), manifestSha256: 'not-a-digest' },
    { ...buildPayload(), hardwareUuid: { status: 'ok', digest: 'x', digestVersion: 1 } }
  ]
  for (const input of cases) {
    const check = machine.checkBatchCredential(input, expectation, localUuid())
    assert.equal(check.verdict, 'invalid', JSON.stringify(input))
  }

  const wrongBatch = machine.checkBatchCredential(
    buildPayload(),
    {
      batchId: 'another-batch',
      manifestSha256: sampleManifest
    },
    localUuid()
  )
  assert.equal(wrongBatch.verdict, 'invalid')
  assert.match(wrongBatch.reason, /批次标识/)

  const wrongManifest = machine.checkBatchCredential(
    buildPayload(),
    { batchId: sampleBatch, manifestSha256: 'c'.repeat(64) },
    localUuid()
  )
  assert.equal(wrongManifest.verdict, 'invalid')
  assert.match(wrongManifest.reason, /清单摘要/)

  const missingExpectation = machine.checkBatchCredential(buildPayload(), {}, localUuid())
  assert.equal(missingExpectation.verdict, 'invalid')
})

test('checkBatchCredential 缺少任一侧硬件标识时仍 match，但标记 missing', () => {
  const expectation = { batchId: sampleBatch, manifestSha256: sampleManifest }
  const noLocal = machine.checkBatchCredential(buildPayload(), expectation, null)
  assert.equal(noLocal.verdict, 'match')
  assert.equal(noLocal.hardwareCrossCheck, 'missing')

  const unavailableLocal = machine.checkBatchCredential(buildPayload(), expectation, {
    status: 'unavailable',
    reason: '系统未提供硬件标识。'
  })
  assert.equal(unavailableLocal.verdict, 'match')
  assert.equal(unavailableLocal.hardwareCrossCheck, 'missing')

  const noStored = machine.checkBatchCredential(
    buildPayload({
      hardwareUuid: { status: 'unavailable', reason: '未读取硬件标识。' }
    }),
    expectation,
    localUuid()
  )
  assert.equal(noStored.verdict, 'match')
  assert.equal(noStored.hardwareCrossCheck, 'missing')

  const olderDigest = machine.checkBatchCredential(
    buildPayload({
      hardwareUuid: { status: 'ok', digest: digestOf(sampleUuid), digestVersion: 2 }
    }),
    expectation,
    localUuid()
  )
  assert.equal(olderDigest.verdict, 'match')
  assert.equal(olderDigest.hardwareCrossCheck, 'missing')
})

test('parsePowerShellJson 处理 BOM、空白与错误响应', () => {
  assert.deepEqual(win32.parsePowerShellJson('{"ok":true,"data":{"a":1}}'), {
    ok: true,
    data: { a: 1 }
  })
  assert.deepEqual(win32.parsePowerShellJson('\uFEFF {"ok":true,"data":null} '), {
    ok: true,
    data: null
  })
  assert.deepEqual(win32.parsePowerShellJson('{"ok":false,"error":"ACCESS_DENIED"}'), {
    ok: false,
    error: 'ACCESS_DENIED'
  })
  assert.deepEqual(win32.parsePowerShellJson('{"ok":false}'), { ok: false, error: 'UNKNOWN' })
  assert.throws(() => win32.parsePowerShellJson(''), /未返回结果/)
  assert.throws(() => win32.parsePowerShellJson('not-json'), /无法解析/)
  assert.throws(() => win32.parsePowerShellJson('[1,2]'), /格式无效/)
  assert.throws(() => win32.parsePowerShellJson('{"data":1}'), /状态标记/)
})

test('normalizeProcessTimestamp 统一为 UTC 毫秒精度', () => {
  assert.equal(
    win32.normalizeProcessTimestamp('2026-11-17T09:22:03.1234567Z'),
    '2026-11-17T09:22:03.123Z'
  )
  assert.equal(
    win32.normalizeProcessTimestamp('2026-11-17T17:22:03+08:00'),
    '2026-11-17T09:22:03.000Z'
  )
  for (const value of ['', '   ', 'yesterday', null, undefined, 0, {}]) {
    assert.equal(win32.normalizeProcessTimestamp(value), '')
  }
})

test('classifyLockingProcess 标记系统关键进程与不可确认的进程', () => {
  const context = { currentPid: 4242, parentPid: 5150 }
  const startedAt = '2026-11-17T09:22:03.123Z'
  const safe = win32.classifyLockingProcess(
    { pid: 9001, name: 'notepad', startedAt, sessionId: 1 },
    context
  )
  assert.deepEqual(safe, { safe: true, reason: null })

  const blocked = [
    [{ pid: 4, name: 'System', startedAt, sessionId: 0 }, /系统进程/],
    [{ pid: 0, name: 'x', startedAt, sessionId: 1 }, /标识无效/],
    [{ pid: 4242, name: 'electron', startedAt, sessionId: 1 }, /当前程序自身/],
    [{ pid: 5150, name: 'explorer', startedAt, sessionId: 1 }, /父进程/],
    [{ pid: 9002, name: 'LSASS', startedAt, sessionId: 0 }, /系统关键进程/],
    [{ pid: 9003, name: 'svchost', startedAt, sessionId: 0 }, /系统关键进程/],
    [{ pid: 9004, name: 'Memory Compression', startedAt, sessionId: 0 }, /系统关键进程/],
    [{ pid: 9005, name: 'app', startedAt, sessionId: 0 }, /Session 0/],
    [{ pid: 9006, name: 'app', startedAt: '', sessionId: 1 }, /启动时间/]
  ]
  for (const [candidate, expected] of blocked) {
    const result = win32.classifyLockingProcess(candidate, context)
    assert.equal(result.safe, false, candidate.name)
    assert.match(result.reason, expected)
  }
})

test('planLockQuery 去重、跳过不存在的文件并截断到 64 个', () => {
  const directory = mkdtempSync(join(tmpdir(), 'opai-locks-'))
  try {
    const files = []
    for (let index = 0; index < 70; index += 1) {
      const file = join(directory, `file-${index}.bin`)
      writeFileSync(file, '')
      files.push(file)
    }
    const plan = win32.planLockQuery([
      ...files,
      files[0],
      '',
      '   ',
      join(directory, 'missing.bin')
    ])
    assert.equal(win32.maxLockFiles, 64)
    assert.equal(plan.requested, 71)
    assert.equal(plan.missing, 1)
    assert.equal(plan.files.length, 64)
    assert.equal(plan.truncated, true)
    assert.equal(plan.files[0], files[0])
    assert.equal(new Set(plan.files.map((entry) => entry.toLowerCase())).size, plan.files.length)

    const small = win32.planLockQuery([files[0], files[1]])
    assert.equal(small.truncated, false)
    assert.equal(small.files.length, 2)

    assert.deepEqual(win32.planLockQuery([]), {
      files: [],
      requested: 0,
      missing: 0,
      truncated: false
    })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('toDriveInfo 归一化磁盘记录', () => {
  assert.deepEqual(
    win32.toDriveInfo({
      root: 'C:\\',
      label: 'System',
      fileSystem: 'NTFS',
      totalBytes: 512110190592.4,
      freeBytes: 123456789,
      serial: '1234567890',
      volume: '\\\\?\\Volume{00000000-0000-0000-0000-000000000000}\\'
    }),
    {
      root: 'C:\\',
      label: 'System',
      fileSystem: 'NTFS',
      totalBytes: 512110190592,
      freeBytes: 123456789,
      volume: '\\\\?\\Volume{00000000-0000-0000-0000-000000000000}\\',
      fixed: true
    }
  )
  assert.deepEqual(
    win32.toDriveInfo({ root: 'D:\\', label: '', fileSystem: null, totalBytes: -5 }),
    {
      root: 'D:\\',
      label: '',
      fileSystem: null,
      totalBytes: 0,
      freeBytes: 0,
      volume: null,
      fixed: true
    }
  )
})

test('closeProcess 对系统进程、当前进程与无启动时间的目标直接拒绝', async () => {
  const system = await win32.closeProcess(4, '2026-11-17T09:22:03.123Z')
  assert.equal(system.closed, false)
  assert.equal(system.killed, false)
  assert.match(system.error, /系统进程/)

  const self = await win32.closeProcess(process.pid, '2026-11-17T09:22:03.123Z')
  assert.equal(self.closed, false)
  assert.match(self.error, /当前程序/)

  const noTime = await win32.closeProcess(999999, '')
  assert.equal(noTime.closed, false)
  assert.match(noTime.error, /启动时间/)

  const notInteger = await win32.closeProcess(Number.NaN, '2026-11-17T09:22:03.123Z')
  assert.equal(notInteger.closed, false)
})

test('PowerShell 脚本资源存在且包含关键系统调用', () => {
  const scripts = {
    'assets/credential-dpapi.ps1': ['ProtectedData', 'LocalMachine', 'CRYPTPROTECT_UI_FORBIDDEN'],
    'assets/machine-uuid.ps1': ['Win32_ComputerSystemProduct', 'UUID'],
    'assets/win32-volumes.ps1': ['Win32_Volume', 'Win32_LogicalDisk', 'System Volume Information'],
    'assets/win32-locks.ps1': [
      'RmStartSession',
      'RmRegisterResources',
      'RmGetList',
      'RmEndSession',
      'CloseMainWindow',
      'Stop-Process'
    ]
  }
  for (const [name, tokens] of Object.entries(scripts)) {
    const text = readFileSync(resolve(cleanupDirectory, name), 'utf8')
    assert.ok(text.length > 200, `${name} 不应为空`)
    assert.ok(text.startsWith('param([string]$RequestJson)'), `${name} 必须从 stdin JSON 接收请求`)
    for (const token of tokens) {
      assert.ok(text.includes(token), `${name} 缺少 ${token}`)
    }
  }
})

/* ------------------------------------------------------------------ */
/* 以下用例调用真实的 Windows 系统接口；只读取信息，不结束任何进程。  */
/* ------------------------------------------------------------------ */

test('readHardwareUuid 读取本机硬件标识', { skip: !isWindows }, async () => {
  const result = await machine.readHardwareUuid()
  assert.ok(result.status === 'ok' || result.status === 'unavailable')
  if (result.status === 'ok') {
    assert.match(result.normalized, /^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$/)
    assert.equal(result.digest, digestOf(result.normalized))
    assert.equal(result.digestVersion, machine.digestVersion)
  } else {
    assert.ok(result.reason.length > 0)
  }
})

test('listLocalDrives 返回本机固定磁盘', { skip: !isWindows }, async () => {
  const drives = await win32.listLocalDrives()
  assert.ok(Array.isArray(drives))
  assert.ok(drives.length >= 1, '至少应有一个固定磁盘')
  for (const drive of drives) {
    assert.match(drive.root, /^[A-Z]:\\$/)
    assert.equal(drive.fixed, true)
    assert.ok(Number.isInteger(drive.totalBytes))
    assert.ok(drive.freeBytes <= drive.totalBytes)
  }
})

test('systemExcludedDirectories 返回存在的系统目录且去重', { skip: !isWindows }, async () => {
  const directories = await win32.systemExcludedDirectories()
  assert.ok(directories.length > 0)
  const lowered = directories.map((entry) => entry.toLowerCase())
  assert.equal(new Set(lowered).size, lowered.length, '不应包含重复目录')
  assert.ok(
    lowered.some((entry) => entry.endsWith('\\system32')),
    '应包含 System32'
  )
  assert.ok(
    lowered.some((entry) => entry.includes('$recycle.bin')),
    '应包含回收站'
  )
  assert.ok(lowered.some((entry) => entry.includes('system volume information')))
  for (const directory of directories) {
    assert.ok(directory.endsWith('\\') === /^[A-Za-z]:\\$/.test(directory), directory)
    assert.ok(existsSync(directory), `路径应存在：${directory}`)
  }
})

test('DPAPI 真实往返（LocalMachine 作用域，非交互）', { skip: !isWindows }, async () => {
  const payload = buildPayload()
  let encoded
  try {
    encoded = await machine.encodeCredential(payload)
  } catch (error) {
    if (/不支持 DPAPI|DPAPI_UNAVAILABLE/.test(String(error && error.message))) {
      return
    }
    throw error
  }
  assert.ok(encoded.length > 0)
  assert.ok(Buffer.byteLength(encoded, 'utf8') < machine.maxCredentialBytes)
  const decoded = await machine.decodeCredential(encoded)
  assert.equal(decoded.status, 'ok')
  assert.deepEqual(decoded.payload, payload)

  const garbage = Buffer.from('not a dpapi blob').toString('base64')
  const broken = await machine.decodeCredential(garbage)
  assert.equal(broken.status, 'unreadable')
})
