import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { promises as fs } from 'node:fs'
import type { Result } from '../shared/ports'
import { DependencyCopyService } from './services/dependency-copy'
import { CopyPreferencesStore } from './services/copy-preferences'

async function result<T>(operation: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, data: await operation() }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '操作失败，请重试。' }
  }
}

export function registerDependencyIpc(): DependencyCopyService {
  const store = new CopyPreferencesStore(app.getPath('userData'))
  const service = new DependencyCopyService((progress) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send('dependencies:progress', progress)
    }
  })
  ipcMain.handle('dependencies:load', () => result(() => store.load()))
  ipcMain.handle('dependencies:save', (_event, input: unknown) => result(() => store.save(input)))
  ipcMain.handle('dependencies:remove', (_event, id: unknown) => result(() => store.remove(id)))
  ipcMain.handle('dependencies:analyze', (_event, input: unknown) =>
    result(() => service.analyze(input))
  )
  ipcMain.handle('dependencies:start', (_event, id: unknown) => result(() => service.start(id)))
  ipcMain.handle('dependencies:cancel', () => result(async () => service.cancel()))
  ipcMain.handle('dependencies:state', () => result(async () => service.getState()))
  ipcMain.handle('dependencies:browse', (event, initialDirectory: unknown, mode: unknown) =>
    result(async () => {
      const parent = BrowserWindow.fromWebContents(event.sender)
      const options = {
        title: '选择目录',
        defaultPath: typeof initialDirectory === 'string' ? initialDirectory : undefined,
        properties: (mode === 'file' ? ['openFile'] : ['openDirectory', 'createDirectory']) as (
          'openFile' | 'openDirectory' | 'createDirectory'
        )[]
      }
      const selection = await (parent
        ? dialog.showOpenDialog(parent, options)
        : dialog.showOpenDialog(options))
      return selection.canceled ? null : (selection.filePaths[0] ?? null)
    })
  )
  ipcMain.handle('dependencies:open', (_event, directory: unknown) =>
    result(async () => {
      if (typeof directory !== 'string' || !(await fs.stat(directory)).isDirectory())
        throw new Error('目录不存在。')
      const message = await shell.openPath(directory)
      if (message) throw new Error(message)
      return null
    })
  )
  return service
}
