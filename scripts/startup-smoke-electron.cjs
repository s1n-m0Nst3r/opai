/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const artifactDir = path.resolve('artifacts')
const reportPath = path.join(artifactDir, 'startup-smoke-report.json')
fs.mkdirSync(artifactDir, { recursive: true })
const workDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'opai-startup-smoke-'))
app.setPath('userData', workDirectory)

// Keep actual startup entries off-screen until the unique synthetic entry is filtered.
BrowserWindow.prototype.show = function () {
  /* The screenshot explicitly shows the filtered window. */
}

const fixtureName = `opai Startup Smoke ${randomUUID()}`
const folderName = `${fixtureName} Folder.lnk`
const taskName = `${fixtureName} Task`
const mixedTaskName = `${fixtureName} Mixed Task`
const fixtureCommand = '%ComSpec% /d /c exit 0'
const report = {
  electron: process.versions.electron,
  os: os.release(),
  checks: [],
  skipped: [],
  ok: false
}
let window
let fixtureOwned = false
let folderOwned = false
let folderHash = ''
let taskExecutable = ''
const ownedTasks = new Set()
let finished = false
let watchdog
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// The test-only script only touches one uniquely named HKCU Run value and Startup shortcut.
// No real startup commands are executed; the command is inert even if the user logs on mid-test.
const fixtureScript = String.raw`
$ErrorActionPreference = 'Stop'
$name = $env:OPAI_STARTUP_SMOKE_NAME
$action = $env:OPAI_STARTUP_SMOKE_ACTION
$command = '%ComSpec% /d /c exit 0'
if ($name -cnotmatch '^opai Startup Smoke [0-9a-f-]{36}$') { throw 'Invalid fixture name' }
if ($action -notin @('probe', 'prepare', 'cleanup', 'folder-probe', 'folder-prepare', 'folder-cleanup')) { throw 'Invalid fixture action' }
$runPath = 'Software\Microsoft\Windows\CurrentVersion\Run'
$approvalPath = 'Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'
$hkcu = [Microsoft.Win32.Registry]::CurrentUser
function Read-FixtureValue($key, $valueName) {
  if ($null -eq $key -or $key.GetValueNames() -notcontains $valueName) { return $null }
  $kind = [string]$key.GetValueKind($valueName)
  $raw = $key.GetValue($valueName, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  if ($kind -eq 'Binary') { $raw = [Convert]::ToBase64String([byte[]]$raw) }
  return @{ kind = $kind; value = $raw }
}
function Read-FileHash($filePath) {
  if (-not [IO.File]::Exists($filePath)) { return $null }
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return [Convert]::ToBase64String($sha.ComputeHash([IO.File]::ReadAllBytes($filePath))) }
  finally { $sha.Dispose() }
}
if ($action -like 'folder-*') {
  $startup = [Environment]::GetFolderPath([Environment+SpecialFolder]::Startup)
  if ($startup -notmatch '^[A-Za-z]:\\' -or -not [IO.Directory]::Exists($startup)) {
    if ($action -ne 'folder-probe') { throw 'Current user Startup directory is unavailable or non-local' }
    @{ available = $false; hash = $null; approval = $null } | ConvertTo-Json -Compress
    return
  }
  $folderName = $name + ' Folder.lnk'
  $filePath = [IO.Path]::Combine($startup, $folderName)
  $folderApprovalPath = 'Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder'
  $folderApproval = $hkcu.OpenSubKey($folderApprovalPath, $action -eq 'folder-cleanup')
  try {
    if ($action -eq 'folder-prepare') {
      if ([IO.File]::Exists($filePath) -or $null -ne (Read-FixtureValue $folderApproval $folderName)) {
        throw 'Disposable shortcut name collision; no shortcut was written'
      }
      $stage = [IO.Path]::Combine($env:OPAI_STARTUP_SMOKE_WORK_DIR, $folderName)
      if ([IO.File]::Exists($stage)) { throw 'Disposable stage path already exists' }
      try {
        $shell = New-Object -ComObject WScript.Shell
        $shortcut = $shell.CreateShortcut($stage)
        $shortcut.Description = $name
        $shortcut.TargetPath = $env:ComSpec
        $shortcut.Arguments = '/d /c exit 0'
        $shortcut.Save()
        [IO.File]::Move($stage, $filePath)
      } finally {
        if ([IO.File]::Exists($stage)) { [IO.File]::Delete($stage) }
      }
    }
    if ($action -eq 'folder-cleanup') {
      $currentHash = Read-FileHash $filePath
      if ($null -ne $currentHash) {
        $expectedHash = $env:OPAI_STARTUP_SMOKE_FOLDER_HASH
        if (-not $expectedHash) {
          $shell = New-Object -ComObject WScript.Shell
          $shortcut = $shell.CreateShortcut($filePath)
          if ($shortcut.Description -cne $name -or $shortcut.TargetPath -ne $env:ComSpec -or $shortcut.Arguments -cne '/d /c exit 0') {
            throw 'Disposable shortcut ownership could not be confirmed'
          }
        } elseif ($currentHash -cne $expectedHash) {
          throw 'Disposable shortcut changed unexpectedly; refusing to delete it'
        }
        [IO.File]::Delete($filePath)
      }
      if ($null -ne $folderApproval) { $folderApproval.DeleteValue($folderName, $false) }
    }
    @{ available = $true; hash = (Read-FileHash $filePath); approval = (Read-FixtureValue $folderApproval $folderName) } | ConvertTo-Json -Compress
  } finally {
    if ($null -ne $folderApproval) { $folderApproval.Dispose() }
  }
  return
}
$run = $hkcu.OpenSubKey($runPath, $action -ne 'probe')
$approval = $hkcu.OpenSubKey($approvalPath, $action -eq 'cleanup')
try {
  if ($action -eq 'prepare') {
    if ($null -eq $run) { throw 'HKCU Run is unavailable for the disposable fixture' }
    if ($null -ne (Read-FixtureValue $run $name) -or $null -ne (Read-FixtureValue $approval $name)) {
      throw 'Disposable fixture name collision; no value was written'
    }
    $run.SetValue($name, $command, [Microsoft.Win32.RegistryValueKind]::ExpandString)
  }
  if ($action -eq 'cleanup') {
    $current = Read-FixtureValue $run $name
    if ($null -ne $current -and ($current.kind -ne 'ExpandString' -or $current.value -cne $command)) {
      throw 'Disposable Run value changed unexpectedly; refusing to delete it'
    }
    if ($null -ne $current) { $run.DeleteValue($name, $false) }
    if ($null -ne $approval) { $approval.DeleteValue($name, $false) }
  }
  @{ run = (Read-FixtureValue $run $name); approval = (Read-FixtureValue $approval $name) } | ConvertTo-Json -Compress
} finally {
  if ($null -ne $run) { $run.Dispose() }
  if ($null -ne $approval) { $approval.Dispose() }
}
`

