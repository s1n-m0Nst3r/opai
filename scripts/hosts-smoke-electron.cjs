/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const artifactDir = path.resolve('artifacts')
fs.mkdirSync(artifactDir, { recursive: true })
const workDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'opai-hosts-smoke-'))
const fixturePath = path.join(workDirectory, 'hosts')
const backupDirectory = path.join(workDirectory, 'hosts-backups')
const fixture = [
  '# opai hosts smoke fixture',
  '#',
  '127.0.0.1\tlocalhost',
  '10.0.0.5\tdev.local intranet.local  # 开发环境',
  ''
].join('\r\n')

app.setPath('userData', workDirectory)
process.env.OPAI_HOSTS_FILE = fixturePath
fs.writeFileSync(fixturePath, fixture, 'utf8')

// Keep the window off-screen until the screenshot is taken.
BrowserWindow.prototype.show = function () {
  /* The smoke test captures the window explicitly. */
}

const report = { electron: process.versions.electron, os: os.release(), checks: [], ok: false }
let window
let finished = false
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const evaluate = (code) => window.webContents.executeJavaScript(code, true)

async function waitFor(code, timeout = 20000) {
  const started = Date.now()
  while (!(await evaluate(code))) {
    if (Date.now() - started > timeout) throw new Error(`Timed out: ${code}`)
    await delay(100)
  }
}

