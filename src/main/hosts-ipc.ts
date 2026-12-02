import { app, ipcMain, shell } from 'electron'
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import type { HostsPendingDraft, HostsResult } from '../shared/hosts'
import { hostsMaxFileSize } from '../shared/hosts'
import { setHostsDirty } from './hosts-state'
import { HostsError, HostsStore } from './services/hosts'

const execute = promisify(execFile)

interface StoredDraft {
  version: 1
  content: string
  digest: string
  savedAt: string
}

/** Windows keeps the hosts file in System32; 32-bit builds are redirected and must use Sysnative. */
export function hostsFilePath(): string {
  const override = process.env['OPAI_HOSTS_FILE']
  if (override && isAbsolute(override)) return override
  const root = process.env['SystemRoot'] || process.env['windir'] || 'C:\\Windows'
  const redirected = process.arch === 'ia32' && Boolean(process.env['PROCESSOR_ARCHITEW6432'])
  return join(root, redirected ? 'Sysnative' : 'System32', 'drivers', 'etc', 'hosts')
}

function powerShellPath(): string {
  const root = process.env['SystemRoot'] || 'C:\\Windows'
  const redirected = process.arch === 'ia32' && Boolean(process.env['PROCESSOR_ARCHITEW6432'])
  return join(
    root,
    redirected ? 'Sysnative' : 'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
}

/** Quotes one argument for the Windows command line handed to Start-Process. */
function quoteArgument(value: string): string {
  if (!/[\s"]/.test(value)) return value
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
}

export async function relaunchElevated(): Promise<void> {
  if (process.platform !== 'win32')
    throw new HostsError('unavailable', '仅 Windows 支持以管理员身份重启。')
  const args = process.argv
    .slice(1)
    .filter((argument) => argument !== '--elevated')
    .concat('--elevated')
    .map(quoteArgument)
    .join(' ')
  const script = [
    'if ($env:OPAI_ELEVATE_ARGS) {',
    'Start-Process -FilePath $env:OPAI_ELEVATE_EXE -ArgumentList $env:OPAI_ELEVATE_ARGS -WorkingDirectory $env:OPAI_ELEVATE_CWD -Verb RunAs',
    '} else {',
    'Start-Process -FilePath $env:OPAI_ELEVATE_EXE -WorkingDirectory $env:OPAI_ELEVATE_CWD -Verb RunAs',
    '}'
  ].join(' ')
  try {
    await execute(
      powerShellPath(),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      {
        windowsHide: true,
        timeout: 60000,
        env: {
          ...process.env,
          OPAI_ELEVATE_EXE: process.execPath,
          OPAI_ELEVATE_ARGS: args,
          OPAI_ELEVATE_CWD: process.cwd()
        }
      }
    )
  } catch {
    throw new HostsError('unavailable', '未能以管理员身份重启，可能取消了 Windows 授权。')
  }
}

async function respond<T>(operation: () => Promise<T>): Promise<HostsResult<T>> {
  try {
    return { ok: true, data: await operation() }
  } catch (error) {
    if (error instanceof HostsError) {
      return { ok: false, error: error.message, code: error.code }
    }
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === 'EACCES' || code === 'EPERM')
      return {
        ok: false,
        code: 'permission',
        error: 'Windows 拒绝访问 hosts 文件。请以管理员身份重新启动 opai。'
      }
    return {
      ok: false,
      code: 'unknown',
      error: error instanceof Error ? error.message : 'hosts 操作失败，请重试。'
    }
  }
}

export function registerHostsIpc(): void {
  const store = new HostsStore(hostsFilePath(), join(app.getPath('userData'), 'hosts-backups'))
  const draftPath = join(app.getPath('userData'), 'hosts-draft.json')

  async function readDraft(): Promise<StoredDraft | null> {
    try {
      const value = JSON.parse(await fs.readFile(draftPath, 'utf8')) as StoredDraft
      if (
        value?.version !== 1 ||
        typeof value.content !== 'string' ||
        typeof value.digest !== 'string' ||
        typeof value.savedAt !== 'string' ||
        value.content.length > hostsMaxFileSize
      )
        return null
      return value
    } catch {
      return null
    }
  }

  async function clearDraft(): Promise<void> {
    await fs.rm(draftPath, { force: true }).catch(() => undefined)
  }

  ipcMain.handle('hosts:load', () =>
    respond(async () => {
      const snapshot = await store.read()
      const draft = await readDraft()
      if (!draft) return snapshot
      // A draft is only valid while the file on disk is still the one it was based on.
      if (draft.digest !== snapshot.digest) {
        await clearDraft()
        return snapshot
      }
      const pending: HostsPendingDraft = { content: draft.content, savedAt: draft.savedAt }
      return { ...snapshot, draft: pending }
    })
  )

  ipcMain.handle('hosts:save', (_event, content: unknown, digest: unknown) =>
    respond(async () => {
      const snapshot = await store.write(content, digest)
      await clearDraft()
      return snapshot
    })
  )

  ipcMain.handle('hosts:reveal', () =>
    respond(async () => {
      try {
        await fs.access(store.filePath)
      } catch {
        throw new HostsError('unavailable', 'hosts 文件不存在或无法访问。')
      }
      shell.showItemInFolder(store.filePath)
      return null
    })
  )

  ipcMain.handle('hosts:clearDraft', () =>
    respond(async () => {
      await clearDraft()
      return null
    })
  )

  ipcMain.on('hosts:dirty', (_event, value: unknown) => setHostsDirty(value === true))

  ipcMain.handle('hosts:elevate', (_event, content: unknown, digest: unknown) =>
    respond(async () => {
      if (content !== null && typeof content !== 'string')
        throw new HostsError('invalid', '无效的 hosts 内容。')
      if (digest !== null && typeof digest !== 'string')
        throw new HostsError('invalid', '缺少 hosts 校验信息。')
      if (typeof content === 'string' && typeof digest === 'string') {
        const draft: StoredDraft = {
          version: 1,
          content,
          digest,
          savedAt: new Date().toISOString()
        }
        try {
          await fs.writeFile(draftPath, JSON.stringify(draft), 'utf8')
        } catch {
          throw new HostsError('unavailable', '无法暂存当前修改，未执行重启。')
        }
      }
      await relaunchElevated()
      // The draft is on disk, so closing the current window must not warn about unsaved edits.
      setHostsDirty(false)
      // Let the IPC reply reach the renderer, then hand the single-instance lock to the elevated copy.
      setTimeout(() => {
        app.releaseSingleInstanceLock()
        app.quit()
      }, 250)
      return null
    })
  )
}
