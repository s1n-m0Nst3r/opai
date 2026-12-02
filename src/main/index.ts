import { app, BrowserWindow, ipcMain, nativeTheme, dialog } from 'electron'
import { join } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import { scanPorts, terminateConnection } from './services/ports'
import type { Result } from '../shared/ports'
import { registerDependencyIpc } from './dependency-ipc'
import { registerStartupIpc } from './startup-ipc'
import { registerHostsIpc } from './hosts-ipc'
import { registerCleanupIpc } from './cleanup-ipc'
import { hostsDirty } from './hosts-state'
import type { DependencyCopyService } from './services/dependency-copy'

let dependencyCopy: DependencyCopyService | null = null
let cleanupIpc: ReturnType<typeof registerCleanupIpc> | null = null
const elevatedRestart = process.argv.includes('--elevated')

/** An elevated restart may start before the previous instance has released the lock. */
async function acquireInstance(): Promise<boolean> {
  if (app.requestSingleInstanceLock()) return true
  if (!elevatedRestart) return false
  for (let attempt = 0; attempt < 20; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 250))
    if (app.requestSingleInstanceLock()) return true
  }
  return false
}

async function result<T>(operation: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, data: await operation() }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '操作失败，请重试。' }
  }
}

function createWindow(): void {
  const mainWindow = new BrowserWindow({
    title: 'opai 工具箱',
    width: 1280,
    height: 860,
    minWidth: 860,
    minHeight: 620,
    backgroundColor: '#f5f7f9',
    show: false,
    autoHideMenuBar: true,
    icon,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })
  mainWindow.on('close', (event) => {
    if (dependencyCopy?.isBusy()) {
      event.preventDefault()
      dialog.showMessageBoxSync(mainWindow, {
        type: 'info',
        title: '依赖复制进行中',
        message: '请先取消任务，待临时文件清理完成后再关闭。'
      })
      return
    }
    if (!hostsDirty()) return
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      title: 'Hosts 修改尚未保存',
      message: '关闭窗口会丢失未保存的 hosts 修改。',
      buttons: ['取消', '放弃修改并关闭'],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    })
    if (choice !== 1) event.preventDefault()
  })

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault())

  // HMR for renderer base on electron-vite cli.
  // Load the remote URL for development or the local html file for production.
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

void acquireInstance().then((primaryInstance) => {
  if (!primaryInstance) {
    app.quit()
    return
  }

  app.on('second-instance', () => {
    const window = BrowserWindow.getAllWindows()[0]
    if (!window) return
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  })

  app.whenReady().then(() => {
    nativeTheme.themeSource = 'light'
    electronApp.setAppUserModelId('com.opai.tools')

    // Default open or close DevTools by F12 in development
    // and ignore CommandOrControl + R in production.
    // see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
    app.on('browser-window-created', (_, window) => {
      optimizer.watchWindowShortcuts(window)
    })

    ipcMain.handle('ports:scan', () => result(scanPorts))
    ipcMain.handle('ports:terminate', (_event, connectionId: unknown) =>
      result(async () => {
        await terminateConnection(connectionId)
        return null
      })
    )

    dependencyCopy = registerDependencyIpc()
    registerStartupIpc()
    registerHostsIpc()
    cleanupIpc = registerCleanupIpc()
    createWindow()
  })
})

app.on('window-all-closed', () => {
  app.quit()
})

app.on('before-quit', () => {
  cleanupIpc?.dispose()
})
