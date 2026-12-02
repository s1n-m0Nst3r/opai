/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const { app, BrowserWindow } = require('electron')
const { spawn } = require('node:child_process')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const artifactDir = path.resolve('artifacts')
fs.mkdirSync(artifactDir, { recursive: true })
app.setPath('userData', path.join(app.getPath('temp'), 'opai-port-smoke'))
BrowserWindow.prototype.show = function () {
  /* Keep test windows in the background until capture. */
}
const report = { electron: process.versions.electron, os: require('node:os').release(), checks: [] }
let fixture
let window
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const evaluate = (code) => window.webContents.executeJavaScript(code, true)
const table = 'document.querySelector(".port-tool .table-container")'
const rowCount = 'document.querySelectorAll(".port-tool tbody tr").length'
async function waitFor(code, timeout = 20000) {
  const started = Date.now()
  while (!(await evaluate(code))) {
    if (Date.now() - started > timeout) throw new Error(`Timed out: ${code}`)
    await delay(100)
  }
}
async function click(selector) {
  await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`)
  await delay(100)
}
async function search(value) {
  await evaluate(
    `(() => { const input = document.querySelector('input[type=search]'); input.value = ${JSON.stringify(value)}; input.dispatchEvent(new Event('input', { bubbles: true })); })()`
  )
  await delay(100)
}
async function select(label, value) {
  await evaluate(
    `(() => { const select = document.querySelector('select[aria-label="${label}"]'); select.value = ${JSON.stringify(value)}; select.dispatchEvent(new Event('change', { bubbles: true })); })()`
  )
  await delay(100)
}
function passed(name) {
  report.checks.push(name)
  console.log(`PASS ${name}`)
}

require('../out/main/index.js')

app.whenReady().then(async () => {
  try {
    fixture = spawn(
      process.execPath,
      [
        '-e',
        `
      const net = require('net'); const dgram = require('dgram');
      const listeners = Array.from({ length: 120 }, () => net.createServer());
      const udp = dgram.createSocket('udp4');
      Promise.all(listeners.map(listener => new Promise(resolve => listener.listen(0, '127.0.0.1', resolve))))
        .then(() => udp.bind(0, '127.0.0.1', () => {
          console.log(JSON.stringify({ pid: process.pid, tcp: listeners[0].address().port, udp: udp.address().port }));
        }));
    `
      ],
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true }
    )
    const fixtureInfo = await new Promise((resolve, reject) => {
      let output = ''
      fixture.stdout.on('data', (chunk) => {
        output += chunk
        if (output.includes('\n')) {
          try {
            resolve(JSON.parse(output.trim()))
          } catch (error) {
            reject(error)
          }
        }
      })
      fixture.on('error', reject)
      fixture.on('exit', (code) => {
        if (!output) reject(new Error(`Fixture exited ${code}`))
      })
    })
    report.fixture = fixtureInfo
    const readyBy = Date.now() + 20000
    while (!(window = BrowserWindow.getAllWindows()[0]) && Date.now() < readyBy) await delay(50)
    assert(window, 'opai window did not open')
    window.webContents.setBackgroundThrottling(false)
    window.setContentSize(1280, 800)
    if (window.webContents.isLoading())
      await new Promise((resolve) => window.webContents.once('did-finish-load', resolve))
    await waitFor(
      `Boolean(document.querySelector('.update-time')) && !document.querySelector('.primary').disabled`
    )
    const snapshot = await evaluate('window.api.scan()')
    assert.equal(snapshot.ok, true, JSON.stringify(snapshot))
    assert.equal(snapshot.data.warning, null)
    assert(
      snapshot.data.connections.some(
        (row) =>
          row.pid === fixtureInfo.pid && row.port === fixtureInfo.tcp && row.state === 'LISTENING'
      )
    )
    assert(
      snapshot.data.connections.some(
        (row) =>
          row.pid === fixtureInfo.pid && row.port === fixtureInfo.udp && row.protocol === 'UDP'
      )
    )
    assert(snapshot.data.connections.every((row) => row.pid > 4 || !row.canTerminate))
    report.connectionCount = snapshot.data.connections.length
    passed('real TCP/UDP scan, process names, system protection')

    assert.equal(await evaluate(rowCount), 50)
    assert.equal(await evaluate('document.querySelector(".port-tool .page-controls")'), null)
    const firstBatch = await evaluate(
      'Array.from(document.querySelectorAll(".port-tool tbody tr")).map(row => row.textContent)'
    )
    await evaluate(`${table}.scrollTop = ${table}.scrollHeight - ${table}.clientHeight - 80`)
    await waitFor(`${rowCount} === 100`)
    assert.deepEqual(
      await evaluate(
        'Array.from(document.querySelectorAll(".port-tool tbody tr")).slice(0, 50).map(row => row.textContent)'
      ),
      firstBatch
    )
    await evaluate(`${table}.scrollTop = ${table}.scrollHeight`)
    await waitFor(`${rowCount} > 100`)
    assert(
      await evaluate('document.querySelector(".port-list-summary").textContent.includes("条连接")')
    )
    passed('scrolling appends multiple batches and preserves the previous rows')

    await click('.page-actions .primary')
    await waitFor('!document.querySelector(".page-actions .primary").disabled')
    assert(await evaluate(`${rowCount} > 100 && ${table}.scrollTop > 0`))
    await click('th:nth-child(2) button')
    assert.equal(
      await evaluate('document.querySelector("th:nth-child(2)").getAttribute("aria-sort")'),
      'descending'
    )
    assert(await evaluate(`${rowCount} === 50 && ${table}.scrollTop === 0`))
    assert(
      await evaluate(`(() => {
        const ports = Array.from(document.querySelectorAll('.port-cell'), cell => Number(cell.textContent))
        return ports.every((port, index) => index === 0 || port <= ports[index - 1])
      })()`)
    )
    await click('th:nth-child(2) button')
    await evaluate(`${table}.scrollTop = ${table}.scrollHeight`)
    await waitFor(`${rowCount} === 100`)
    passed('refresh keeps the loaded range and sorting returns to the top')

    await search(String(fixtureInfo.pid))
    assert(
      await evaluate(
        `Array.from(document.querySelectorAll('tbody tr')).some(row => row.querySelector('.pid-cell').textContent.trim() === '${fixtureInfo.pid}')`
      )
    )
    assert(await evaluate(`${rowCount} === 50 && ${table}.scrollTop === 0`))
    await click('.segmented button:nth-child(3)')
    assert(
      await evaluate(
        "Array.from(document.querySelectorAll('.protocol-badge')).every(item => item.textContent.startsWith('UDP'))"
      )
    )
    assert(await evaluate('document.querySelectorAll("tbody tr").length > 0'))
    await click('.segmented button:nth-child(1)')
    await select('连接状态', 'LISTENING')
    assert(
      await evaluate(
        "Array.from(document.querySelectorAll('.state-badge')).every(item => item.title === 'LISTENING')"
      )
    )
    await search('opai-no-such-connection-xyz')
    assert.equal(await evaluate('document.querySelectorAll("tbody tr").length'), 0)
    assert(
      await evaluate('document.querySelector(".empty-state").textContent.includes("没有匹配")')
    )
    await click('.empty-state .text-button')
    assert(await evaluate('document.querySelectorAll("tbody tr").length > 0'))
    passed('search, TCP/UDP and state filters, empty state, clear filters')

    window.showInactive()
    await delay(300)
    await fs.promises.writeFile(
      path.join(artifactDir, 'ports-desktop.png'),
      (await window.webContents.capturePage()).toPNG()
    )

    window.setContentSize(860, 560)
    await delay(150)
    assert(
      await evaluate(
        'document.querySelector(".port-list-summary").getBoundingClientRect().bottom <= innerHeight'
      )
    )
    assert(await evaluate('document.documentElement.scrollWidth <= innerWidth'))
    assert(await evaluate(`${table}.scrollWidth > ${table}.clientWidth`))
    await evaluate(`${table}.scrollTop = ${table}.scrollHeight`)
    await waitFor(`${rowCount} === 100`)
    await fs.promises.writeFile(
      path.join(artifactDir, 'ports-compact.png'),
      (await window.webContents.capturePage()).toPNG()
    )
    window.setContentSize(1280, 800)
    passed('compact window: visible connection count, horizontal and infinite vertical scrolling')

    const invalid = await evaluate('window.api.terminate("invalid-connection")')
    assert.equal(invalid.ok, false)
    const protectedRow = snapshot.data.connections.find((row) => row.pid <= 4)
    if (protectedRow)
      assert.equal(
        (await evaluate(`window.api.terminate(${JSON.stringify(protectedRow.id)})`)).ok,
        false
      )
    await search(String(fixtureInfo.pid))
    await evaluate(
      `Array.from(document.querySelectorAll('tbody tr')).find(row => row.querySelector('.pid-cell').textContent.trim() === '${fixtureInfo.pid}').querySelector('.terminate-button').click()`
    )
    await waitFor('document.querySelector("dialog").open')
    assert(
      await evaluate(`document.querySelector('dialog').textContent.includes('${fixtureInfo.pid}')`)
    )
    await fs.promises.writeFile(
      path.join(artifactDir, 'ports-confirm.png'),
      (await window.webContents.capturePage()).toPNG()
    )
    await click('.dialog-actions .secondary')
    assert.equal(await evaluate('document.querySelector("dialog").open'), false)
    assert.equal(fixture.exitCode, null)
    passed('protected and invalid targets rejected; confirmation can cancel')

    await evaluate(
      `Array.from(document.querySelectorAll('tbody tr')).find(row => row.querySelector('.pid-cell').textContent.trim() === '${fixtureInfo.pid}').querySelector('.terminate-button').click()`
    )
    await waitFor('document.querySelector("dialog").open')
    await click('.dialog-actions .danger')
    await waitFor(
      '!document.querySelector("dialog").open && !document.querySelector(".primary").disabled'
    )
    await delay(200)
    assert.notEqual(fixture.exitCode, null)
    const after = await evaluate('window.api.scan()')
    assert(!after.data.connections.some((row) => row.pid === fixtureInfo.pid))
    passed('confirmed termination releases only the disposable test process ports')
    report.ok = true
    fs.writeFileSync(path.join(artifactDir, 'smoke-report.json'), JSON.stringify(report, null, 2))
    app.exit(0)
  } catch (error) {
    report.ok = false
    report.error = error.stack
    console.error(error)
    if (window) {
      report.page = await evaluate('document.body.innerText').catch(() => '')
      await fs.promises
        .writeFile(
          path.join(artifactDir, 'ports-failure.png'),
          (await window.webContents.capturePage()).toPNG()
        )
        .catch(() => {})
    }
    fs.writeFileSync(path.join(artifactDir, 'smoke-report.json'), JSON.stringify(report, null, 2))
    fixture?.kill()
    app.exit(1)
  }
})

setTimeout(() => {
  console.error('Smoke test exceeded 90 seconds')
  fixture?.kill()
  app.exit(1)
}, 90000).unref()