// Task registration is CREATE-only under the root folder; both triggers start in the future.
// The helper never invokes Run, Stop, or a mutation on a non-fixture task.
const taskFixtureScript = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$name = $env:OPAI_STARTUP_SMOKE_NAME
$action = $env:OPAI_STARTUP_SMOKE_ACTION
$kind = $env:OPAI_STARTUP_SMOKE_TASK_KIND
if ($name -cnotmatch '^opai Startup Smoke [0-9a-f-]{36}$') { throw 'Invalid fixture name' }
if ($action -notin @('candidate', 'probe', 'prepare', 'cleanup')) { throw 'Invalid fixture action' }
if ($kind -notin @('single', 'mixed')) { throw 'Invalid fixture task kind' }
$taskName = $name + $(if ($kind -eq 'mixed') { ' Mixed Task' } else { ' Task' })

# The launcher can inherit PowerShell 7's module paths. Windows PowerShell must load its own
# security module to avoid duplicate type definitions during signature verification.
if ($action -eq 'candidate' -or $action -eq 'prepare') {
  $env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
  $securityManifest = [IO.Path]::Combine($env:PSModulePath, 'Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1')
  if ([IO.File]::Exists($securityManifest)) { Import-Module -Name $securityManifest -ErrorAction Stop }
}

function Get-ApprovedGit([string]$candidate) {
  if ($candidate -notmatch '^[A-Za-z]:\\' -or [IO.Path]::GetFileName($candidate) -ine 'git.exe') { return $null }
  $item = Get-Item -LiteralPath $candidate -ErrorAction SilentlyContinue
  if ($null -eq $item -or $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $null }
  $drive = New-Object IO.DriveInfo -ArgumentList ([IO.Path]::GetPathRoot($item.FullName))
  if ($drive.DriveType -ne [IO.DriveType]::Fixed) { return $null }
  $signature = Get-AuthenticodeSignature -LiteralPath $item.FullName
  if ($signature.Status -ne 'Valid' -or $null -eq $signature.SignerCertificate -or
      $signature.SignerCertificate.Subject -match '\bMicrosoft\b' -or $item.VersionInfo.CompanyName -match '\bMicrosoft\b') { return $null }
  return $item.FullName
}
if ($action -eq 'candidate') {
  $choices = @(Get-Command git.exe -CommandType Application -All -ErrorAction SilentlyContinue | ForEach-Object { $_.Source })
  if ($env:ProgramFiles) { $choices += [IO.Path]::Combine($env:ProgramFiles, 'Git\cmd\git.exe') }
  if ($env:ProgramW6432) { $choices += [IO.Path]::Combine($env:ProgramW6432, 'Git\cmd\git.exe') }
  $selected = $null
  foreach ($choice in ($choices | Select-Object -Unique)) {
    try { $selected = Get-ApprovedGit $choice } catch { }
    if ($selected) { break }
  }
  @{ executable = $selected } | ConvertTo-Json -Compress
  return
}