async function click(selector) {
  await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`)
  await delay(120)
}

async function getWindow(timeout = 20000) {
  const started = Date.now()
  while (true) {
    const [win] = BrowserWindow.getAllWindows()
    if (win) return win
    if (Date.now() - started > timeout) throw new Error('Timed out waiting for the main window')
    await delay(50)
  }
}

async function reloadPage() {
  const loaded = new Promise((resolve) => window.webContents.once('did-finish-load', resolve))
  window.webContents.reload()
  await loaded
}

async function type(selector, value) {
  await evaluate(
    `(() => {
      const input = document.querySelector(${JSON.stringify(selector)})
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, ${JSON.stringify(value)})
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`
  )
  await delay(80)
}

async function search(value) {
  await type('.hosts-toolbar input[type=search]', value)
}

async function openHostsTool() {
  await evaluate(
    `Array.from(document.querySelectorAll('.tool-navigation-button')).find(button => button.textContent.includes('Hosts')).click()`
  )
  await waitFor('Boolean(document.querySelector(".hosts-path")?.textContent)')
}

function passed(name) {
  report.checks.push(name)
  console.log(`PASS ${name}`)
}

require('../out/main/index.js')

app.whenReady().then(async () => {
  try {
    window = await getWindow()
    window.webContents.setBackgroundThrottling(false)
    window.setContentSize(1280, 800)
    if (window.webContents.isLoading())
      await new Promise((resolve) => window.webContents.once('did-finish-load', resolve))

    await openHostsTool()
    await waitFor('document.querySelectorAll(".hosts-table tbody tr").length === 2')

    const snapshot = await evaluate('window.api.hosts.load()')
    assert.equal(snapshot.ok, true, JSON.stringify(snapshot))
    assert.equal(snapshot.data.path, fixturePath)
    assert.equal(snapshot.data.exists, true)
    assert.equal(snapshot.data.draft, null)
    assert.equal(snapshot.data.writable, true)
    passed('loads the hosts fixture through IPC and lists both mappings')

    await click('.hosts-toolbar .primary')
    await waitFor('document.querySelector("dialog[open]") !== null')
    await type('#hosts-address', '10.20.30.40')
    await type('#hosts-hostnames', 'app.local api.app.local')
    await type('#hosts-comment', 'smoke')
    await click('.hosts-form .primary')
    await waitFor('document.querySelectorAll(".hosts-table tbody tr").length === 3')
    assert(await evaluate('Boolean(document.querySelector(".dirty-indicator"))'))
    passed('adds a mapping locally and marks the file as modified')

    await click('.hosts-actions .primary')
    await waitFor('Boolean(document.querySelector(".toast-message"))', 10000)
    await waitFor('!document.querySelector(".dirty-indicator")', 10000)
    const saved = fs.readFileSync(fixturePath, 'utf8')
    assert(saved.includes('10.20.30.40\tapp.local api.app.local\t# smoke'))
    assert.equal(snapshot.data.lastBackup, null)
    const backups = fs.readdirSync(backupDirectory).filter((name) => name.endsWith('.bak'))
    assert.equal(backups.length, 1)
    assert.equal(fs.readFileSync(path.join(backupDirectory, backups[0]), 'utf8'), fixture)
    passed('saves through IPC, creates one backup and keeps the original formatting')

    await click('.hosts-table tbody tr:first-child .switch input')
    assert(
      await evaluate(
        'document.querySelector(".hosts-table tbody tr:first-child .switch input").checked === false'
      )
    )
    await click('.hosts-actions .primary')
    await waitFor('!document.querySelector(".dirty-indicator")', 10000)
    assert(fs.readFileSync(fixturePath, 'utf8').includes('# 127.0.0.1\tlocalhost'))
    passed('disables a mapping by commenting it out')

    await click('.hosts-toolbar .segmented button:nth-child(3)')
    assert.equal(await evaluate('document.querySelectorAll(".hosts-table tbody tr").length'), 1)
    assert(
      await evaluate(
        'Array.from(document.querySelectorAll(".hosts-table tbody tr .switch input")).every(input => !input.checked)'
      )
    )
    await click('.hosts-toolbar .segmented button:nth-child(1)')
    await search('app.local')
    assert.equal(await evaluate('document.querySelectorAll(".hosts-table tbody tr").length'), 1)
    await search('no-such-host-xyz')
    assert(
      await evaluate('document.querySelector(".empty-state").textContent.includes("没有符合条件")')
    )
    await click('.empty-state .text-button')
    assert.equal(await evaluate('document.querySelectorAll(".hosts-table tbody tr").length'), 3)
    passed('status filter, search and empty state work')

    await click('.hosts-toolbar .secondary')
    await waitFor('document.querySelector("dialog[open] textarea") !== null')
    assert(
      await evaluate(
        'document.querySelector("dialog[open] textarea").value.includes("10.20.30.40")'
      )
    )
    await click('dialog[open] .dialog-actions .secondary')
    passed('raw text dialog reflects the current document')

    fs.writeFileSync(fixturePath, `${fixture}192.168.9.9\texternal.local\r\n`, 'utf8')
    await search('')
    await click('.hosts-table tbody tr:nth-child(3) .switch input')
    await waitFor('Boolean(document.querySelector(".dirty-indicator"))')
    await click('.hosts-actions .primary')
    await waitFor('Boolean(document.querySelector(".hosts-save-error"))', 10000)
    assert(
      await evaluate(
        'document.querySelector(".hosts-save-error").textContent.includes("已被其他程序修改")'
      )
    )
    await click('.hosts-save-error .text-button')
    await waitFor('document.querySelector("dialog[open]") !== null')
    await click('dialog[open] .dialog-actions .primary')
    await waitFor('Boolean(document.querySelector(".hosts-path").textContent)')
    await waitFor('document.querySelectorAll(".hosts-table tbody tr").length === 3')
    assert(
      await evaluate(
        'Array.from(document.querySelectorAll(".hostname")).some(node => node.textContent === "external.local")'
      )
    )
    passed('detects an external edit, refuses to overwrite and reloads on demand')

    await reloadPage()
    await openHostsTool()
    await waitFor('document.querySelectorAll(".hosts-table tbody tr").length === 3')
    assert.equal(await evaluate('document.querySelectorAll(".dirty-indicator").length'), 0)
    window.showInactive()
    await delay(300)
    await fs.promises.writeFile(
      path.join(artifactDir, 'hosts-desktop.png'),
      (await window.webContents.capturePage()).toPNG()
    )
    passed('state survives a renderer reload and the desktop layout renders')

    window.setContentSize(860, 560)
    await delay(200)
    assert(await evaluate('document.documentElement.scrollWidth <= innerWidth'))
    assert(
      await evaluate(
        'document.querySelector(".hosts-footer").getBoundingClientRect().bottom <= innerHeight'
      )
    )
    await fs.promises.writeFile(
      path.join(artifactDir, 'hosts-compact.png'),
      (await window.webContents.capturePage()).toPNG()
    )
    passed('compact window keeps the footer and table usable')

    const diskContent = fs.readFileSync(fixturePath, 'utf8')
    const digest = crypto.createHash('sha256').update(fs.readFileSync(fixturePath)).digest('hex')
    fs.writeFileSync(
      path.join(workDirectory, 'hosts-draft.json'),
      JSON.stringify({
        version: 1,
        content: `${diskContent}172.16.0.9\tdraft.local\r\n`,
        digest,
        savedAt: new Date().toISOString()
      })
    )
    await reloadPage()
    await openHostsTool()
    await waitFor('Boolean(document.querySelector(".dirty-indicator"))')
    await waitFor('document.querySelectorAll(".hosts-table tbody tr").length === 4')
    assert(await evaluate('document.body.innerText.includes("已恢复重启前的修改")'))
    await click('.hosts-actions .secondary')
    await waitFor('!document.querySelector(".dirty-indicator")')
    assert.equal(await evaluate('document.querySelectorAll(".hosts-table tbody tr").length'), 3)
    await delay(300)
    assert.equal(fs.existsSync(path.join(workDirectory, 'hosts-draft.json')), false)
    passed('restores a pending draft after restart and discards it on undo')

    report.ok = true
    fs.writeFileSync(
      path.join(artifactDir, 'hosts-smoke-report.json'),
      JSON.stringify(report, null, 2)
    )
    finished = true
    app.exit(0)
  } catch (error) {
    report.ok = false
    report.error = error.stack
    console.error(error)
    if (window) {
      report.page = await Promise.race([
        evaluate('document.body.innerText'),
        delay(2000).then(() => '')
      ]).catch(() => '')
      const image = await Promise.race([
        window.webContents.capturePage().then((page) => page.toPNG()),
        delay(3000).then(() => null)
      ]).catch(() => null)
      if (image)
        await fs.promises
          .writeFile(path.join(artifactDir, 'hosts-failure.png'), image)
          .catch(() => {})
    }
    fs.writeFileSync(
      path.join(artifactDir, 'hosts-smoke-report.json'),
      JSON.stringify(report, null, 2)
    )
    finished = true
    app.exit(1)
    setTimeout(() => process.exit(1), 2000).unref()
  }
})

setTimeout(() => {
  if (finished) return
  console.error('Hosts smoke test exceeded 90 seconds')
  app.exit(1)
  setTimeout(() => process.exit(1), 1000).unref()
}, 90000).unref()
