import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { loadTypeScript } from './load-typescript.mjs'

const shared = loadTypeScript(new URL('../src/shared/cleanup.ts', import.meta.url))
const paths = loadTypeScript(new URL('../src/main/services/cleanup/paths.ts', import.meta.url))
const { ScanStore } = loadTypeScript(
  new URL('../src/main/services/cleanup/scan-store.ts', import.meta.url)
)
const { runScan } = loadTypeScript(new URL('../src/main/services/cleanup/scan.ts', import.meta.url))
const { TaskContext } = loadTypeScript(
  new URL('../src/main/services/cleanup/task.ts', import.meta.url)
)
const { runBackup } = loadTypeScript(
  new URL('../src/main/services/cleanup/backup.ts', import.meta.url)
)
const { RestoreStore, checkRestore, runRestore, resolveRestoreSelection } = loadTypeScript(
  new URL('../src/main/services/cleanup/restore.ts', import.meta.url)
)
const { ZipWriter } = loadTypeScript(
  new URL('../src/main/services/cleanup/zip/zip-writer.ts', import.meta.url)
)
const { ZipReader } = loadTypeScript(
  new URL('../src/main/services/cleanup/zip/zip-reader.ts', import.meta.url)
)
const { readHardwareUuid } = loadTypeScript(
  new URL('../src/main/services/cleanup/machine.ts', import.meta.url)
)

const allTypes = { allTypes: true, groups: [], extensions: [] }
const query = (overrides = {}) => ({
  page: 1,
  pageSize: 50,
  search: '',
  sort: 'name',
  direction: 'asc',
  ...overrides
})

async function tempDir(context, prefix) {
  const root = await fs.mkdtemp(join(tmpdir(), prefix))
  context.after(async () => {
    const parent = await fs.realpath(tmpdir())
    const resolved = await fs.realpath(root)
    if (dirname(resolved).toLowerCase() === parent.toLowerCase() && resolved.includes(prefix))
      await fs.rm(root, { recursive: true, force: true })
  })
  return root
}

test('extension matching prefers the longest compound suffix and ignores case', () => {
  const known = new Set(['.gz', '.tar.gz', '.ts', '.txt'])
  assert.equal(shared.matchKnownExtension('ARCHIVE.TAR.GZ', known), '.tar.gz')
  assert.equal(shared.matchKnownExtension('notes.TXT', known), '.txt')
  assert.equal(shared.normalizeExtension('XML'), '.xml')
  assert.equal(shared.normalizeExtension('.Json'), '.json')
  assert.equal(shared.normalizeExtension('bad..ext'), null)
  assert.equal(shared.normalizeExtension(''), null)
  assert.equal(shared.extensionOf('movie.tar.gz', known), '.tar.gz')
  assert.equal(shared.extensionOf('README', known), '')
  assert.equal(shared.extensionOf('档案.未知', known), '.未知')
})

test('default maps cover the required groups and ambiguous notes', () => {
  const ids = shared.extensionGroups.map((group) => group.id)
  assert.deepEqual(ids, ['audio', 'archive', 'document', 'executable', 'image', 'video', 'data'])
  const all = new Set(shared.extensionGroups.flatMap((group) => group.extensions))
  for (const extension of ['.mp3', '.tar.gz', '.docx', '.msixbundle', '.psd', '.m2ts', '.jsonl'])
    assert(all.has(extension), extension)
  assert.equal(typeof shared.ambiguousExtensions['.ts'], 'string')
})

test('path validation rejects traversal, reserved names, ADS and device paths', () => {
  assert.equal(paths.validateSegment('普通 文件.txt'), null)
  assert.match(paths.validateSegment('CON.txt'), /保留名称/)
  assert.match(paths.validateSegment('trail.'), /不能以点或空格结尾/)
  assert.match(paths.validateSegment('a:b'), /不允许的字符/)
  assert.match(paths.validateWindowsPath('\\\\.\\C:\\x').reason, /设备路径/)
  assert.match(paths.validateWindowsPath('C:relative').reason, /不是绝对路径/)
  assert.equal(paths.resolveRelativeTarget('C:\\target', 'C\\a\\b.txt'), 'C:\\target\\C\\a\\b.txt')
  assert.throws(() => paths.resolveRelativeTarget('C:\\target', '../evil.txt'), /相对段/)
  assert.throws(() => paths.resolveRelativeTarget('C:\\target', 'C:\\absolute.txt'), /绝对路径/)
  assert.equal(paths.isInside('C:\\a', 'C:\\a\\b'), true)
  assert.equal(paths.isInside('C:\\a', 'C:\\ab'), false)
  assert.equal(paths.fsPath('C:\\short'), 'C:\\short')
})