$scheduler = New-Object -ComObject Schedule.Service
$scheduler.Connect()
$folder = $scheduler.GetFolder('\')
function Find-FixtureTask {
  $registered = $folder.GetTasks(1)
  for ($i = 1; $i -le $registered.Count; $i++) {
    $item = $registered.Item($i)
    if ($item.Name -ieq $taskName) { return $item }
  }
  return $null
}
function Read-FixtureTask {
  $registered = Find-FixtureTask
  if ($null -eq $registered) { return $null }
  $definition = $registered.Definition
  $exec = $definition.Actions.Item(1)
  $types = @(for ($i = 1; $i -le $definition.Triggers.Count; $i++) { [int]$definition.Triggers.Item($i).Type })
  return @{
    enabled = [bool]$registered.Enabled
    lastRun = [string]$registered.LastRunTime
    target = [string]$exec.Path
    args = [string]$exec.Arguments
    triggers = $types
    runLevel = [int]$definition.Principal.RunLevel
    logonType = [int]$definition.Principal.LogonType
  }
}
if ($action -eq 'prepare') {
  if ($null -ne (Find-FixtureTask)) { throw 'Disposable task name collision; no task was written' }
  $executable = Get-ApprovedGit $env:OPAI_STARTUP_SMOKE_TASK_EXECUTABLE
  if (-not $executable) { throw 'Signed local Git executable is no longer eligible for the fixture' }
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  try { $sid = $identity.User.Value }
  finally { $identity.Dispose() }
  $definition = $scheduler.NewTask(0)
  $definition.RegistrationInfo.Description = $taskName
  $definition.Principal.UserId = $sid
  $definition.Principal.LogonType = 3 # TASK_LOGON_INTERACTIVE_TOKEN
  $definition.Principal.RunLevel = 0 # TASK_RUNLEVEL_LUA
  $definition.Settings.Enabled = $true
  $definition.Settings.StartWhenAvailable = $false
  $definition.Settings.AllowDemandStart = $false
  $start = [DateTime]::Now.AddDays(7).ToString("yyyy-MM-dd'T'HH:mm:ss", [Globalization.CultureInfo]::InvariantCulture)
  $logon = $definition.Triggers.Create(9) # TASK_TRIGGER_LOGON
  $logon.UserId = $sid
  $logon.Enabled = $true
  $logon.StartBoundary = $start
  if ($kind -eq 'mixed') {
    $time = $definition.Triggers.Create(1) # TASK_TRIGGER_TIME
    $time.Enabled = $true
    $time.StartBoundary = $start
  }
  $exec = $definition.Actions.Create(0) # TASK_ACTION_EXEC
  $exec.Path = $executable
  $exec.Arguments = '--version'
  # TASK_CREATE | TASK_IGNORE_REGISTRATION_TRIGGERS. No password or elevation.
  [void]$folder.RegisterTaskDefinition($taskName, $definition, 34, $sid, $null, 3, $null)
}
if ($action -eq 'cleanup') {
  $registered = Find-FixtureTask
  if ($null -ne $registered) {
    if ($registered.Definition.RegistrationInfo.Description -cne $taskName) {
      throw 'Disposable task ownership could not be confirmed; refusing to delete it'
    }
    $folder.DeleteTask($taskName, 0)
  }
}
@{ task = (Read-FixtureTask) } | ConvertTo-Json -Compress
`

function invokeFixture(script, description, extraEnv) {
  const powershell = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
  const result = spawnSync(
    powershell,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64')
    ],
    {
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
      env: {
        ...process.env,
        OPAI_STARTUP_SMOKE_NAME: fixtureName,
        ...extraEnv
      }
    }
  )
  if (result.error) throw result.error
  assert.equal(result.status, 0, `${description} failed: ${result.stderr.trim()}`)
  return JSON.parse(result.stdout.trim())
}

function registry(action) {
  return invokeFixture(fixtureScript, `Startup fixture ${action}`, {
    OPAI_STARTUP_SMOKE_ACTION: action,
    OPAI_STARTUP_SMOKE_WORK_DIR: workDirectory,
    OPAI_STARTUP_SMOKE_FOLDER_HASH: folderHash
  })
}

function scheduledTask(action, kind = 'single') {
  return invokeFixture(taskFixtureScript, `Scheduled task fixture ${action} (${kind})`, {
    OPAI_STARTUP_SMOKE_ACTION: action,
    OPAI_STARTUP_SMOKE_TASK_KIND: kind,
    OPAI_STARTUP_SMOKE_TASK_EXECUTABLE: taskExecutable
  })
}

function passed(check) {
  report.checks.push(check)
  console.log(`PASS ${check}`)
}

function skip(check) {
  report.skipped.push(check)
  console.log(`SKIP ${check}`)
}

function evaluate(expression) {
  return window.webContents.executeJavaScript(expression, true)
}

async function waitFor(expression, description, timeout = 30000) {
  const deadline = Date.now() + timeout
  let lastError
  while (Date.now() < deadline) {
    try {
      if (await evaluate(expression)) return
    } catch (error) {
      lastError = error
    }
    await delay(100)
  }
  throw new Error(`Timed out: ${description}`, lastError && { cause: lastError })
}

async function click(expression, description) {
  assert(
    await evaluate(`(() => {
      const button = ${expression};
      if (!button || button.disabled) return false;
      button.click();
      return true;
    })()`),
    `Could not click ${description}`
  )
}

const startupNav = `Array.from(document.querySelectorAll('.tool-navigation-button')).find(button => button.textContent.trim() === '启动项管理')`
const row = (name) =>
  `Array.from(document.querySelectorAll('table[aria-label="启动项列表"] tbody tr')).find(row => row.querySelector('.entry-name')?.textContent.trim() === ${JSON.stringify(name)})`
const fixtureRow = row(fixtureName)
const fixtureRowButton = (label, name = fixtureName) =>
  `Array.from((${row(name)})?.querySelectorAll('button.startup-action:not(:disabled)') ?? []).find(button => button.textContent.trim() === ${JSON.stringify(label)})`
const visibleRows = `document.querySelectorAll('table[aria-label="启动项列表"] tbody tr').length`

async function confirmAction(label) {
  const confirm = `Array.from(document.querySelectorAll('dialog.startup-dialog[open] button:not(:disabled)')).find(button => button.textContent.trim() === ${JSON.stringify(label)})`
  await waitFor(`Boolean(${confirm})`, `confirmation button ${label}`)
  await click(confirm, label)
}

async function filter(label, value) {
  await evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(`select[aria-label="${label}"]`)});
    input.value = ${JSON.stringify(value)};
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`)
}

