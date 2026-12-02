/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const assert = require('node:assert/strict')
const artifacts = path.resolve('artifacts')
const root = path.join(artifacts, 'dependency-ui-fixture')
fs.mkdirSync(root, { recursive: true })
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'opai-dependency-ui-')))
BrowserWindow.prototype.show = function () {
  /* Show only when taking screenshots. */
}
let window
const checks = []
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const evaluate = (code) => window.webContents.executeJavaScript(code, true)
async function waitFor(expression, timeout = 30000) {
  const start = Date.now()
  while (!(await evaluate(expression))) {
    if (Date.now() - start > timeout)
      throw new Error(`Timed out: ${expression}\n${await evaluate('document.body.innerText')}`)
    await delay(100)
  }
}
async function click(selector) {
  await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`)
  await delay(80)
}
async function fill(selector, value) {
  await evaluate(
    `(() => { const input = document.querySelector(${JSON.stringify(selector)}); input.value = ${JSON.stringify(value)}; input.dispatchEvent(new Event('input', {bubbles: true})); })()`
  )
  await delay(50)
}
function passed(name) {
  checks.push(name)
  console.log(`PASS ${name}`)
}
require('../out/main/index.js')
app.whenReady().then(async () => {
  try {
    const project = path.join(root, 'frontend')
    const destination = path.join(root, 'frontend-offline')
    fs.mkdirSync(path.join(project, 'node_modules/tiny-dep'), { recursive: true })
    fs.writeFileSync(path.join(project, 'node_modules/tiny-dep/index.js'), 'module.exports = 42')
    fs.writeFileSync(
      path.join(project, 'package.json'),
      JSON.stringify({
        name: 'offline-ui-test',
        version: '1.0.0',
        scripts: { build: 'node verify.cjs' }
      })
    )
    fs.writeFileSync(
      path.join(project, 'verify.cjs'),
      "require('node:assert/strict').equal(require('tiny-dep'), 42); console.log('UI_OFFLINE_BUILD_OK')"
    )
    window = BrowserWindow.getAllWindows()[0]
    window.webContents.setBackgroundThrottling(false)
    window.setContentSize(1280, 900)
    if (window.webContents.isLoading())
      await new Promise((resolve) => window.webContents.once('did-finish-load', resolve))
    await click('.tool-navigation-button:nth-child(2)')
    await waitFor('Boolean(document.querySelector("#copy-compiler")?.value)')
    await fill('#copy-name', '前端离线开发')
    await fill('#copy-project', project)
    await fill('#copy-target', destination)
    await click('.page-actions .secondary')
    await waitFor(
      'document.querySelector(".configuration-item")?.textContent.includes("前端离线开发")'
    )
    await window.webContents.reload()
    await waitFor('Boolean(document.querySelector(".tool-navigation-button:nth-child(2)"))')
    await click('.tool-navigation-button:nth-child(2)')
    await waitFor(`document.querySelector('#copy-project')?.value === ${JSON.stringify(project)}`)
    passed('navigation, folder inputs, persistent project configuration after reload')
    await click('.copy-form-actions button')
    await waitFor('Boolean(document.querySelector(".copy-preview"))')
    assert(!(await evaluate('Boolean(document.querySelector(".copy-notice"))')))
    window.showInactive()
    await delay(250)
    fs.writeFileSync(
      path.join(artifacts, 'dependencies-preview.png'),
      (await window.webContents.capturePage()).toPNG()
    )
    await click('.copy-preview-actions button')
    await waitFor('Boolean(document.querySelector(".copy-complete"))')
    assert(fs.existsSync(path.join(destination, 'node_modules/tiny-dep/index.js')))
    assert(fs.existsSync(path.join(destination, 'node_modules/.opai/verification.json')))
    assert(
      (await evaluate('document.querySelector(".build-output").textContent')).includes(
        'UI_OFFLINE_BUILD_OK'
      )
    )
    fs.writeFileSync(
      path.join(artifacts, 'dependencies-completed.png'),
      (await window.webContents.capturePage()).toPNG()
    )
    passed('real Electron IPC copy, offline npm compilation and completion feedback')
    window.setContentSize(860, 620)
    await delay(200)
    assert(await evaluate('document.documentElement.scrollWidth <= innerWidth'))
    await evaluate('document.querySelector(".dependency-content").scrollTop = 100000')
    fs.writeFileSync(
      path.join(artifacts, 'dependencies-compact.png'),
      (await window.webContents.capturePage()).toPNG()
    )
    passed('compact layout keeps controls within the window')
    window.setContentSize(1280, 900)
    await click('[aria-label="新建配置"]')
    await click('.copy-form-heading .segmented button:nth-child(2)')
    const mavenRoot = path.join(artifacts, 'dependency-fixtures')
    await fill('#copy-name', 'Java 离线开发')
    await fill('#copy-project', path.join(mavenRoot, 'backend'))
    await fill('#copy-target', path.join(root, 'maven-offline'))
    await fill('#copy-repository', path.join(mavenRoot, 'maven-cache'))
    await fill('#copy-settings', path.join(mavenRoot, 'settings.xml'))
    await click('.copy-form-actions button')
    await waitFor('Boolean(document.querySelector(".copy-preview"))')
    await evaluate('document.querySelector(".dependency-content").scrollTop = 100000')
    fs.writeFileSync(
      path.join(artifacts, 'dependencies-maven-preview.png'),
      (await window.webContents.capturePage()).toPNG()
    )
    await click('.copy-preview-actions button')
    await waitFor('Boolean(document.querySelector(".copy-complete"))', 60000)
    assert(
      (await evaluate('document.querySelector(".build-output").textContent')).includes(
        'BUILD SUCCESS'
      )
    )
    assert(
      fs.existsSync(
        path.join(
          root,
          'maven-offline/repository/opai/fixture/offline-backend/1.0.0/offline-backend-1.0.0.jar'
        )
      )
    )
    passed('real Electron IPC Maven repository copy and offline Java install')
    const report = { ok: true, electron: process.versions.electron, checks }
    fs.writeFileSync(
      path.join(artifacts, 'dependencies-smoke-report.json'),
      JSON.stringify(report, null, 2)
    )
    app.exit(0)
  } catch (error) {
    console.error(error)
    fs.writeFileSync(
      path.join(artifacts, 'dependencies-smoke-report.json'),
      JSON.stringify({ ok: false, checks, error: error.stack }, null, 2)
    )
    if (window) {
      window.showInactive()
      fs.writeFileSync(
        path.join(artifacts, 'dependencies-failure.png'),
        (await window.webContents.capturePage()).toPNG()
      )
    }
    app.exit(1)
  }
})
setTimeout(() => {
  console.error('Dependency UI smoke test exceeded 120 seconds')
  app.exit(1)
}, 120000).unref()
