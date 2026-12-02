import { app, ipcMain, shell } from 'electron'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import type { Result } from '../shared/ports'
import { WindowsStartupPlatform } from './services/startup-platform'
import { StartupService } from './services/startup'

async function result<T>(operation: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, data: await operation() }
  } catch (error) {
    const issue = error as NodeJS.ErrnoException | null
    const message =
      issue?.code === 'EACCES' || issue?.code === 'EPERM'
        ? 'Windows 拒绝访问。修改所有用户的启动项可能需要管理员权限。'
        : error instanceof Error
          ? error.message
          : '启动项操作失败，请重试。'
    return { ok: false, error: message }
  }
}

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f\d]{64}$/.test(value)) throw new Error('无效的启动项。')
  return value
}

export function registerStartupIpc(): void {
  const service = new StartupService(
    new WindowsStartupPlatform(),
    join(app.getPath('userData'), 'startup-backups')
  )
  ipcMain.handle('startup:scan', () => result(() => service.scan()))
  ipcMain.handle('startup:enabled', (_event, id: unknown, enabled: unknown) =>
    result(async () => {
      if (typeof enabled !== 'boolean') throw new Error('无效的启动状态。')
      return service.setEnabled(identifier(id), enabled)
    })
  )
  ipcMain.handle('startup:reveal', (_event, id: unknown) =>
    result(async () => {
      const path = service.revealPath(identifier(id))
      // Only reveal an existing local drive path already resolved by the scanner; do not run it.
      if (!path || !/^[A-Za-z]:[\\/]/.test(path) || /[:\0]/.test(path.slice(2)))
        throw new Error('没有可定位的本地文件。')
      try {
        await fs.access(path)
      } catch {
        throw new Error('该文件不存在或无法访问。')
      }
      shell.showItemInFolder(path)
      return null
    })
  )
}