async function selectSourceTab(source) {
  await click(`[role="tab"][data-source="${source}"]`, `source tab ${source}`)
}

async function searchFor(name) {
  const search = 'input[aria-label="搜索启动项"]'
  await waitFor(
    `Boolean(document.querySelector(${JSON.stringify(search)}))`,
    'startup search field'
  )
  await evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(search)});
    input.value = ${JSON.stringify(name)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
}

function expectDisabledApproval(approval) {
  assert.equal(approval?.kind, 'Binary')
  const bytes = Buffer.from(approval.value, 'base64')
  assert.equal(bytes.length, 12)
  assert([3, 7].includes(bytes[0]), `unexpected disabled StartupApproved flag ${bytes[0]}`)
}

function fixtureSupported() {
  const [major, minor] = os.release().split('.').map(Number)
  return process.platform === 'win32' && (major > 6 || (major === 6 && minor >= 2))
}

function cleanFixture() {
  if (!fixtureOwned) return
  const after = registry('cleanup')
  assert.equal(after.run, null, 'disposable Run value should be absent after cleanup')
  assert.equal(
    after.approval,
    null,
    'disposable StartupApproved value should be absent after cleanup'
  )
  fixtureOwned = false
  report.fixture.cleaned = true
  passed('disposable HKCU Run and StartupApproved values removed and verified absent')
}

