import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import test from 'node:test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { loadTypeScript } from './load-typescript.mjs'

const { DependencyCopyService } = loadTypeScript(
  new URL('../src/main/services/dependency-copy.ts', import.meta.url)
)
const { CopyPreferencesStore, repositoryFromSettings } = loadTypeScript(
  new URL('../src/main/services/copy-preferences.ts', import.meta.url)
)
const { findExecutable, offlineSettings } = loadTypeScript(
  new URL('../src/main/services/offline-build.ts', import.meta.url)
)
const npm = await findExecutable(process.platform === 'win32' ? 'npm.cmd' : 'npm')

async function fixture(context, options = {}) {
  const root = await fs.mkdtemp(join(tmpdir(), 'opai-dependency-test-'))
  context.after(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })
  const project = join(root, '项目 & source')
  const target = join(root, '离线 & target')
  await fs.mkdir(join(project, 'node_modules', 'fixture-dep'), { recursive: true })
  await fs.writeFile(
    join(project, 'node_modules', 'fixture-dep', 'index.js'),
    'module.exports = 42'
  )
  await fs.writeFile(
    join(project, 'package.json'),
    JSON.stringify({
      name: 'offline-copy-test',
      version: '1.0.0',
      scripts: { build: 'node build.cjs' }
    })
  )
  await fs.writeFile(
    join(project, 'build.cjs'),
    options.build ??
      `
    const assert = require('node:assert/strict'); const fs = require('node:fs');
    assert.equal(process.env.npm_config_offline, 'true');
    assert.equal(require('fixture-dep'), 42);
    fs.mkdirSync('dist', {recursive:true}); fs.writeFileSync('dist/output.txt', 'built');
    console.log('OFFLINE_BUILD_OK');
  `
  )
  return {
    root,
    project,
    target,
    configuration: {
      id: 'fixture',
      name: '测试项目',
      kind: 'frontend',
      projectDirectory: project,
      targetDirectory: target,
      repositoryDirectory: '',
      compilerExecutable: npm,
      buildScript: 'build',
      mavenSettings: ''
    }
  }
}

test('copies dependencies, runs real npm offline build, and preserves an existing target backup', async (context) => {
  const { project, target, configuration } = await fixture(context)
  await fs.mkdir(join(target, 'node_modules'), { recursive: true })
  await fs.writeFile(join(target, 'node_modules', 'old.txt'), 'keep original')
  const phases = []
  const service = new DependencyCopyService((progress) => phases.push(progress.phase))
  const preview = await service.analyze(configuration)
  assert.equal(preview.files, 1)
  assert.equal(preview.replacesExisting, true)
  const result = await service.start(preview.id)
  assert.equal(result.phase, 'completed')
  assert.match(result.log, /OFFLINE_BUILD_OK/)
  assert(phases.includes('validating'))
  assert.equal(
    await fs.readFile(join(target, 'node_modules', 'fixture-dep', 'index.js'), 'utf8'),
    'module.exports = 42'
  )
  assert.equal(await fs.readFile(join(result.backupDirectory, 'old.txt'), 'utf8'), 'keep original')
  await assert.rejects(fs.stat(join(project, 'dist')))
  const verification = JSON.parse(
    await fs.readFile(join(target, 'node_modules', '.opai', 'verification.json'), 'utf8')
  )
  assert.equal(verification.kind, 'frontend')
  assert(
    !(await fs.readdir(target)).some(
      (name) => name.startsWith('.opai-copy-') || name.startsWith('.opai-build-')
    )
  )
})

test('a failed build never replaces the original target and exposes compiler output', async (context) => {
  const { target, configuration } = await fixture(context, {
    build: "console.error('EXPECTED_BUILD_ERROR'); process.exit(7)"
  })
  await fs.mkdir(join(target, 'node_modules'), { recursive: true })
  await fs.writeFile(join(target, 'node_modules', 'old.txt'), 'keep original')
  const service = new DependencyCopyService()
  const preview = await service.analyze(configuration)
  await assert.rejects(service.start(preview.id), /离线构建失败/)
  assert.equal(service.getState().phase, 'failed')
  assert.match(service.getState().log, /EXPECTED_BUILD_ERROR/)
  assert.equal(await fs.readFile(join(target, 'node_modules', 'old.txt'), 'utf8'), 'keep original')
  assert.deepEqual(await fs.readdir(target), ['node_modules'])
})