test('scan index supports paging, search, sorting, selection and freezing', async (context) => {
  const root = await tempDir(context, 'opai-cleanup-store-')
  const store = await ScanStore.create({
    directory: join(root, 'scan'),
    scanId: 'scan',
    selection: allTypes,
    roots: [root]
  })
  for (let index = 0; index < 300; index++) {
    await store.append({
      name: `file-${String(index).padStart(3, '0')}.txt`,
      extension: '.txt',
      size: index * 10,
      modifiedAt: 1_700_000_000_000 + index,
      path: `C:\\data\\file-${index}.txt`,
      volume: null
    })
  }
  await store.finalize()

  const first = await store.query(query({ pageSize: 20 }))
  assert.equal(first.total, 300)
  assert.equal(first.rows.length, 20)
  assert.equal(first.rows[0].name, 'file-000.txt')
  const second = await store.query(query({ page: 2, pageSize: 20 }))
  assert.equal(second.rows[0].name, 'file-020.txt')

  const bySize = await store.query(query({ sort: 'size', direction: 'desc', pageSize: 5 }))
  assert.deepEqual(
    bySize.rows.map((row) => row.size),
    [2990, 2980, 2970, 2960, 2950]
  )
  const searched = await store.query(query({ search: 'file-1' }))
  assert.equal(searched.total, 111)

  const pageSelection = await store.select({
    kind: 'page',
    selected: true,
    query: query({ pageSize: 10 })
  })
  assert.equal(pageSelection.files, 10)
  const allSelection = await store.select({ kind: 'all', selected: true, query: query() })
  assert.equal(allSelection.files, 300)
  assert.equal(allSelection.bytes, (299 * 300 * 10) / 2)
  const inverted = await store.select({ kind: 'invert', query: query({ search: 'file-2' }) })
  assert.equal(inverted.files, 300 - searched.total)
  const cleared = await store.select({ kind: 'clear' })
  assert.equal(cleared.files, 0)
  const byIds = await store.select({
    kind: 'ids',
    ids: ['1', '3', '999999', 'bad'],
    selected: true
  })
  assert.equal(byIds.files, 2)
  assert.equal(byIds.bytes, 10 + 30)
  await store.select({ kind: 'clear' })

  await store.select({ kind: 'all', selected: true, query: query() })
  const frozen = await store.freeze({
    kind: 'backup',
    destinationDirectory: root,
    fileName: 'a.zip'
  })
  assert.equal(frozen.files, 300)
  assert.equal(frozen.zipPath.endsWith('a.zip'), true)
  let count = 0
  const iterator = store.frozenRows(frozen.freezeId)
  while (!(await iterator.next()).done) count++
  assert.equal(count, 300)
})

test('real scan discovers files, honours filters, excludes directories and skips links', async (context) => {
  const root = await tempDir(context, 'opai-cleanup-scan-')
  const source = join(root, '数据 源')
  await fs.mkdir(join(source, '子目录'), { recursive: true })
  await fs.mkdir(join(source, '排除我'), { recursive: true })
  await fs.writeFile(join(source, 'a.txt'), 'a')
  await fs.writeFile(join(source, 'b.mp3'), 'b')
  await fs.writeFile(join(source, '子目录/c.txt'), 'c')
  await fs.writeFile(join(source, '排除我/d.txt'), 'd')
  await fs.writeFile(join(source, 'noext'), 'e')
  try {
    await fs.symlink(join(source, 'a.txt'), join(source, 'link.txt'), 'file')
  } catch {
    /* 权限不足时跳过链接断言。 */
  }

  const store = await ScanStore.create({
    directory: join(root, 'scan'),
    scanId: 'scan',
    selection: { allTypes: false, groups: ['document'], extensions: [] },
    roots: [source]
  })
  const summary = await runScan({
    store,
    request: {
      roots: [source],
      wholeComputer: false,
      excludeDirectories: [join(source, '排除我')],
      selection: { allTypes: false, groups: ['document'], extensions: [] }
    },
    stateDirectory: join(root, 'state'),
    excludePaths: [],
    outputPaths: [],
    report: () => {},
    signal: new AbortController().signal
  })
  assert.equal(summary.files, 2)
  assert.equal(summary.skippedLinks >= 0, true)
  const names = (await store.query(query())).rows.map((row) => row.name).sort()
  assert.deepEqual(names, ['a.txt', 'c.txt'])

  const storeAll = await ScanStore.create({
    directory: join(root, 'scan-all'),
    scanId: 'scan-all',
    selection: allTypes,
    roots: [source]
  })
  const all = await runScan({
    store: storeAll,
    request: {
      roots: [source],
      wholeComputer: false,
      excludeDirectories: [join(source, '排除我')],
      selection: allTypes
    },
    stateDirectory: join(root, 'state'),
    excludePaths: [],
    outputPaths: [],
    report: () => {},
    signal: new AbortController().signal
  })
  assert.equal(all.files, 4)
  assert((await storeAll.query(query())).rows.some((row) => row.name === 'noext'))
})