function cleanFolderFixture() {
  if (!folderOwned) return
  const after = registry('folder-cleanup')
  assert.equal(after.hash, null, 'disposable startup shortcut should be absent after cleanup')
  assert.equal(
    after.approval,
    null,
    'disposable StartupFolder approval should be absent after cleanup'
  )
  folderOwned = false
  report.folderFixture.cleaned = true
  passed('disposable Startup shortcut and StartupFolder approval removed and verified absent')
}

function cleanTaskFixture(kind) {
  if (!ownedTasks.has(kind)) return
  const after = scheduledTask('cleanup', kind)
  assert.equal(after.task, null, 'disposable scheduled task should be absent after cleanup')
  ownedTasks.delete(kind)
  report.taskFixtures[kind].cleaned = true
  passed(`disposable ${kind} scheduled task removed and verified absent`)
}

function finish(error) {
  if (finished) return
  finished = true
  clearTimeout(watchdog)
  for (const cleanup of [
    () => cleanTaskFixture('mixed'),
    () => cleanTaskFixture('single'),
    cleanFolderFixture,
    cleanFixture
  ]) {
    try {
      cleanup()
    } catch (cleanupError) {
      console.error(cleanupError)
      const failures = (report.cleanupErrors ||= [])
      failures.push(cleanupError.message)
      error ||= cleanupError
    }
  }
  if (error) {
    console.error(error)
    report.error = error.stack ?? String(error)
  }
  report.ok = !error
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2))
  app.exit(error ? 1 : 0)
}

