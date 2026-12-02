/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')

const artifactDir = path.resolve('artifacts')
fs.mkdirSync(artifactDir, { recursive: true })
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'opai-cleanup-smoke-'))
app.setPath('userData', work)
BrowserWindow.prototype.show = function () {
  /* 截图由测试显式捕获，避免窗口抢占前台。 */
}

const report = { checks: [], memory: [], ok: false }
let window
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const evaluate = (code) => window.webContents.executeJavaScript(code, true)

async function waitFor(code, description, timeout = 60000) {
  const started = Date.now()
  while (!(await evaluate(code))) {
    if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${description}`)
    await delay(150)
  }
}
async function getWindow(timeout = 20000) {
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

async function pollTask(taskId) {
  for (let index = 0; index < 600; index++) {
    const result = await evaluate(
      `window.api.cleanup.taskState(${JSON.stringify(taskId)}).then((r) => r.ok ? JSON.stringify(r.data) : null)`
    )
    if (result) {
      const state = JSON.parse(result)
      if (state && ['completed', 'failed', 'cancelled', 'resource'].includes(state.phase))
        return state
    }
    await delay(250)
  }
  throw new Error('task did not finish')
}

require('../out/main/index.js')

app.whenReady().then(async () => {
  try {
    window = await getWindow()
    window.webContents.setBackgroundThrottling(false)
    window.setContentSize(1280, 860)
    if (window.webContents.isLoading())
      await new Promise((resolve) => window.webContents.once('did-finish-load', resolve))

    await evaluate(
      `Array.from(document.querySelectorAll('.tool-navigation-button')).find(button => button.textContent.includes('文件归集')).click()`
    )
    await waitFor(
      `document.querySelector('.cleanup-tool, main') && document.body.innerText.includes('文件类型')`,
      'cleanup view'
    )
    assert(await evaluate(`document.querySelectorAll('.cleanup-view-switch button').length === 2`))
    assert(
      await evaluate(
        `Array.from(document.querySelectorAll('.cleanup-view-switch button')).some(button => button.textContent.includes('备份还原'))`
      )
    )
    assert(
      await evaluate(
        `document.body.innerText.includes('扫描范围') && document.body.innerText.includes('文件类型')`
      )
    )
    assert(
      await evaluate(
        `Array.from(document.querySelectorAll('.cleanup-card, section')).some(card => card.textContent.includes('音频文件'))`
      )
    )
    passed('cleanup view renders scope, type groups and both views')

    const preferences = await evaluate('window.api.cleanup.preferences()')
    assert.equal(preferences.ok, true, JSON.stringify(preferences))
    const drives = await evaluate('window.api.cleanup.listDrives()')
    assert.equal(drives.ok, true)
    assert(drives.data.length >= 1)
    passed('preferences and drive enumeration through IPC')

    const source = path.join(work, '资料 集')
    const output = path.join(work, '备份输出')
    fs.mkdirSync(path.join(source, '子目录'), { recursive: true })
    fs.mkdirSync(output, { recursive: true })
    const files = [
      { name: 'report.txt', content: 'hello cleanup 中文' },
      { name: '子目录/data.bin', content: Buffer.alloc(300_000, 9) },
      { name: 'name[1] & 100%.json', content: '{"a":1}' }
    ]
    for (const file of files) fs.writeFileSync(path.join(source, file.name), file.content)

    const started = await evaluate(
      `window.api.cleanup.startScan(${JSON.stringify({
        roots: [source],
        wholeComputer: false,
        excludeDirectories: [],
        selection: { allTypes: true, groups: [], extensions: [] }
      })})`
    )
    assert.equal(started.ok, true, JSON.stringify(started))
    const scanId = started.data.scanId
    let state = null
    for (let index = 0; index < 200; index++) {
      const value = await evaluate(
        `window.api.cleanup.scanState(${JSON.stringify(scanId)}).then((r) => r.ok ? JSON.stringify(r.data) : null)`
      )
      if (value) {
        state = JSON.parse(value)
        if (state.phase === 'ready' || state.phase === 'failed' || state.phase === 'cancelled')
          break
      }
      await delay(200)
    }
    assert.equal(state?.phase, 'ready', JSON.stringify(state))
    assert.equal(state.files, 3)

    const page = await evaluate(
      `window.api.cleanup.scanPage(${JSON.stringify(scanId)}, ${JSON.stringify({
        page: 1,
        pageSize: 20,
        search: '',
        sort: 'name',
        direction: 'asc'
      })})`
    )
    assert.equal(page.ok, true, JSON.stringify(page))
    assert.equal(page.data.total, 3)
    assert.equal(page.data.rows.length, 3)
    assert(page.data.rows.some((row) => row.name === 'name[1] & 100%.json'))
    passed('scan through worker process, paged query and special characters')

    const selection = await evaluate(
      `window.api.cleanup.select(${JSON.stringify(scanId)}, ${JSON.stringify({
        kind: 'all',
        query: { page: 1, pageSize: 20, search: '', sort: 'name', direction: 'asc' },
        selected: true
      })})`
    )
    assert.equal(selection.ok, true, JSON.stringify(selection))
    assert.equal(selection.data.files, 3)
    passed('select all filtered results stored on disk')

    const freeze = await evaluate(
      `window.api.cleanup.freeze(${JSON.stringify(scanId)}, ${JSON.stringify({
        kind: 'backup',
        destinationDirectory: output,
        fileName: '备份 结果.zip',
        append: false,
        conflict: 'skip'
      })})`
    )
    assert.equal(freeze.ok, true, JSON.stringify(freeze))
    assert.equal(freeze.data.files, 3)

    const task = await evaluate(
      `window.api.cleanup.startTask(${JSON.stringify({ kind: 'backup', freezeId: freeze.data.freezeId })})`
    )
    assert.equal(task.ok, true, JSON.stringify(task))
    for (let index = 0; index < 40; index++) {
      const metrics = app.getAppMetrics().filter((metric) => metric.type === 'Utility')
      for (const metric of metrics)
        report.memory.push({
          at: Date.now(),
          privateBytes: metric.memory.privateBytes,
          workingSet: metric.memory.workingSetSize
        })
      await delay(100)
    }
    const taskState = await pollTask(task.data.taskId)
    assert.equal(taskState.phase, 'completed', JSON.stringify(taskState.result))
    assert.equal(taskState.progress.ok, 3)
    const zipPath = freeze.data.zipPath
    assert(fs.existsSync(zipPath))
    assert.equal(fs.readFileSync(zipPath).readUInt32LE(0), 0x04034b50)
    passed('backup task completes in worker and produces a valid ZIP')

    const listing = await evaluate(`window.api.cleanup.openZip(${JSON.stringify(zipPath)})`)
    assert.equal(listing.ok, true, JSON.stringify(listing))
    assert.equal(listing.data.format, 'opai')
    assert.equal(listing.data.batches[0].verdict, 'match')
    assert.equal(listing.data.totalFiles, 3)
    passed('ZIP listing with batch credential verdict A (match)')

    const restorePage = await evaluate(
      `window.api.cleanup.restorePage(${JSON.stringify(zipPath)}, ${JSON.stringify({
        page: 1,
        pageSize: 20,
        search: '',
        sort: 'name',
        direction: 'asc'
      })})`
    )
    assert.equal(restorePage.ok, true, JSON.stringify(restorePage))
    assert.equal(restorePage.data.rows.length, 3)
    assert.equal(restorePage.data.batches[0].hardwareCrossCheck, 'matched')

    const target = path.join(work, '还原目标')
    const check = await evaluate(
      `window.api.cleanup.checkRestore(${JSON.stringify({
        zipPath,
        entries: {
          all: true,
          query: { page: 1, pageSize: 20, search: '', sort: 'name', direction: 'asc' }
        },
        mode: 'custom',
        targetDirectory: target,
        conflict: 'skip'
      })})`
    )
    assert.equal(check.ok, true, JSON.stringify(check))
    assert.equal(check.data.blocked, 0)
    assert.equal(check.data.ok, 3)

    const restoreTask = await evaluate(
      `window.api.cleanup.startTask(${JSON.stringify({
        kind: 'restore',
        restore: {
          zipPath,
          entries: {
            all: true,
            query: { page: 1, pageSize: 20, search: '', sort: 'name', direction: 'asc' }
          },
          mode: 'custom',
          targetDirectory: target,
          conflict: 'skip'
        }
      })})`
    )
    assert.equal(restoreTask.ok, true, JSON.stringify(restoreTask))
    const restored = await pollTask(restoreTask.data.taskId)
    assert.equal(restored.phase, 'completed', JSON.stringify(restored.result))
    assert.equal(restored.progress.ok, 3)
    for (const file of files) {
      const restoredPath = path.join(target, 'C', source.slice(3), file.name)
      const expected = crypto.createHash('sha256').update(file.content).digest('hex')
      const actual = crypto.createHash('sha256').update(fs.readFileSync(restoredPath)).digest('hex')
      assert.equal(actual, expected, `restored ${file.name}`)
    }
    passed('restore to target directory preserves hierarchy, special names and content')

    const results = await evaluate(
      `window.api.cleanup.taskResults(${JSON.stringify(restored.result.taskId)}, ${JSON.stringify({
        page: 1,
        pageSize: 20,
        search: '',
        sort: 'name',
        direction: 'asc'
      })})`
    )
    assert.equal(results.ok, true, JSON.stringify(results))
    assert.equal(results.data.total, 3)
    passed('task result paging from disk index')

    window.showInactive()
    await delay(300)
    await fs.promises.writeFile(
      path.join(artifactDir, 'cleanup-desktop.png'),
      (await window.webContents.capturePage()).toPNG()
    )
    report.ok = true
    fs.writeFileSync(
      path.join(artifactDir, 'cleanup-smoke-report.json'),
      JSON.stringify(report, null, 2)
    )
    console.log(
      JSON.stringify({
        memorySamples: report.memory.length,
        peakPrivateKb: Math.max(...report.memory.map((item) => item.privateBytes))
      })
    )
    app.exit(0)
  } catch (error) {
    report.error = error.stack
    console.error(error)
    try {
      fs.writeFileSync(
        path.join(artifactDir, 'cleanup-smoke-report.json'),
        JSON.stringify(report, null, 2)
      )
      await fs.promises.writeFile(
        path.join(artifactDir, 'cleanup-failure.png'),
        (await window.webContents.capturePage()).toPNG()
      )
    } catch {
      /* ignore */
    }
    app.exit(1)
    setTimeout(() => process.exit(1), 2000).unref()
  }
})

setTimeout(() => {
  console.error('cleanup smoke exceeded 180 seconds')
  app.exit(1)
  setTimeout(() => process.exit(1), 1000).unref()
}, 180000).unref()