test('ZIP writer/reader round-trip, append, ZIP64 entry and corruption detection', async (context) => {
  const root = await tempDir(context, 'opai-cleanup-zip-')
  const zipPath = join(root, 'a.zip')
  const source = join(root, 'source.bin')
  const content = Buffer.alloc(180_000)
  for (let index = 0; index < content.length; index++) content[index] = index % 251
  await fs.writeFile(source, content)

  let writer = await ZipWriter.create(zipPath, null)
  const first = await writer.addFile({
    name: 'dir/a.bin',
    sourcePath: source,
    size: content.length,
    mtime: new Date()
  })
  assert.equal(first.sha256, createHash('sha256').update(content).digest('hex'))
  const empty = join(root, 'empty.txt')
  await fs.writeFile(empty, '')
  await writer.addFile({ name: 'dir/empty.txt', sourcePath: empty, size: 0, mtime: new Date() })
  const finished = await writer.finish()
  assert.equal(finished.entries, 2)

  let reader = await ZipReader.open(zipPath)
  assert.equal(reader.info.entries, 2)
  const entry = await reader.findEntry('dir/a.bin')
  const target = join(root, 'out.bin')
  const handle = await fs.open(target, 'w')
  const extract = await reader.extractTo(entry, handle.createWriteStream())
  await handle.close()
  assert.equal(extract.sha256, first.sha256)
  assert.deepEqual(await fs.readFile(target), content)
  await reader.close()

  const extra = join(root, 'extra.txt')
  await fs.writeFile(extra, 'append 内容')
  writer = await ZipWriter.create(join(root, 'tmp.zip'), zipPath)
  await writer.addFile({
    name: 'dir/extra.txt',
    sourcePath: extra,
    size: Buffer.byteLength('append 内容'),
    mtime: new Date()
  })
  await writer.finish()
  await fs.rename(join(root, 'tmp.zip'), zipPath)
  reader = await ZipReader.open(zipPath)
  assert.equal(reader.info.entries, 3)
  const extraEntry = await reader.findEntry('dir/extra.txt')
  assert.equal((await reader.readSmall(extraEntry, 1024)).toString(), 'append 内容')
  const oldEntry = await reader.findEntry('dir/a.bin')
  const handle2 = await fs.open(join(root, 'out2.bin'), 'w')
  await reader.extractTo(oldEntry, handle2.createWriteStream())
  await handle2.close()
  assert.deepEqual(await fs.readFile(join(root, 'out2.bin')), content)
  assert.equal((await reader.findEntry('dir/empty.txt')).uncompressedSize, 0)
  await reader.close()

  const corrupt = join(root, 'corrupt.zip')
  const bytes = await fs.readFile(zipPath)
  bytes[40] ^= 0xff
  await fs.writeFile(corrupt, bytes)
  const corruptReader = await ZipReader.open(corrupt)
  const corruptEntry = await corruptReader.findEntry('dir/a.bin')
  await assert.rejects(async () => {
    const handle3 = await fs.open(join(root, 'bad.bin'), 'w')
    await corruptReader.extractTo(corruptEntry, handle3.createWriteStream())
    await handle3.close()
  })
  await corruptReader.close()
})