async function run() {
  if (process.platform !== 'win32') {
    skip('Windows startup scan and registry fixture require a Windows host')
    return
  }

  // The app may wait for the single-instance lock before creating its window.
  const readyBy = Date.now() + 20000
  while (!(window = BrowserWindow.getAllWindows()[0]) && Date.now() < readyBy) await delay(50)
  assert(window, 'opai main window did not start')
  window.webContents.setBackgroundThrottling(false)
  window.setContentSize(1280, 820)
  if (window.webContents.isLoading())
    await new Promise((resolve) => window.webContents.once('did-finish-load', resolve))
  await waitFor(`Boolean(window.api?.startup?.scan && (${startupNav}))`, 'startup IPC and tab')

  const result = await evaluate('window.api.startup.scan()')
  assert.equal(result.ok, true, result.error)
  assert(Array.isArray(result.data.entries) && Array.isArray(result.data.warnings))
  assert.equal(
    new Set(result.data.entries.map((entry) => entry.id)).size,
    result.data.entries.length
  )
  assert(
    result.data.entries.every((entry) => entry.source !== 'runOnce' || !entry.canToggle),
    'RunOnce must be read-only'
  )
  const microsoftTasks = result.data.entries.filter(
    (entry) => entry.source === 'task' && /^\\Microsoft(?:\\|$)/i.test(entry.location)
  )
  assert(
    microsoftTasks.every((entry) => !entry.canToggle),
    'Microsoft namespace tasks must be read-only'
  )
  report.scan = {
    entries: result.data.entries.length,
    warnings: result.data.warnings.length,
    microsoftTasks: microsoftTasks.length,
    sources: Object.fromEntries(
      ['run', 'folder', 'runOnce', 'task'].map((source) => [
        source,
        result.data.entries.filter((entry) => entry.source === source).length
      ])
    )
  }
  passed('real Windows scan, unique source identities and read-only RunOnce entries')
  if (microsoftTasks.length)
    passed(`all ${microsoftTasks.length} scanned Microsoft namespace tasks are read-only`)
  else skip('No Microsoft namespace startup task was visible for the read-only assertion')

  if (!fixtureSupported()) {
    await click(startupNav, 'startup tab')
    skip('StartupApproved fixture requires Windows 8 or later; no registry writes attempted')
    return
  }

  const original = registry('probe')
  assert.equal(original.run, null, 'unique fixture name already exists in HKCU Run')
  assert.equal(original.approval, null, 'unique fixture name already exists in StartupApproved')
  report.fixture = { name: fixtureName, kind: 'REG_EXPAND_SZ', cleaned: false }
  // Set ownership before creation so that even a failed response after SetValue is cleaned up.
  fixtureOwned = true
  const prepared = registry('prepare')
  assert.deepEqual(prepared.run, { kind: 'ExpandString', value: fixtureCommand })
  assert.equal(prepared.approval, null)

  await click(startupNav, 'startup tab')
  assert.equal(await evaluate(`document.querySelectorAll('[role="tab"]').length`), 5)
  assert.equal(
    await evaluate(
      `document.querySelector('[role="tab"][data-source="all"]').getAttribute('aria-selected')`
    ),
    'true'
  )
  await searchFor(fixtureName)
  await waitFor(`Boolean(${fixtureRowButton('禁用')})`, 'fresh fixture listed as enabled')
  assert.equal(await evaluate(visibleRows), 1, 'search should show only the synthetic entry')
  await selectSourceTab('task')
  await waitFor(`${visibleRows} === 0`, 'task tab hides the registry fixture')
  await selectSourceTab('run')
  await filter('筛选范围', 'user')
  await waitFor(`${visibleRows} === 1`, 'registry and current-user filters show the fixture')
  await click(`(${fixtureRow})?.querySelector('.entry-name')`, 'fixture details')
  await waitFor(
    `Boolean(document.querySelector('dialog.startup-dialog[open]'))`,
    'startup details dialog'
  )
  const details = await evaluate(`document.querySelector('dialog.startup-dialog[open]').innerText`)
  assert(details.includes(fixtureName) && details.includes('配置位置') && details.includes('命令'))
  await confirmAction('关闭')
  passed('UI search, source tabs and scope filters, and startup details')

  await click(fixtureRowButton('禁用'), 'fixture disable before cancellation')
  await confirmAction('取消')
  assert.deepEqual(registry('probe'), prepared, 'cancel must leave the registry untouched')
  passed('cancelled confirmation leaves the disposable startup entry untouched')

  await click(fixtureRowButton('禁用'), 'fixture disable')
  await confirmAction('确认禁用')
  await waitFor(
    `Boolean(${fixtureRowButton('恢复')}) && !document.querySelector('dialog.startup-dialog[open]')`,
    'fixture listed as disabled'
  )
  const disabled = registry('probe')
  assert.deepEqual(disabled.run, prepared.run, 'disabling must preserve the raw Run value and type')
  expectDisabledApproval(disabled.approval)
  passed('UI disable writes the Windows disabled flag without changing the original REG_EXPAND_SZ')

  await filter('筛选状态', 'disabled')
  await waitFor(`${visibleRows} === 1`, 'disabled filter shows the fixture')
  assert.equal(await evaluate(visibleRows), 1)
  window.showInactive()
  await delay(250)
  const screenshot = path.join(artifactDir, 'startup-preview.png')
  fs.writeFileSync(screenshot, (await window.webContents.capturePage()).toPNG())
  window.hide()
  report.screenshot = screenshot
  await filter('筛选状态', '')

  await click(fixtureRowButton('恢复'), 'fixture restore')
  await confirmAction('确认恢复')
  await waitFor(`Boolean(${fixtureRowButton('禁用')})`, 'restored fixture listed as enabled')
  const restored = registry('probe')
  assert.deepEqual(restored.run, prepared.run, 'restore must preserve exact raw Run value and type')
  assert.equal(
    restored.approval,
    original.approval,
    'restore must recover the original absent approval'
  )
  passed('UI restore recovers the original registry state exactly')

  await runFolderFixture()
  await runTaskFixtures()
}

