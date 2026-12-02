import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import test from 'node:test'
import { loadTypeScript } from './load-typescript.mjs'

const { StartupService, approvalStatus } = loadTypeScript(
  new URL('../src/main/services/startup.ts', import.meta.url)
)

function approval(flag) {
  const data = Buffer.alloc(12)
  data[0] = flag
  return { kind: 'Binary', value: data.toString('base64') }
}

function run(name, options = {}) {
  const scope = options.scope ?? 'user'
  const view = options.view ?? 'default'
  const command = options.command ?? '%ComSpec% /d /c exit 0'
  const ref = { scope, view, name }
  return {
    name,
    source: 'run',
    scope,
    command,
    location: `${scope}/${view}/Run`,
    targetPath: null,
    trigger: null,
    status: 'enabled',
    run: { ...ref, value: { kind: 'ExpandString', value: command } },
    approval: { ref: { ...ref, source: 'run' }, readable: true, value: options.approval ?? null },
    file: null
  }
}

function startupFile(path) {
  return {
    name: 'example.lnk',
    source: 'folder',
    scope: 'user',
    command: '"C:\\Example.exe" --launch',
    location: path,
    targetPath: 'C:\\Example.exe',
    trigger: null,
    status: 'enabled',
    run: null,
    approval: null,
    file: { directory: dirname(path), path }
  }
}

function task(path, options = {}) {
  return {
    name: path.split('\\').at(-1),
    source: 'task',
    scope: 'user',
    command: '"C:\\Vendor\\app.exe" --startup',
    location: path,
    targetPath: 'C:\\Vendor\\app.exe',
    trigger: '登录',
    status: options.enabled === false ? 'disabled' : 'enabled',
    run: null,
    approval: null,
    file: null,
    task: {
      path,
      enabled: options.enabled ?? true,
      fingerprint: 'a'.repeat(64),
      reason: options.reason ?? null
    }
  }
}

async function setup(context, modern, entries) {
  const root = await fs.mkdtemp(join(tmpdir(), 'opai-startup-test-'))
  context.after(async () => {
    const parent = await fs.realpath(tmpdir())
    const resolved = await fs.realpath(root)
    if (
      dirname(resolved).toLowerCase() === parent.toLowerCase() &&
      resolved.includes('opai-startup-test-')
    )
      await fs.rm(root, { recursive: true, force: true })
  })
  const startup = join(root, 'Startup')
  await fs.mkdir(startup)
  const backup = join(root, 'backups')
  const state = { entries, modern, folders: { user: startup, machine: null }, warnings: [] }
  const matches = (x, ref) =>
    x.scope === ref.scope && x.name === ref.name && (x.run?.view ?? 'default') === ref.view
  const platform = {
    scan: async () => structuredClone(state),
    setApproval: async (ref, expected, value, expectedRun) => {
      const item = state.entries.find((x) => matches(x, ref))
      assert.deepEqual(item.approval.value, expected)
      assert.deepEqual(item.run?.value, expectedRun)
      item.approval.value = value
    },
    deleteApproval: async (ref, expected, expectedRun) => {
      const item = state.entries.find((x) => matches(x, ref))
      assert.deepEqual(item.approval.value, expected)
      assert.deepEqual(item.run?.value, expectedRun)
      item.approval.value = null
    },
    deleteRun: async (ref, expected) => {
      const index = state.entries.findIndex((x) => matches(x, ref))
      assert.deepEqual(state.entries[index].run.value, expected)
      state.entries.splice(index, 1)
    },
    restoreRun: async (ref, value) => {
      assert(!state.entries.some((x) => matches(x, ref)))
      state.entries.push(run(ref.name, { scope: ref.scope, view: ref.view, command: value.value }))
    },
    setTaskEnabled: async (ref, enabled) => {
      const item = state.entries.find((x) => x.task?.path === ref.path)
      assert(item && item.task.reason === null)
      assert.equal(item.task.fingerprint, ref.fingerprint)
      assert.equal(item.task.enabled, ref.enabled)
      item.task.enabled = enabled
      item.status = enabled ? 'enabled' : 'disabled'
    }
  }
  return { state, platform, backup, startup, service: new StartupService(platform, backup) }
}

