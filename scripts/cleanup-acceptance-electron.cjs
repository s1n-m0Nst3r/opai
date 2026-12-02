/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
/**
 * 文件归集规模/内存验收：
 *   node_modules/.bin/electron scripts/cleanup-acceptance-electron.cjs --scenario=large|many|cancel|crash|disk
 * 每个场景单独进程运行，便于设置测试用环境变量。
 */
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const scenario =
  (process.argv.find((item) => item.startsWith('--scenario=')) || '').split('=')[1] || 'large'
const artifactDir = path.resolve('artifacts')
fs.mkdirSync(artifactDir, { recursive: true })
const work = fs.mkdtempSync(path.join(os.tmpdir(), `opai-accept-${scenario}-`))
app.setPath('userData', path.join(work, 'userdata'))
BrowserWindow.prototype.show = function () {
  /* 截图由测试显式捕获，避免窗口抢占前台。 */
}

const report = {
  scenario,
  checks: [],
  peaks: { main: 0, renderer: 0, worker: 0 },
  samples: [],
  ok: false
}
let window
let sampler = null

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const evaluate = (code) => window.webContents.executeJavaScript(code, true)

async function waitFor(code, description, timeout = 60000) {
  const started = Date.now()
  while (!(await evaluate(code))) {
    if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${description}`)
    await delay(150)
  }
}
async function getWindow(timeout = 30000) {
  const started = Date.now()
  while (true) {
    const [win] = BrowserWindow.getAllWindows()
    if (win) return win
    if (Date.now() - started > timeout) throw new Error('Timed out waiting for window')
    await delay(50)
  }
}
function passed(name) {
  report.checks.push(name)
  console.log(`PASS ${name}`)
}
function startSampler() {
  sampler = setInterval(() => {
    const metrics = app.getAppMetrics()
    const memoryOf = (type) =>
      metrics
        .filter((item) => item.type === type)
        .reduce((sum, item) => sum + (item.memory.privateBytes || 0), 0)
    const main = memoryOf('Browser')
    const renderer = memoryOf('Tab')
    const worker = memoryOf('Utility')
    report.peaks.main = Math.max(report.peaks.main, main)
    report.peaks.renderer = Math.max(report.peaks.renderer, renderer)
    report.peaks.worker = Math.max(report.peaks.worker, worker)
    if (report.samples.length < 2000)
      report.samples.push({ at: Date.now(), main, renderer, worker })
  }, 250)
  sampler.unref()
}
function stopSampler() {
  if (sampler) clearInterval(sampler)
  sampler = null
}

async function scanAll(roots) {
  const started = await evaluate(
    `window.api.cleanup.startScan(${JSON.stringify({ roots, wholeComputer: false, excludeDirectories: [], selection: { allTypes: true, groups: [], extensions: [] } })})`
  )
  assert.equal(started.ok, true, JSON.stringify(started))
  const scanId = started.data.scanId
  const begin = Date.now()
  let state = null
  while (Date.now() - begin < 30 * 60 * 1000) {
    const value = await evaluate(
      `window.api.cleanup.scanState(${JSON.stringify(scanId)}).then((r) => r.ok ? JSON.stringify(r.data) : null)`
    )
    if (value) {
      state = JSON.parse(value)
      if (['ready', 'failed', 'cancelled'].includes(state.phase)) break
    }
    await delay(250)
  }
  assert.equal(state?.phase, 'ready', JSON.stringify(state))
  return { scanId, state, durationMs: Date.now() - begin }
}

async function selectAll(scanId) {
  const selection = await evaluate(
    `window.api.cleanup.select(${JSON.stringify(scanId)}, ${JSON.stringify({ kind: 'all', selected: true, query: { page: 1, pageSize: 100, search: '', sort: 'name', direction: 'asc' } })})`
  )
  assert.equal(selection.ok, true, JSON.stringify(selection))
  return selection.data
}

async function freezeAndRun(scanId, options, kind) {
  const freeze = await evaluate(
    `window.api.cleanup.freeze(${JSON.stringify(scanId)}, ${JSON.stringify({ kind, conflict: 'skip', append: false, ...options })})`
  )
  assert.equal(freeze.ok, true, JSON.stringify(freeze))
  const task = await evaluate(
    `window.api.cleanup.startTask(${JSON.stringify({ kind, freezeId: freeze.data.freezeId })})`
  )
  assert.equal(task.ok, true, JSON.stringify(task))
  return { freeze: freeze.data, taskId: task.data.taskId }
}

async function waitTask(taskId, timeout = 60 * 60 * 1000) {
  const begin = Date.now()
  let state = null
  while (Date.now() - begin < timeout) {
    const value = await evaluate(
      `window.api.cleanup.taskState(${JSON.stringify(taskId)}).then((r) => r.ok ? JSON.stringify(r.data) : null)`
    )
    if (value) {
      state = JSON.parse(value)
      if (state && ['completed', 'failed', 'cancelled', 'resource'].includes(state.phase))
        return state
    }
    await delay(250)
  }
  throw new Error('task timeout')
}

async function makeLargeFile(filePath, bytes) {
  const block = crypto.randomBytes(1024 * 1024)
  const stream = fs.createWriteStream(filePath)
  for (let written = 0; written < bytes; written += block.length) {
    if (!stream.write(block)) await new Promise((resolve) => stream.once('drain', resolve))
  }
  stream.end()
  await new Promise((resolve, reject) => stream.on('close', resolve).on('error', reject))
}

async function hashFile(filePath) {
  const hash = crypto.createHash('sha256')
  const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 })
  for await (const chunk of stream) hash.update(chunk)
  return hash.digest('hex')
}

async function scenarioLarge() {
  const source = path.join(work, 'large-source')
  const output = path.join(work, 'large-output')
  const restoreTarget = path.join(work, 'large-restore')
  fs.mkdirSync(source, { recursive: true })
  fs.mkdirSync(output, { recursive: true })
  const big = path.join(source, 'big.bin')
  const size = 4 * 1024 * 1024 * 1024 + 4096
  console.log(`creating ${size} byte file...`)
  let begin = Date.now()
  await makeLargeFile(big, size)
  report.createMs = Date.now() - begin
  const actualSize = fs.statSync(big).size
  report.sourceBytes = actualSize
  passed(`created a ${(size / 1024 ** 3).toFixed(2)} GiB source file`)
  begin = Date.now()
  const scan = await scanAll([source])
  report.scanMs = Date.now() - begin
  assert.equal(scan.state.files, 1)
  passed('scanned the 4 GiB file')
  const selection = await selectAll(scan.scanId)
  assert.equal(selection.files, 1)
  begin = Date.now()
  const run = await freezeAndRun(
    scan.scanId,
    { destinationDirectory: output, fileName: 'large.zip' },
    'backup'
  )
  const task = await waitTask(run.taskId)
  report.backupMs = Date.now() - begin
  assert.equal(task.phase, 'completed', JSON.stringify(task.result))
  report.zipBytes = fs.statSync(run.freeze.zipPath).size
  passed(
    `backup of 4 GiB file completed in ${(report.backupMs / 1000).toFixed(1)}s (zip ${(report.zipBytes / 1024 ** 2).toFixed(1)} MiB)`
  )

  const listing = await evaluate(
    `window.api.cleanup.openZip(${JSON.stringify(run.freeze.zipPath)})`
  )
  assert.equal(listing.ok, true)
  assert.equal(listing.data.batches[0].verdict, 'match')
  const entryPage = await evaluate(
    `window.api.cleanup.restorePage(${JSON.stringify(run.freeze.zipPath)}, ${JSON.stringify({ page: 1, pageSize: 10, search: '', sort: 'name', direction: 'asc' })})`
  )
  assert.equal(entryPage.ok, true)
  assert.equal(entryPage.data.rows[0].size, actualSize)
  passed('listed the 4 GiB entry with matching credential')

  begin = Date.now()
  const restoreTask = await evaluate(
    `window.api.cleanup.startTask(${JSON.stringify({ kind: 'restore', restore: { zipPath: run.freeze.zipPath, entries: { all: true, query: { page: 1, pageSize: 10, search: '', sort: 'name', direction: 'asc' } }, mode: 'custom', targetDirectory: restoreTarget, conflict: 'skip' } })})`
  )
  assert.equal(restoreTask.ok, true)
  const restored = await waitTask(restoreTask.data.taskId)
  report.restoreMs = Date.now() - begin
  assert.equal(restored.phase, 'completed', JSON.stringify(restored.result))
  const restoredPath = path.join(restoreTarget, 'C', source.slice(3), 'big.bin')
  assert.equal(fs.statSync(restoredPath).size, actualSize)
  const [a, b] = [await hashFile(big), await hashFile(restoredPath)]
  assert.equal(a, b)
  report.restoredBytes = fs.statSync(restoredPath).size
  passed(`restored the 4 GiB file in ${(report.restoreMs / 1000).toFixed(1)}s and verified SHA-256`)

  begin = Date.now()
  const appendSource = path.join(source, 'second.txt')
  fs.writeFileSync(appendSource, 'append after 4 GiB')
  const scan2 = await scanAll([source])
  await selectAll(scan2.scanId)
  const freeze2 = await evaluate(
    `window.api.cleanup.freeze(${JSON.stringify(scan2.scanId)}, ${JSON.stringify({ kind: 'backup', destinationDirectory: output, fileName: 'large.zip', append: true, conflict: 'skip' })})`
  )
  const appendTask = await evaluate(
    `window.api.cleanup.startTask(${JSON.stringify({ kind: 'backup', freezeId: freeze2.data.freezeId })})`
  )
  const appended = await waitTask(appendTask.data.taskId)
  report.appendMs = Date.now() - begin
  assert.equal(appended.phase, 'completed', JSON.stringify(appended.result))
  assert.equal(fs.statSync(run.freeze.zipPath).size > report.zipBytes, true)
  const appendListing = await evaluate(
    `window.api.cleanup.openZip(${JSON.stringify(run.freeze.zipPath)})`
  )
  assert.equal(appendListing.data.batches.length, 2)
  passed(
    `appended to the 4 GiB ZIP in ${(report.appendMs / 1000).toFixed(1)}s; old entries and batches preserved`
  )
}

async function scenarioMany() {
  const source = path.join(work, 'many-source')
  const output = path.join(work, 'many-output')
  fs.mkdirSync(output, { recursive: true })
  const total = 100000
  const started = Date.now()
  for (let directory = 0; directory < 100; directory++) {
    const dir = path.join(source, `dir-${String(directory).padStart(3, '0')}`)
    fs.mkdirSync(dir, { recursive: true })
    for (let file = 0; file < total / 100; file++) {
      fs.writeFileSync(path.join(dir, `file-${String(file).padStart(4, '0')}.txt`), 'x')
    }
  }
  report.createMs = Date.now() - started
  passed(`created ${total} small files`)

  const scan = await scanAll([source])
  report.scanMs = scan.durationMs
  assert.equal(scan.state.files, total)
  passed(`scanned ${total} files`)

  const page = await evaluate(
    `window.api.cleanup.scanPage(${JSON.stringify(scan.scanId)}, ${JSON.stringify({ page: 500, pageSize: 100, search: '', sort: 'name', direction: 'asc' })})`
  )
  assert.equal(page.ok, true, JSON.stringify(page))
  assert.equal(page.data.total, total)
  assert.equal(page.data.rows.length, 100)
  report.pageQueryMs = Date.now() - started
  passed('paged query at page 500 with bounded result set')

  const selection = await selectAll(scan.scanId)
  assert.equal(selection.files, total)
  const begin = Date.now()
  const run = await freezeAndRun(
    scan.scanId,
    { destinationDirectory: output, fileName: 'many.zip' },
    'backup'
  )
  const task = await waitTask(run.taskId)
  report.backupMs = Date.now() - begin
  assert.equal(task.phase, 'completed', JSON.stringify(task.result))
  assert.equal(task.progress.ok, total)
  report.zipBytes = fs.statSync(run.freeze.zipPath).size
  passed(
    `backed up ${total} files in ${(report.backupMs / 1000).toFixed(1)}s (zip ${(report.zipBytes / 1024 ** 2).toFixed(1)} MiB)`
  )

  const listing = await evaluate(
    `window.api.cleanup.openZip(${JSON.stringify(run.freeze.zipPath)})`
  )
  assert.equal(listing.ok, true)
  assert.equal(listing.data.totalFiles, total)
  const restorePage = await evaluate(
    `window.api.cleanup.restorePage(${JSON.stringify(run.freeze.zipPath)}, ${JSON.stringify({ page: 1000, pageSize: 50, search: 'file-0500', sort: 'name', direction: 'desc' })})`
  )
  assert.equal(restorePage.ok, true, JSON.stringify(restorePage))
  report.listingTotal = listing.data.totalFiles
  passed('large ZIP listing and restore paging')
}

async function scenarioCancel() {
  const source = path.join(work, 'cancel-source')
  const output = path.join(work, 'cancel-output')
  fs.mkdirSync(output, { recursive: true })
  for (let index = 0; index < 400; index++) {
    fs.mkdirSync(path.join(source, `d${index % 20}`), { recursive: true })
    fs.writeFileSync(
      path.join(source, `d${index % 20}`, `f${index}.bin`),
      crypto.randomBytes(256 * 1024)
    )
  }
  const scan = await scanAll([source])
  await selectAll(scan.scanId)
  const initial = await freezeAndRun(
    scan.scanId,
    { destinationDirectory: output, fileName: 'cancel.zip' },
    'backup'
  )
  const initialTask = await waitTask(initial.taskId)
  assert.equal(initialTask.phase, 'completed', JSON.stringify(initialTask.result))
  const target = initial.freeze.zipPath
  const before = fs.statSync(target).size
  const run = await freezeAndRun(
    scan.scanId,
    { destinationDirectory: output, fileName: 'cancel.zip', append: true, conflict: 'overwrite' },
    'backup'
  )
  await delay(1500)
  const cancel = await evaluate(`window.api.cleanup.cancelTask(${JSON.stringify(run.taskId)})`)
  assert.equal(cancel.ok, true)
  const task = await waitTask(run.taskId)
  assert.equal(task.phase, 'cancelled', JSON.stringify(task.result))
  assert.equal(fs.statSync(target).size, before)
  const leftovers = fs.readdirSync(output).filter((name) => name.startsWith('.opai-backup-'))
  assert.equal(leftovers.length, 0)
  passed('cancel keeps the original ZIP byte-for-byte and removes temporary files')
}

async function scenarioCrash() {
  const source = path.join(work, 'crash-source')
  const output = path.join(work, 'crash-output')
  fs.mkdirSync(output, { recursive: true })
  for (let index = 0; index < 400; index++) {
    fs.mkdirSync(path.join(source, `d${index % 20}`), { recursive: true })
    fs.writeFileSync(
      path.join(source, `d${index % 20}`, `f${index}.bin`),
      crypto.randomBytes(256 * 1024)
    )
  }
  const scan = await scanAll([source])
  await selectAll(scan.scanId)
  const run = await freezeAndRun(
    scan.scanId,
    { destinationDirectory: output, fileName: 'crash.zip' },
    'backup'
  )
  await delay(1200)
  const workerMetric = app
    .getAppMetrics()
    .find(
      (metric) =>
        metric.type === 'Utility' &&
        (metric.name === 'opai-cleanup' || metric.serviceName === 'opai-cleanup')
    )
  const workerPid =
    workerMetric?.pid || app.getAppMetrics().find((metric) => metric.type === 'Utility')?.pid
  assert(workerPid, 'worker process not found')
  process.kill(workerPid)
  const task = await waitTask(run.taskId, 60000)
  assert.equal(task.phase, 'failed', JSON.stringify(task.result))
  await delay(1500)
  const leftovers = fs.readdirSync(output).filter((name) => name.startsWith('.opai-backup-'))
  assert.equal(leftovers.length, 0)
  passed('worker crash marks the task failed and main cleans temporary ZIP files')
}

async function scenarioLocks() {
  const source = path.join(work, 'lock-source')
  fs.mkdirSync(source, { recursive: true })
  const lockedFile = path.join(source, 'locked.txt')
  fs.writeFileSync(lockedFile, 'locked content')
  fs.writeFileSync(path.join(source, 'free.txt'), 'free content')
  const holder = require('node:child_process').spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `$f=[IO.File]::Open('${lockedFile}','Open','Read','None'); Start-Sleep -Seconds 120`
    ],
    { windowsHide: true, stdio: 'ignore' }
  )
  await delay(1200)
  try {
    const scan = await scanAll([source])
    await selectAll(scan.scanId)
    const run = await freezeAndRun(scan.scanId, {}, 'delete')
    const task = await waitTask(run.taskId)
    assert(['completed', 'failed'].includes(task.phase), JSON.stringify(task.result))
    assert(task.progress.failed >= 1, JSON.stringify(task.progress))
    assert(fs.existsSync(lockedFile), 'locked file must remain')
    assert(!fs.existsSync(path.join(source, 'free.txt')), 'unlocked file must be deleted')
    passed('permanent delete reports locked files and removes unlocked files')
    const locks = await evaluate(`window.api.cleanup.listLocks(${JSON.stringify(run.taskId)})`)
    assert.equal(locks.ok, true, JSON.stringify(locks))
    const holderPid = locks.data.find((item) => item.pid === holder.pid) || locks.data[0]
    assert(holderPid, JSON.stringify(locks.data))
    const resolved = await evaluate(
      `window.api.cleanup.resolveLocks(${JSON.stringify(run.taskId)}, ${JSON.stringify([holderPid.pid])})`
    )
    assert.equal(resolved.ok, true, JSON.stringify(resolved))
    await delay(1500)
    assert(!fs.existsSync(lockedFile), 'locked file should be deleted after resolving the lock')
    passed('lock resolution closes the holder and retries the deletion')
  } finally {
    try {
      holder.kill()
    } catch {
      /* 已退出 */
    }
  }
}

async function scenarioDisk() {
  const source = path.join(work, 'disk-source')
  const output = path.join(work, 'disk-output')
  fs.mkdirSync(output, { recursive: true })
  fs.mkdirSync(source, { recursive: true })
  for (let index = 0; index < 50; index++)
    fs.writeFileSync(path.join(source, `f${index}.bin`), Buffer.alloc(128 * 1024, 1))
  const scan = await scanAll([source])
  await selectAll(scan.scanId)
  const run = await freezeAndRun(
    scan.scanId,
    { destinationDirectory: output, fileName: 'disk.zip' },
    'backup-delete'
  )
  const task = await waitTask(run.taskId)
  assert.equal(task.phase, 'failed', JSON.stringify(task.result))
  assert.equal(fs.existsSync(run.freeze.zipPath), false)
  const remaining = fs.readdirSync(source).length
  assert.equal(remaining, 50)
  passed('simulated disk-full failure keeps every source file and leaves no ZIP')
}

require('../out/main/index.js')

app.whenReady().then(async () => {
  try {
    window = await getWindow()
    window.webContents.setBackgroundThrottling(false)
    window.setContentSize(1280, 860)
    if (window.webContents.isLoading())
      await new Promise((resolve) => window.webContents.once('did-finish-load', resolve))
    await waitFor('Boolean(window.api && window.api.cleanup)', 'cleanup API')
    startSampler()
    const handlers = {
      large: scenarioLarge,
      many: scenarioMany,
      cancel: scenarioCancel,
      crash: scenarioCrash,
      disk: scenarioDisk,
      locks: scenarioLocks
    }
    await handlers[scenario]()
    stopSampler()
    report.ok = true
    fs.writeFileSync(
      path.join(artifactDir, `cleanup-acceptance-${scenario}.json`),
      JSON.stringify(report, null, 2)
    )
    console.log(
      JSON.stringify({
        scenario,
        peaksMiB: {
          main: +(report.peaks.main / 1024).toFixed(1),
          renderer: +(report.peaks.renderer / 1024).toFixed(1),
          worker: +(report.peaks.worker / 1024).toFixed(1)
        }
      })
    )
    app.exit(0)
  } catch (error) {
    stopSampler()
    report.error = error.stack
    console.error(error)
    fs.writeFileSync(
      path.join(artifactDir, `cleanup-acceptance-${scenario}.json`),
      JSON.stringify(report, null, 2)
    )
    app.exit(1)
    setTimeout(() => process.exit(1), 2000).unref()
  }
})

setTimeout(
  () => {
    stopSampler()
    console.error('acceptance timed out')
    fs.writeFileSync(
      path.join(artifactDir, `cleanup-acceptance-${scenario}.json`),
      JSON.stringify(report, null, 2)
    )
    app.exit(1)
    setTimeout(() => process.exit(1), 1000).unref()
  },
  3 * 60 * 60 * 1000
).unref()
