import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const require = createRequire(import.meta.url)
const electronPath = require('electron')
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const child = spawn(
  electronPath,
  [
    resolve(
      process.argv.includes('--dependencies')
        ? 'scripts/dependency-smoke-electron.cjs'
        : process.argv.includes('--startup')
          ? 'scripts/startup-smoke-electron.cjs'
          : process.argv.includes('--hosts')
            ? 'scripts/hosts-smoke-electron.cjs'
            : 'scripts/smoke-electron.cjs'
    )
  ],
  {
    env,
    stdio: 'inherit',
    windowsHide: true
  }
)
child.on('error', (error) => {
  console.error(error)
  process.exitCode = 1
})
child.on('exit', (code) => {
  process.exitCode = code ?? 1
})