test('recognizes known approval flags and keeps unrecognized formats read-only', async (context) => {
  assert.equal(approvalStatus(null), 'enabled')
  assert.deepEqual(
    [2, 3, 6, 7, 42].map((flag) => approvalStatus(approval(flag))),
    ['enabled', 'disabled', 'enabled', 'disabled', 'unknown']
  )
  const unreadable = run('Unreadable')
  unreadable.approval.readable = false
  const { service } = await setup(context, true, [
    run('Unknown', { approval: approval(42) }),
    unreadable
  ])
  assert((await service.scan()).entries.every((x) => x.status === 'unknown' && !x.canToggle))
})

test('modern disable and restore affect only one registry view and restore absence exactly after restart', async (context) => {
  const same = [
    run('Same', { scope: 'machine', view: '32' }),
    run('Same', { scope: 'machine', view: '64' }),
    run('Same')
  ]
  const { service, state, platform, backup } = await setup(context, true, same)
  const snapshot = await service.scan()
  assert.equal(new Set(snapshot.entries.map((x) => x.id)).size, 3)
  const id = snapshot.entries.find((x) => x.location === 'machine/32/Run').id
  assert.equal(
    (await service.setEnabled(id, false)).entries.find((x) => x.id === id).status,
    'disabled'
  )
  assert.notEqual(
    Buffer.from(state.entries[0].approval.value.value, 'base64').readBigUInt64LE(4),
    0n
  )
  assert.equal(state.entries[1].approval.value, null)
  assert.equal(state.entries[2].approval.value, null)
  const restarted = new StartupService(platform, backup)
  await restarted.scan()
  await restarted.setEnabled(id, true)
  assert.equal(state.entries[0].approval.value, null)
  assert.equal(state.entries[0].run.value.kind, 'ExpandString')
  assert.deepEqual(await fs.readdir(backup), [])
})

test('preserves original modern approval bytes and refuses a stale scan or conflicting backup', async (context) => {
  const original = approval(6)
  const { service, state } = await setup(context, true, [run('Example', { approval: original })])
  const [{ id }] = (await service.scan()).entries
  state.entries[0].run.value.value += ' modified'
  await assert.rejects(service.setEnabled(id, false), /发生变化/)
  state.entries[0].run.value.value = state.entries[0].command
  await service.scan()
  await service.setEnabled(id, false)
  const installed = state.entries[0].approval.value
  assert.equal(Buffer.from(installed.value, 'base64')[0], 7)
  state.entries[0].approval.value = approval(3)
  const [conflicting] = (await service.scan()).entries
  assert.equal(conflicting.canToggle, false)
  await assert.rejects(service.setEnabled(id, true), /备份不一致/)
  state.entries[0].approval.value = installed
  await service.scan()
  await service.setEnabled(id, true)
  assert.deepEqual(state.entries[0].approval.value, original)
})

test('legacy Run retains raw command and registry kind and never replaces a recreated entry', async (context) => {
  const item = run('Example')
  const { service, state, backup, platform } = await setup(context, false, [item])
  const [{ id }] = (await service.scan()).entries
  await service.setEnabled(id, false)
  assert.equal(state.entries.length, 0)
  const restarted = new StartupService(platform, backup)
  assert.equal((await restarted.scan()).entries[0].status, 'disabled')
  state.entries.push(run('Example', { command: 'external change' }))
  await assert.rejects(restarted.setEnabled(id, true), /发生变化/)
  assert.equal(state.entries[0].command, 'external change')
  state.entries.length = 0
  await restarted.scan()
  await restarted.setEnabled(id, true)
  assert.deepEqual(state.entries[0].run.value, item.run.value)
})