async function runFolderFixture() {
  const originalFolder = registry('folder-probe')
  if (!originalFolder.available) {
    skip('Current user Startup folder is absent or non-local; no shortcut fixture created')
    return
  }
  assert.equal(originalFolder.hash, null, 'unique shortcut already exists')
  assert.equal(originalFolder.approval, null, 'unique shortcut approval already exists')
  report.folderFixture = { name: folderName, cleaned: false }
  folderOwned = true
  const preparedFolder = registry('folder-prepare')
  assert(preparedFolder.hash, 'disposable startup shortcut was not created')
  folderHash = preparedFolder.hash
  assert.equal(preparedFolder.approval, null)

  const folderScan = await evaluate('window.api.startup.scan()')
  assert.equal(folderScan.ok, true, folderScan.error)
  const entry = folderScan.data.entries.find(
    (item) => item.source === 'folder' && item.name === folderName
  )
  assert(entry, 'startup scan must include the current-user shortcut')
  assert.equal(entry.scope, 'user')
  assert.equal(
    path.win32.normalize(entry.targetPath).toLowerCase(),
    path.win32.normalize(process.env.ComSpec).toLowerCase()
  )
  passed('real current-user Startup shortcut is resolved without launching its target')

  await searchFor(folderName)
  await selectSourceTab('folder')
  await click(
    `document.querySelector('.startup-tool .page-actions button')`,
    'refresh startup scan'
  )
  await waitFor(`Boolean(${fixtureRowButton('禁用', folderName)})`, 'shortcut listed as enabled')
  await click(fixtureRowButton('禁用', folderName), 'shortcut disable')
  await confirmAction('确认禁用')
  await waitFor(
    `Boolean(${fixtureRowButton('恢复', folderName)}) && !document.querySelector('dialog.startup-dialog[open]')`,
    'shortcut listed as disabled'
  )
  const disabledFolder = registry('folder-probe')
  assert.equal(disabledFolder.hash, folderHash, 'disable must preserve exact shortcut file bytes')
  expectDisabledApproval(disabledFolder.approval)
  await click(fixtureRowButton('恢复', folderName), 'shortcut restore')
  await confirmAction('确认恢复')
  await waitFor(
    `Boolean(${fixtureRowButton('禁用', folderName)})`,
    'restored shortcut listed as enabled'
  )
  assert.deepEqual(
    registry('folder-probe'),
    preparedFolder,
    'restore must preserve the original shortcut and approval'
  )
  passed(
    'UI disables and restores the shortcut through StartupFolder approval, preserving file bytes'
  )
}

