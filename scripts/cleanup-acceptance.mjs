import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

/**
 * 规模/内存验收入口：
 *   node scripts/cleanup-acceptance.mjs --scenario=large
 *   node scripts/cleanup-acceptance.mjs --scenario=many
 *   node scripts/cleanup-acceptance.mjs --scenario=cancel   (建议 OPAI_TEST_SLOW_WRITE_BPS=2000000)
 *   node scripts/cleanup-acceptance.mjs --scenario=crash    (建议 OPAI_TEST_SLOW_WRITE_BPS=1500000)
 *   node scripts/cleanup-acceptance.mjs --scenario=disk     (建议 OPAI_TEST_FAIL_WRITE_AFTER=8192)
 *   node scripts/cleanup-acceptance.mjs --scenario=locks
 * 每个场景独立进程运行，结果写入 artifacts/cleanup-acceptance-<scenario>.json。
 */
const require = createRequire(import.meta.url)
const electronPath = require('electron')
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const scenario = process.argv.find((item) => item.startsWith('--scenario=')) ?? '--scenario=large'
const child = spawn(electronPath, [resolve('scripts/cleanup-acceptance-electron.cjs'), scenario], {
  env,
  stdio: 'inherit',
  windowsHide: true
})
child.on('error', (error) => {
  console.error(error)
  process.exitCode = 1
})
child.on('exit', (code) => {
  process.exitCode = code ?? 1
})