test('legacy Startup file is backed up and restored byte for byte without touching same-name replacement', async (context) => {
  const { startup, state, platform, backup } = await setup(context, false, [])
  const path = join(startup, 'example.lnk')
  const bytes = Buffer.from([0, 9, 251, 255])
  await fs.writeFile(path, bytes)
  platform.scan = async () => {
    const exists = await fs.access(path).then(
      () => true,
      () => false
    )
    return { ...structuredClone(state), entries: exists ? [startupFile(path)] : [] }
  }
  const service = new StartupService(platform, backup)
  const [{ id }] = (await service.scan()).entries
  await service.setEnabled(id, false)
  await assert.rejects(fs.access(path), { code: 'ENOENT' })
  await fs.writeFile(path, 'replacement')
  await assert.rejects(service.setEnabled(id, true), /发生变化/)
  assert.equal(await fs.readFile(path, 'utf8'), 'replacement')
  await fs.unlink(path)
  await service.scan()
  await service.setEnabled(id, true)
  assert.deepEqual(await fs.readFile(path), bytes)
})

test('RunOnce and protected or unverified tasks cannot be changed even via direct service calls', async (context) => {
  const transient = { ...run('One time'), source: 'runOnce' }
  const { service } = await setup(context, true, [
    transient,
    task('\\Microsoft\\Windows\\Example'),
    task('\\Vendor\\Mixed', { reason: '混有其他触发器，仅供查看。' }),
    task('\\Vendor\\Unknown', { reason: '无法确认发布者，仅供查看。' })
  ])
  for (const entry of (await service.scan()).entries) {
    assert.equal(entry.canToggle, false)
    await assert.rejects(service.setEnabled(entry.id, false), /仅供查看/)
  }
})

test('eligible logon task changes only the enabled flag and restores after reopening the app', async (context) => {
  const original = task('\\Vendor\\Example')
  const { service, state, platform, backup } = await setup(context, false, [
    structuredClone(original)
  ])
  const [entry] = (await service.scan()).entries
  assert.equal(entry.canToggle, true)
  const disabled = await service.setEnabled(entry.id, false)
  assert.equal(disabled.entries[0].status, 'disabled')
  const [recordFile] = await fs.readdir(backup)
  const record = JSON.parse(await fs.readFile(join(backup, recordFile), 'utf8'))
  assert.equal(record.kind, 'task')
  assert.equal(record.item.task.enabled, true)
  assert.deepEqual(state.entries[0], {
    ...original,
    status: 'disabled',
    task: { ...original.task, enabled: false }
  })
  const restarted = new StartupService(platform, backup)
  await restarted.scan()
  await restarted.setEnabled(entry.id, true)
  assert.deepEqual(state.entries, [original])
  assert.deepEqual(await fs.readdir(backup), [])
})

test('changed and deleted tasks are not restored using a stale backup', async (context) => {
  const { service, state, backup } = await setup(context, true, [task('\\Vendor\\Example')])
  const [{ id }] = (await service.scan()).entries
  await service.setEnabled(id, false)
  state.entries[0].task.fingerprint = 'b'.repeat(64)
  await assert.rejects(service.setEnabled(id, true), /发生变化/)
  const [changed] = (await service.scan()).entries
  assert.equal(changed.canToggle, false)
  await assert.rejects(service.setEnabled(id, true), /备份不一致/)
  assert.equal(state.entries[0].task.enabled, false)
  state.entries = []
  assert.deepEqual((await service.scan()).entries, [])
  assert.equal((await fs.readdir(backup)).length, 1)
})

test('an incomplete legacy scan cannot mistake a backed-up item for a safe restore target', async (context) => {
  const { service, state } = await setup(context, false, [run('Example')])
  const [{ id }] = (await service.scan()).entries
  await service.setEnabled(id, false)
  state.incomplete = ['user:default:run']
  const [unverified] = (await service.scan()).entries
  assert.equal(unverified.status, 'unknown')
  assert.equal(unverified.canToggle, false)
  await assert.rejects(service.setEnabled(id, true), /未完整扫描/)
  assert.equal(state.entries.length, 0)
})