async function runTaskFixtures() {
  const candidate = scheduledTask('candidate')
  if (!candidate.executable) {
    skip('No validly signed non-Microsoft local git.exe for the scheduled task fixtures')
    return
  }
  taskExecutable = candidate.executable
  report.taskFixtures = { executable: path.win32.basename(taskExecutable) }
  const prepared = {}
  for (const [kind, name] of [
    ['single', taskName],
    ['mixed', mixedTaskName]
  ]) {
    assert.equal(
      scheduledTask('probe', kind).task,
      null,
      'unique scheduled task name already exists'
    )
    report.taskFixtures[kind] = { name, cleaned: false }
    // As with the registry fixture, clean up even if creation succeeded before the response failed.
    ownedTasks.add(kind)
    const { task } = scheduledTask('prepare', kind)
    assert(task, 'disposable scheduled task was not created')
    assert.equal(task.enabled, true)
    assert.equal(task.logonType, 3)
    assert.equal(task.runLevel, 0)
    assert.equal(task.args, '--version')
    assert.equal(
      path.win32.normalize(task.target).toLowerCase(),
      path.win32.normalize(taskExecutable).toLowerCase()
    )
    assert.deepEqual(task.triggers, kind === 'mixed' ? [9, 1] : [9])
    prepared[kind] = task
  }

  const snapshot = await evaluate('window.api.startup.scan()')
  assert.equal(snapshot.ok, true, snapshot.error)
  const single = snapshot.data.entries.find(
    (item) => item.source === 'task' && item.location === `\\${taskName}`
  )
  const mixed = snapshot.data.entries.find(
    (item) => item.source === 'task' && item.location === `\\${mixedTaskName}`
  )
  assert(single, 'single-logon fixture must be surfaced by the real Windows scan')
  assert.equal(single.scope, 'user')
  assert.equal(single.canToggle, true, single.reason ?? 'single-logon fixture must be actionable')
  assert(mixed, 'mixed logon/time fixture must be surfaced by the real Windows scan')
  assert.equal(mixed.canToggle, false, 'mixed logon/time fixture must be read-only')

  await filter('筛选范围', '')
  await filter('筛选状态', '')
  await selectSourceTab('task')
  await searchFor(mixedTaskName)
  await click(
    `document.querySelector('.startup-tool .page-actions button')`,
    'refresh scheduled tasks'
  )
  await waitFor(`Boolean(${row(mixedTaskName)})`, 'mixed-trigger task listed')
  assert(!(await evaluate(`Boolean((${row(mixedTaskName)})?.querySelector('.startup-action'))`)))
  assert.deepEqual(scheduledTask('probe', 'mixed').task, prepared.mixed)
  passed('mixed logon/time task is read-only in the UI and remains unchanged')

  await searchFor(taskName)
  await waitFor(
    `Boolean(${fixtureRowButton('禁用', taskName)})`,
    'single-logon task listed as enabled'
  )
  await click(fixtureRowButton('禁用', taskName), 'scheduled task disable')
  await confirmAction('确认禁用')
  await waitFor(
    `Boolean(${fixtureRowButton('恢复', taskName)}) && !document.querySelector('dialog.startup-dialog[open]')`,
    'single-logon task listed as disabled'
  )
  assert.deepEqual(scheduledTask('probe').task, { ...prepared.single, enabled: false })
  passed('UI disables a signed current-user logon task; COM confirms only Enabled changed')

  await click(fixtureRowButton('恢复', taskName), 'scheduled task restore')
  await confirmAction('确认恢复')
  await waitFor(
    `Boolean(${fixtureRowButton('禁用', taskName)}) && !document.querySelector('dialog.startup-dialog[open]')`,
    'single-logon task listed as restored'
  )
  assert.deepEqual(
    scheduledTask('probe').task,
    prepared.single,
    'task must be restored without ever executing'
  )
  passed(
    'UI restores task Enabled and COM confirms its action, triggers and LastRunTime are unchanged'
  )

  assert.equal(await evaluate(visibleRows), 1, 'task screenshot must show only the synthetic entry')
  const screenshot = path.join(artifactDir, 'startup-task-preview.png')
  window.showInactive()
  await delay(250)
  fs.writeFileSync(screenshot, (await window.webContents.capturePage()).toPNG())
  window.hide()
  report.taskScreenshot = screenshot
}

try {
  if (process.platform === 'win32') require('../out/main/index.js')
  app.once('before-quit', () => finish(new Error('Startup smoke test was interrupted')))
  watchdog = setTimeout(() => finish(new Error('Startup smoke test exceeded 210 seconds')), 210000)
  watchdog.unref()
  app
    .whenReady()
    .then(run)
    .then(() => finish(), finish)
} catch (error) {
  finish(error)
}
