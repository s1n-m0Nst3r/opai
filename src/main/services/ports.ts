import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { app } from 'electron'
import type { PortConnection, PortSnapshot } from '../../shared/ports'
import { parseNetstat, parseTasklist } from './port-parsers'

const execute = promisify(execFile)
const commandOptions = { windowsHide: true, timeout: 15000, maxBuffer: 16 * 1024 * 1024 }

function systemCommand(name: string): string {
  return join(process.env.SystemRoot || 'C:\\Windows', 'System32', name)
}

async function processNames(): Promise<Map<number, string>> {
  // Explicit UTF-8 also preserves Chinese executable names on older Windows versions.
  const { stdout } = await execute(
    systemCommand('cmd.exe'),
    ['/d', '/s', '/c', `chcp 65001 >nul && "${systemCommand('tasklist.exe')}" /fo csv /nh`],
    { ...commandOptions, windowsVerbatimArguments: true }
  )
  const names = parseTasklist(stdout)
  if (names.size === 0) throw new Error('无法解析进程列表。')
  return names
}

async function readConnections(): Promise<PortSnapshot> {
  if (process.platform !== 'win32') throw new Error('当前版本仅支持 Windows。')
  const [network, processes] = await Promise.allSettled([
    execute(systemCommand('netstat.exe'), ['-ano'], commandOptions),
    processNames()
  ])
  if (network.status === 'rejected') throw new Error('无法读取端口，请检查系统命令权限后重试。')
  const names = processes.status === 'fulfilled' ? processes.value : new Map<number, string>()
  const connections = parseNetstat(network.value.stdout, names)
  const ownProcesses = new Set([
    process.pid,
    process.ppid,
    ...app.getAppMetrics().map((item) => item.pid)
  ])
  const protectedNames = new Set([
    'system',
    'registry',
    'secure system',
    'smss.exe',
    'csrss.exe',
    'wininit.exe',
    'winlogon.exe',
    'services.exe',
    'lsass.exe'
  ])
  for (const connection of connections) {
    if (connection.pid <= 4) connection.terminationBlockedReason = '系统进程，无法结束'
    else if (ownProcesses.has(connection.pid))
      connection.terminationBlockedReason = '本工具进程，无法结束'
    else if (protectedNames.has(connection.processName.toLowerCase()))
      connection.terminationBlockedReason = '系统关键进程，无法结束'
    else if (!names.has(connection.pid))
      connection.terminationBlockedReason = '无法读取进程信息，请刷新后重试'
    connection.canTerminate = connection.terminationBlockedReason === null
  }
  return {
    connections,
    scannedAt: new Date().toISOString(),
    warning: processes.status === 'rejected' ? '进程名称读取失败，仍可通过端口和 PID 查询。' : null
  }
}

let latestConnections = new Map<string, PortConnection>()
let pendingScan: Promise<PortSnapshot> | null = null

export function scanPorts(): Promise<PortSnapshot> {
  if (pendingScan) return pendingScan
  pendingScan = readConnections()
    .then((snapshot) => {
      latestConnections = new Map(
        snapshot.connections.map((connection) => [connection.id, connection])
      )
      return snapshot
    })
    .finally(() => {
      pendingScan = null
    })
  return pendingScan
}

export async function terminateConnection(connectionId: unknown): Promise<void> {
  if (typeof connectionId !== 'string') throw new Error('无效的连接。')
  const selected = latestConnections.get(connectionId)
  if (!selected || !selected.canTerminate) throw new Error('该进程无法结束，请刷新列表。')

  // Recheck the selected socket and process immediately before issuing taskkill.
  const fresh = await readConnections()
  const current = fresh.connections.find((connection) => connection.id === selected.id)
  if (!current || current.processName !== selected.processName || !current.canTerminate) {
    throw new Error('连接或进程已发生变化，请刷新后重试。')
  }
  try {
    await execute(
      systemCommand('taskkill.exe'),
      ['/PID', String(current.pid), '/FI', `IMAGENAME eq ${current.processName}`, '/F'],
      commandOptions
    )
  } catch {
    throw new Error('无法结束进程：进程可能已退出，或需要以管理员身份运行。')
  }
  latestConnections.clear()
}