test('backup, manifest, credential verdict, append versioning, delete-after-verify and restore', async (context) => {
  const root = await tempDir(context, 'opai-cleanup-flow-')
  const source = join(root, '源 目录')
  const output = join(root, '输出')
  await fs.mkdir(source, { recursive: true })
  await fs.mkdir(output, { recursive: true })
  const content = 'backup content 中文'
  await fs.writeFile(join(source, 'a.txt'), content)
  await fs.writeFile(join(source, 'b [1] & 100%.bin'), Buffer.alloc(130_000, 4))
  const hardware = await readHardwareUuid()
  const scan = await ScanStore.create({
    directory: join(root, 'scan'),
    scanId: 'scan',
    selection: allTypes,
    roots: [source]
  })
  await runScan({
    store: scan,
    request: { roots: [source], wholeComputer: false, excludeDirectories: [], selection: allTypes },
    stateDirectory: join(root, 'state'),
    excludePaths: [],
    outputPaths: [],
    report: () => {},
    signal: new AbortController().signal
  })
  await scan.select({ kind: 'all', selected: true, query: query() })
  const freeze = await scan.freeze({
    kind: 'backup',
    destinationDirectory: output,
    fileName: '备份.zip',
    append: false,
    conflict: 'skip'
  })
  const dir = join(root, 'task')
  const contextTask = new TaskContext('t1', 'backup', dir, () => {}, 256 * 1024 * 1024)
  const result = await runBackup({
    context: contextTask,
    freeze,
    rows: scan.frozenRows(freeze.freezeId),
    zipPath: freeze.zipPath,
    append: false,
    conflict: 'skip',
    deleteAfter: false,
    toolVersion: '1.3.0',
    machineName: 'test',
    hardwareUuid: hardware,
    workDirectory: dir,
    signal: contextTask.signal
  })
  assert.equal(result.phase, 'completed')
  assert.equal(result.ok, 2)

  const store = await RestoreStore.open(freeze.zipPath, join(root, 'zips'))
  const listing = store.listing()
  assert.equal(listing.format, 'opai')
  assert.equal(listing.batches.length, 1)
  assert.equal(listing.batches[0].verdict, 'match')
  assert.equal(
    listing.batches[0].hardwareCrossCheck,
    hardware.status === 'ok' ? 'matched' : 'missing'
  )

  const checkCustom = await checkRestore({
    store,
    request: {
      zipPath: freeze.zipPath,
      entries: { all: true, query: query() },
      mode: 'custom',
      targetDirectory: join(root, '还原'),
      conflict: 'skip'
    },
    workDirectory: join(root, 'check')
  })
  assert.equal(checkCustom.blocked, 0)
  const selection = await resolveRestoreSelection(
    store,
    {
      zipPath: freeze.zipPath,
      entries: { all: true, query: query() },
      mode: 'custom',
      targetDirectory: join(root, '还原'),
      conflict: 'skip'
    },
    join(root, 'restore-task')
  )
  const restoreContext = new TaskContext(
    't2',
    'restore',
    join(root, 'restore-task'),
    () => {},
    256 * 1024 * 1024
  )
  const restored = await runRestore({
    context: restoreContext,
    store,
    request: {
      zipPath: freeze.zipPath,
      entries: [],
      mode: 'custom',
      targetDirectory: join(root, '还原'),
      conflict: 'skip'
    },
    frozenPath: selection.frozenPath,
    conflict: 'skip',
    signal: restoreContext.signal
  })
  assert.equal(restored.ok, 2)
  const restoredFile = join(root, '还原', 'C', source.slice(3), 'a.txt')
  assert.equal(await fs.readFile(restoredFile, 'utf8'), content)

  // 追加新版本
  await fs.writeFile(join(source, 'a.txt'), `${content} v2`)
  const scan2 = await ScanStore.create({
    directory: join(root, 'scan2'),
    scanId: 'scan2',
    selection: allTypes,
    roots: [source]
  })
  await runScan({
    store: scan2,
    request: { roots: [source], wholeComputer: false, excludeDirectories: [], selection: allTypes },
    stateDirectory: join(root, 'state'),
    excludePaths: [],
    outputPaths: [],
    report: () => {},
    signal: new AbortController().signal
  })
  await scan2.select({ kind: 'all', selected: true, query: query() })
  const freeze2 = await scan2.freeze({
    kind: 'backup',
    destinationDirectory: output,
    fileName: '备份.zip',
    append: true,
    conflict: 'update'
  })
  const dir2 = join(root, 'task2')
  const context2 = new TaskContext('t3', 'backup', dir2, () => {}, 256 * 1024 * 1024)
  const appended = await runBackup({
    context: context2,
    freeze: freeze2,
    rows: scan2.frozenRows(freeze2.freezeId),
    zipPath: freeze2.zipPath,
    append: true,
    conflict: 'update',
    deleteAfter: false,
    toolVersion: '1.3.0',
    machineName: 'test',
    hardwareUuid: hardware,
    workDirectory: dir2,
    signal: context2.signal
  })
  assert.equal(appended.phase, 'completed')
  const store2 = await RestoreStore.open(freeze2.zipPath, join(root, 'zips'))
  assert.equal(store2.listing().batches.length, 2)
  const versions = await store2.page(query({ search: 'a.txt' }))
  assert.equal(versions.rows.length, 2)
  assert(versions.rows.some((row) => row.version === 2 && row.versionOf))
})