test('pnpm junctions remain usable after copying and relocating with the generated repair script', async (context) => {
  const { root, project, target, configuration } = await fixture(context)
  const actual = join(
    project,
    'node_modules',
    '.pnpm',
    'fixture-dep@1.0.0',
    'node_modules',
    'fixture-dep'
  )
  await fs.mkdir(actual, { recursive: true })
  await fs.rename(
    join(project, 'node_modules', 'fixture-dep', 'index.js'),
    join(actual, 'index.js')
  )
  await fs.rmdir(join(project, 'node_modules', 'fixture-dep'))
  await fs.symlink(
    actual,
    join(project, 'node_modules', 'fixture-dep'),
    process.platform === 'win32' ? 'junction' : 'dir'
  )
  const service = new DependencyCopyService()
  const preview = await service.analyze(configuration)
  assert.equal(preview.links, 1)
  await service.start(preview.id)
  const link = await fs.realpath(join(target, 'node_modules', 'fixture-dep'))
  assert(!relative(join(target, 'node_modules'), link).startsWith('..'))
  assert(!link.startsWith(project))
  const relocated = join(root, 'relocated', 'node_modules')
  await fs.mkdir(join(root, 'relocated'))
  await fs.rename(join(target, 'node_modules'), relocated)
  await promisify(execFile)(process.execPath, [join(relocated, '.opai', 'restore-links.cjs')])
  const repaired = await fs.realpath(join(relocated, 'fixture-dep'))
  assert(!relative(relocated, repaired).startsWith('..'))
  await promisify(execFile)(process.execPath, [
    '-e',
    `require('node:assert/strict').equal(require(${JSON.stringify(join(relocated, 'fixture-dep'))}), 42)`
  ])
})

test('overlapping paths and target junctions are rejected', async (context) => {
  const { root, project, configuration } = await fixture(context)
  const service = new DependencyCopyService()
  await assert.rejects(
    service.analyze({ ...configuration, targetDirectory: project }),
    /相同或相互包含/
  )
  await assert.rejects(
    service.analyze({ ...configuration, targetDirectory: join(project, 'node_modules', 'nested') }),
    /相同或相互包含/
  )
  const destination = join(root, 'link-target')
  await fs.mkdir(destination)
  await fs.symlink(
    join(project, 'node_modules'),
    join(destination, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir'
  )
  await assert.rejects(
    service.analyze({ ...configuration, targetDirectory: destination }),
    /相同或相互包含|不是普通目录/
  )
})

test('source files changed after preview abort the transaction', async (context) => {
  const { project, target, configuration } = await fixture(context)
  const service = new DependencyCopyService()
  const preview = await service.analyze(configuration)
  await fs.writeFile(
    join(project, 'node_modules', 'fixture-dep', 'index.js'),
    'module.exports = "changed"'
  )
  await assert.rejects(service.start(preview.id), /源文件已变化/)
  assert.deepEqual(await fs.readdir(target), [])
})

test('cancelling a running build stops its process tree and leaves no partial target', async (context) => {
  const { target, configuration } = await fixture(context, {
    build: "console.log('WAITING_FOR_CANCEL'); setTimeout(() => {}, 60000)"
  })
  let stopped = false
  const service = new DependencyCopyService((progress) => {
    if (progress.log.includes('WAITING_FOR_CANCEL') && !stopped) {
      stopped = true
      service.cancel()
    }
  })
  const preview = await service.analyze(configuration)
  await assert.rejects(service.start(preview.id), /已取消/)
  assert.equal(service.getState().phase, 'cancelled')
  assert.deepEqual(await fs.readdir(target), [])
})

test('preferences persist multiple projects and remove configurations without touching project files', async (context) => {
  const { root, project, configuration } = await fixture(context)
  const store = new CopyPreferencesStore(join(root, 'preferences'))
  await store.save({ ...configuration, id: '' })
  await store.save({ ...configuration, id: '', name: '另一个配置' })
  const loaded = await new CopyPreferencesStore(join(root, 'preferences')).load()
  assert.equal(loaded.configurations.length, 2)
  assert.notEqual(loaded.configurations[0].id, loaded.configurations[1].id)
  const remaining = await store.remove(loaded.configurations[0].id)
  assert.equal(remaining.length, 1)
  assert((await fs.stat(join(project, 'node_modules'))).isDirectory())
})

test('settings parsing ignores comments and offline export strips authentication', () => {
  const root = process.platform === 'win32' ? 'C:\\Users\\test' : '/home/test'
  assert.equal(
    repositoryFromSettings(
      '<!-- <localRepository>wrong</localRepository> --><localRepository>${user.home}/cache</localRepository>',
      root,
      {}
    ),
    root + '/cache'
  )
  const safe = offlineSettings(
    '<settings><servers><server><id>corp</id><username>test</username><password>never-export</password></server></servers><mirrors><mirror><id>corp</id><url>https://example.invalid/maven</url><mirrorOf>*</mirrorOf></mirror></mirrors></settings>'
  )
  assert(!safe.includes('never-export'))
  assert(!safe.includes('<servers>'))
  assert(safe.includes('<id>corp</id>'))
  assert(safe.includes('<offline>true</offline>'))
})
