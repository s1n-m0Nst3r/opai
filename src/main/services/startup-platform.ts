/// <reference types="vite/client" />

import { execFile } from 'node:child_process'
import { join } from 'node:path'
import type {
  ApprovalReference,
  RegistryValue,
  RunReference,
  StartupPlatform,
  StartupPlatformScan,
  TaskReference
} from '../../shared/startup'
import querySource from './assets/startup-query.ps1?raw'

type PartialScan = Pick<StartupPlatformScan, 'entries' | 'warnings' | 'incomplete'>
type NativeScan = StartupPlatformScan & { needsRegistry32: boolean }
type Request =
  | { action: 'scan' | 'scanRegistry32' | 'scanTasks' }
  | {
      action: 'setApproval'
      ref: ApprovalReference
      expected: RegistryValue | null
      value: RegistryValue
      expectedRun?: RegistryValue
    }
  | {
      action: 'deleteApproval'
      ref: ApprovalReference
      expected: RegistryValue
      expectedRun?: RegistryValue
    }
  | { action: 'deleteRun'; ref: RunReference; expected: RegistryValue }
  | { action: 'restoreRun'; ref: RunReference; expected: null; value: RegistryValue }
  | { action: 'setTaskEnabled'; ref: TaskReference; enabled: boolean }

// The encoded command is fixed. Untrusted values are deserialized as data; neither command lines
// nor entry names can enter the code evaluated by ScriptBlock.Create.
const launcher = Buffer.from(
  `$ErrorActionPreference = 'Stop';
   $request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine()));
   $script = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()));
   & ([ScriptBlock]::Create($script)) $request`,
  'utf16le'
).toString('base64')
const encodedSource = Buffer.from(querySource, 'utf8').toString('base64')

const messages: Record<string, string> = {
  ACCESS_DENIED: '没有权限修改该启动项。可使用有权限的账户重新打开工具。',
  CONFLICT: '启动项或其启停状态已变化，请刷新后重试。',
  INVALID_REFERENCE: '启动项位置无效。',
  INVALID_VALUE: '启动项的原始值或类型无效。',
  PROTECTED_TASK: 'Microsoft 或 Windows 计划任务仅供查看。',
  REGISTRY_VIEW_UNAVAILABLE: '无法访问所需的注册表视图。',
  TASK_STATE_UNCONFIRMED: '无法确认计划任务修改后的状态，请刷新后检查。',
  UNSUPPORTED_MUTATION: '当前 Windows 版本不支持此启动项操作。'
}

function powerShell(view32: boolean): string {
  const wow64 = process.arch === 'ia32' && Boolean(process.env.PROCESSOR_ARCHITEW6432)
  const os64 = wow64 || process.arch === 'x64' || process.arch === 'arm64'
  const directory = view32 && os64 ? 'SysWOW64' : wow64 ? 'Sysnative' : 'System32'
  return join(
    process.env.SystemRoot || 'C:\\Windows',
    directory,
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
}

function invoke<T>(request: Request, view32 = false): Promise<T> {
  if (process.platform !== 'win32') return Promise.reject(new Error('启动项管理仅支持 Windows。'))
  const input = `${Buffer.from(JSON.stringify(request), 'utf8').toString('base64')}\n${encodedSource}`
  return new Promise((resolve, reject) => {
    const child = execFile(
      powerShell(view32),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', launcher],
      { windowsHide: true, timeout: 20000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          reject(
            new Error(
              error.killed
                ? '查询或修改启动项超时，请刷新状态后再试。'
                : '无法执行 Windows PowerShell 启动项查询或修改。'
            )
          )
          return
        }
        try {
          const result = JSON.parse(stdout.replace(/^\uFEFF/, '')) as
            { ok: true; data: T } | { ok: false; error: string }
          if (result.ok === true) resolve(result.data)
          else reject(new Error(messages[result.error] ?? `启动项操作失败：${result.error}`))
        } catch {
          reject(new Error('无法解析 Windows 启动项查询结果。'))
        }
      }
    )
    child.stdin?.on('error', () => {
      // The child callback reports process startup errors and timeouts.
    })
    child.stdin?.end(input)
  })
}

export class WindowsStartupPlatform implements StartupPlatform {
  async scan(): Promise<StartupPlatformScan> {
    const [base, tasks] = await Promise.allSettled([
      invoke<NativeScan>({ action: 'scan' }),
      invoke<PartialScan>({ action: 'scanTasks' })
    ])
    if (base.status === 'rejected') throw base.reason
    const { entries, warnings, modern, folders, needsRegistry32, incomplete = [] } = base.value
    if (tasks.status === 'fulfilled') {
      entries.push(...tasks.value.entries)
      warnings.push(...tasks.value.warnings)
    } else warnings.push('无法读取计划任务；注册表和启动文件夹的查询结果仍可使用。')
    if (needsRegistry32) {
      try {
        // Win7's original PowerShell can run on CLR 2, without RegistryView / OpenBaseKey.
        const secondary = await invoke<PartialScan>({ action: 'scanRegistry32' }, true)
        entries.push(...secondary.entries)
        warnings.push(...secondary.warnings)
        incomplete.push(...(secondary.incomplete ?? []))
      } catch {
        warnings.push('无法读取 32 位系统启动注册表；这部分启动项未完整列出。')
        incomplete.push('machine:32:run')
      }
    }
    return { entries, warnings: [...new Set(warnings)], modern, folders, incomplete }
  }

  async setApproval(
    ref: ApprovalReference,
    expected: RegistryValue | null,
    value: RegistryValue,
    expectedRun?: RegistryValue
  ): Promise<void> {
    await invoke({ action: 'setApproval', ref, expected, value, expectedRun })
  }

  async deleteApproval(
    ref: ApprovalReference,
    expected: RegistryValue,
    expectedRun?: RegistryValue
  ): Promise<void> {
    await invoke({ action: 'deleteApproval', ref, expected, expectedRun })
  }

  async deleteRun(ref: RunReference, expected: RegistryValue): Promise<void> {
    await invoke(
      { action: 'deleteRun', ref, expected },
      ref.scope === 'machine' && ref.view === '32'
    )
  }

  async restoreRun(ref: RunReference, value: RegistryValue): Promise<void> {
    await invoke(
      { action: 'restoreRun', ref, expected: null, value },
      ref.scope === 'machine' && ref.view === '32'
    )
  }

  async setTaskEnabled(ref: TaskReference, enabled: boolean): Promise<void> {
    await invoke({ action: 'setTaskEnabled', ref, enabled })
  }
}