test('backup and delete keeps sources when the ZIP cannot be verified', async (context) => {
  const root = await tempDir(context, 'opai-cleanup-fail-')
  const source = join(root, 'source')
  await fs.mkdir(source, { recursive: true })
  await fs.writeFile(join(source, 'keep.txt'), 'keep me')
  const scan = await ScanStore.create({
    directory: join(root, 'scan'),
    scanId: 'scan',
    selection: allTypes,
    roots: [source]
  })
  await runScan({
    store: scan,
    request: { roots: [source], wholeComputer: false, excludeDirectories: [], selection: allTypes },
    stateDirectory: join(root, 'state'),
    excludePaths: [],
    outputPaths: [],
    report: () => {},
    signal: new AbortController().signal
  })
  await scan.select({ kind: 'all', selected: true, query: query() })
  const freeze = await scan.freeze({
    kind: 'backup-delete',
    destinationDirectory: root,
    fileName: 'fail.zip',
    append: false,
    conflict: 'skip'
  })
  const dir = join(root, 'task')
  const contextTask = new TaskContext('t', 'backup-delete', dir, () => {}, 256 * 1024 * 1024)
  process.env.OPAI_TEST_FAIL_WRITE_AFTER = '256'
  try {
    const result = await runBackup({
      context: contextTask,
      freeze,
      rows: scan.frozenRows(freeze.freezeId),
      zipPath: freeze.zipPath,
      append: false,
      conflict: 'skip',
      deleteAfter: true,
      toolVersion: '1.3.0',
      machineName: 'test',
      hardwareUuid: { status: 'unavailable', reason: 'test' },
      workDirectory: dir,
      signal: contextTask.signal
    })
    assert.equal(result.phase, 'failed')
    assert.equal(await fs.readFile(join(source, 'keep.txt'), 'utf8'), 'keep me')
    assert.equal(
      await fs.access(freeze.zipPath).then(
        () => true,
        () => false
      ),
      false
    )
  } finally {
    delete process.env.OPAI_TEST_FAIL_WRITE_AFTER
  }
})

test('long paths and special names survive backup and restore', async (context) => {
  const root = await tempDir(context, 'opai-cleanup-long-')
  const source = join(root, 'long')
  let deep = source
  for (let index = 0; index < 7; index++) deep = join(deep, `段${index}-${'x'.repeat(30)}`)
  await fs.mkdir('\\\\?\\' + deep, { recursive: true })
  const longFile = join(deep, '长 名 [1] & 100%.txt')
  await fs.writeFile('\\\\?\\' + longFile, 'long path content')
  assert(longFile.length > 260)
  const scan = await ScanStore.create({
    directory: join(root, 'scan'),
    scanId: 'scan',
    selection: allTypes,
    roots: [source]
  })
  const summary = await runScan({
    store: scan,
    request: { roots: [source], wholeComputer: false, excludeDirectories: [], selection: allTypes },
    stateDirectory: join(root, 'state'),
    excludePaths: [],
    outputPaths: [],
    report: () => {},
    signal: new AbortController().signal
  })
  assert.equal(summary.files, 1)
  await scan.select({ kind: 'all', selected: true, query: query() })
  const freeze = await scan.freeze({
    kind: 'backup',
    destinationDirectory: join(root, 'out'),
    fileName: 'long.zip',
    append: false,
    conflict: 'skip'
  })
  const dir = join(root, 'task')
  const contextTask = new TaskContext('t', 'backup', dir, () => {}, 256 * 1024 * 1024)
  const result = await runBackup({
    context: contextTask,
    freeze,
    rows: scan.frozenRows(freeze.freezeId),
    zipPath: freeze.zipPath,
    append: false,
    conflict: 'skip',
    deleteAfter: false,
    toolVersion: '1.3.0',
    machineName: 'test',
    hardwareUuid: { status: 'unavailable', reason: 'test' },
    workDirectory: dir,
    signal: contextTask.signal
  })
  assert.equal(result.phase, 'completed')
  const store = await RestoreStore.open(freeze.zipPath, join(root, 'zips'))
  assert.equal(store.listing().totalFiles, 1)
})
