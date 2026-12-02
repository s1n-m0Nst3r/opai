/// <reference types="vite/client" />

/**
 * Windows 平台查询：卷标识、本地磁盘、系统排除目录、文件占用进程与进程结束。
 *
 * 所有系统接口都通过独立的 Windows PowerShell 进程调用：可执行文件路径由系统盘与当前
 * 进程位数推导（32 位进程在 64 位系统上使用 Sysnative），命令行是固定的启动器，请求
 * JSON 与脚本源码经 stdin 以 base64 传入，stdout 只输出一行 JSON。始终使用 execFile +
 * 参数数组，不经过 shell，也不拼接命令行。
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { DriveInfo, LockingProcess } from '../../../shared/cleanup'
import locksSource from './assets/win32-locks.ps1?raw'
import volumesSource from './assets/win32-volumes.ps1?raw'

/** 单次 Restart Manager 查询登记的文件上限；超出部分不登记，并在结果中标记。 */
export const maxLockFiles = 64

/** 系统关键进程：永远不提供结束操作（比较时统一小写）。 */
const protectedProcessNames = new Set([
  'system',
  'idle',
  'smss',
  'csrss',
  'wininit',
  'winlogon',
  'services',
  'lsass',
  'svchost',
  'fontdrvhost',
  'dwm',
  'audiodg',
  'registry',
  'memory compression'
])

const volumeMessages: Record<string, string> = {
  INVALID_PATH: '路径无效，无法确定所在卷。',
  INVALID_REQUEST: '卷信息查询请求无效。',
  ACCESS_DENIED: '没有权限读取卷信息。'
}

const lockMessages: Record<string, string> = {
  ACCESS_DENIED: '没有权限查询或结束进程。',
  INVALID_REQUEST: '进程查询请求无效。',
  INVALID_START_TIME: '进程启动时间无效。',
  REFUSED_SYSTEM_PROCESS: '系统进程不允许结束。'
}

export class PowerShellError extends Error {
  readonly code: string

  constructor(code: string, message?: string) {
    super(message ?? `Windows PowerShell 返回错误：${code}`)
    this.name = 'PowerShellError'
    this.code = code
  }
}

export interface PowerShellOptions {
  timeoutMs?: number
  maxBufferBytes?: number
  view32?: boolean
  errorMessages?: Record<string, string>
  failureMessage?: string
}

export type PowerShellResponse = { ok: true; data: unknown } | { ok: false; error: string }

/** 解析 PowerShell 输出：允许 UTF-8 BOM 和首尾空白，必须是带 ok 标记的 JSON 对象。 */
export function parsePowerShellJson(stdout: string): PowerShellResponse {
  const text = stdout.replace(/^\uFEFF/, '').trim()
  if (!text) throw new Error('Windows PowerShell 未返回结果。')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('无法解析 Windows PowerShell 返回的 JSON。')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Windows PowerShell 返回的结果格式无效。')
  }
  const record = parsed as Record<string, unknown>
  if (record.ok === true) return { ok: true, data: record.data ?? null }
  if (record.ok === false) {
    const error =
      typeof record.error === 'string' && record.error.trim() ? record.error.trim() : 'UNKNOWN'
    return { ok: false, error }
  }
  throw new Error('Windows PowerShell 返回的结果缺少状态标记。')
}

/**
 * Windows PowerShell 可执行文件路径。32 位进程在 64 位系统上必须使用 Sysnative 才能访问
 * 64 位的系统接口，这与启动项模块使用同一套规则。
 */
export function powerShellPath(view32 = false): string {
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

// The launcher is a constant: the request JSON and the script text arrive on stdin as base64,
// so caller data never reaches a command line and no quoting is involved.
const launcher = Buffer.from(
  `$ErrorActionPreference = 'Stop';
   $request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine()));
   $script = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()));
   & ([ScriptBlock]::Create($script)) $request`,
  'utf16le'
).toString('base64')

const defaultTimeoutMs = 30_000
const defaultMaxBufferBytes = 4 * 1024 * 1024

/** 以固定启动器运行一段内嵌 PowerShell 脚本，并解析唯一的 JSON 输出。 */
export function runPowerShell<T>(
  script: string,
  request: unknown,
  options: PowerShellOptions = {}
): Promise<T> {
  if (process.platform !== 'win32') return Promise.reject(new Error('该功能仅在 Windows 上可用。'))
  const input = `${Buffer.from(JSON.stringify(request), 'utf8').toString('base64')}\n${Buffer.from(
    script,
    'utf8'
  ).toString('base64')}`
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const child = execFile(
      powerShellPath(options.view32 === true),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', launcher],
      {
        windowsHide: true,
        timeout: options.timeoutMs ?? defaultTimeoutMs,
        maxBuffer: options.maxBufferBytes ?? defaultMaxBufferBytes
      },
      (error, stdout) => {
        if (error) {
          rejectPromise(
            new Error(
              error.killed
                ? 'Windows PowerShell 调用超时。'
                : (options.failureMessage ?? '无法执行 Windows PowerShell。')
            )
          )
          return
        }
        let response: PowerShellResponse
        try {
          response = parsePowerShellJson(stdout)
        } catch (cause) {
          rejectPromise(cause instanceof Error ? cause : new Error('无法解析 PowerShell 结果。'))
          return
        }
        if (response.ok) {
          resolvePromise(response.data as T)
          return
        }
        rejectPromise(new PowerShellError(response.error, options.errorMessages?.[response.error]))
      }
    )
    child.stdin?.on('error', () => {
      // 子进程的启动错误与超时由 execFile 回调上报。
    })
    child.stdin?.end(input)
  })
}

/** 统一的文本归一：空字符串与纯空白视为无值。 */
function readText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text ? text : null
}

/** 字节数归一：非有限数、负数都按 0 处理。 */
function readBytes(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.floor(value)
}

export interface RawDriveRecord {
  root: string
  label?: string | null
  fileSystem?: string | null
  totalBytes?: number | null
  freeBytes?: number | null
  serial?: string | null
  volume?: string | null
}

/** 把 PowerShell 返回的磁盘记录转成契约里的 DriveInfo；只接受固定磁盘。 */
export function toDriveInfo(record: RawDriveRecord): DriveInfo {
  return {
    root: record.root,
    label: readText(record.label) ?? '',
    fileSystem: readText(record.fileSystem),
    totalBytes: readBytes(record.totalBytes),
    freeBytes: readBytes(record.freeBytes),
    volume: readText(record.volume),
    fixed: true
  }
}

/** 本地固定磁盘列表（DriveType=3）。 */
export async function listLocalDrives(): Promise<DriveInfo[]> {
  const data = await runPowerShell<{ drives?: unknown }>(
    volumesSource,
    { action: 'drives' },
    {
      timeoutMs: 20_000,
      maxBufferBytes: 512 * 1024,
      errorMessages: volumeMessages,
      failureMessage: '无法读取本地磁盘列表。'
    }
  )
  const drives = Array.isArray(data?.drives) ? data.drives : []
  return drives
    .filter((entry): entry is RawDriveRecord => {
      if (!entry || typeof entry !== 'object') return false
      return Boolean(readText((entry as RawDriveRecord).root))
    })
    .map(toDriveInfo)
}

export interface VolumeIdentity {
  volume: string
  serial: string
  root: string
}

/**
 * 路径所在卷的 GUID 路径与序列号。无法确定时返回 null（例如路径不在本地卷上）。
 */
export async function volumeIdentityForPath(path: string): Promise<VolumeIdentity | null> {
  const target = typeof path === 'string' ? path.trim() : ''
  if (!target) return null
  try {
    const data = await runPowerShell<{ volume?: unknown; serial?: unknown; root?: unknown }>(
      volumesSource,
      { action: 'volume', path: target },
      {
        timeoutMs: 20_000,
        maxBufferBytes: 256 * 1024,
        errorMessages: volumeMessages,
        failureMessage: '无法读取卷标识。'
      }
    )
    const volume = readText(data?.volume)
    if (!volume) return null
    return { volume, serial: readText(data?.serial) ?? '', root: readText(data?.root) ?? '' }
  } catch {
    return null
  }
}

/**
 * 全机扫描必须排除的系统目录：Windows/System32/Program Files/ProgramData 等来自系统接口，
 * 回收站与卷保留区按每个本地卷推导，不硬编码盘符；只返回确实存在的路径并去重。
 */
export async function systemExcludedDirectories(): Promise<string[]> {
  const data = await runPowerShell<{ directories?: unknown }>(
    volumesSource,
    { action: 'excluded' },
    {
      timeoutMs: 20_000,
      maxBufferBytes: 256 * 1024,
      errorMessages: volumeMessages,
      failureMessage: '无法读取系统排除目录。'
    }
  )
  const entries = Array.isArray(data?.directories) ? data.directories : []
  const seen = new Set<string>()
  const result: string[] = []
  for (const entry of entries) {
    const value = readText(entry)
    if (!value) continue
    const key = value.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(value)
  }
  return result
}

/** 统一的进程启动时间表示：UTC、毫秒精度、带 Z。无法解析时返回空字符串。 */
export function normalizeProcessTimestamp(value: unknown): string {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (!text) return ''
  const parsed = Date.parse(text)
  if (Number.isNaN(parsed)) return ''
  return new Date(parsed).toISOString()
}

export interface LockCandidate {
  pid: number
  name: string
  startedAt: string
  sessionId?: number | null
}

export interface ProcessSafety {
  safe: boolean
  reason: string | null
}

export interface ProcessContext {
  currentPid?: number
  parentPid?: number
}

/**
 * 判断一个占用文件的进程是否可以安全结束。系统关键进程、PID<=4、当前进程及其父进程、
 * Session 0 中的进程以及无法确认启动时间的进程都标记为不安全。
 */
export function classifyLockingProcess(
  candidate: LockCandidate,
  context: ProcessContext = {}
): ProcessSafety {
  const currentPid = context.currentPid ?? process.pid
  const parentPid = context.parentPid ?? process.ppid
  if (!Number.isInteger(candidate.pid) || candidate.pid <= 0) {
    return { safe: false, reason: '进程标识无效。' }
  }
  if (candidate.pid <= 4) return { safe: false, reason: '系统进程不允许结束。' }
  if (candidate.pid === currentPid) return { safe: false, reason: '这是当前程序自身。' }
  if (candidate.pid === parentPid) return { safe: false, reason: '这是当前程序的父进程。' }
  const name = typeof candidate.name === 'string' ? candidate.name.trim().toLowerCase() : ''
  if (protectedProcessNames.has(name)) return { safe: false, reason: '这是系统关键进程。' }
  if (candidate.sessionId === 0) {
    return { safe: false, reason: '进程运行在系统会话（Session 0）中。' }
  }
  if (!normalizeProcessTimestamp(candidate.startedAt)) {
    return { safe: false, reason: '无法确认进程启动时间。' }
  }
  return { safe: true, reason: null }
}

export interface LockScanResult {
  processes: LockingProcess[]
  requested: number
  registered: number
  truncated: boolean
}

export interface LockQueryPlan {
  files: string[]
  requested: number
  missing: number
  truncated: boolean
}

/**
 * 归一化待查询的文件列表：绝对路径、按大小写不敏感去重、跳过不存在的文件，并限制在
 * maxLockFiles 以内（超出部分置 truncated，由调用方展示为“部分文件未检查”）。
 */
export function planLockQuery(paths: string[]): LockQueryPlan {
  const unique: string[] = []
  const seen = new Set<string>()
  for (const candidate of Array.isArray(paths) ? paths : []) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue
    const absolute = resolve(candidate.trim())
    const key = absolute.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(absolute)
  }
  const existing = unique.filter((path) => existsSync(path))
  const files = existing.slice(0, maxLockFiles)
  return {
    files,
    requested: unique.length,
    missing: unique.length - existing.length,
    truncated: existing.length > files.length
  }
}

interface RawLockRow {
  pid?: number | null
  name?: string | null
  startedAt?: string | null
  sessionId?: number | null
  file?: string | null
  appName?: string | null
  error?: string | null
}

/**
 * 查询占用这些文件的进程。单次最多登记 64 个文件，超出的文件不会被查询并置 truncated；
 * 返回的进程带 pid、名称、启动时间、关联文件与是否可安全结束。
 */
export async function processesLockingFiles(paths: string[]): Promise<LockScanResult> {
  const plan = planLockQuery(paths)
  const registered = plan.files
  if (registered.length === 0) {
    return {
      processes: [],
      requested: plan.requested,
      registered: 0,
      truncated: plan.truncated
    }
  }

  const data = await runPowerShell<{ rows?: unknown }>(
    locksSource,
    { action: 'locks', files: registered },
    {
      timeoutMs: 60_000,
      maxBufferBytes: 4 * 1024 * 1024,
      errorMessages: lockMessages,
      failureMessage: '无法查询文件占用进程。'
    }
  )
  const rows = Array.isArray(data?.rows) ? (data.rows as RawLockRow[]) : []
  const grouped = new Map<
    number,
    { pid: number; name: string; startedAt: string; sessionId: number; files: string[] }
  >()
  const requestedFiles = new Map(registered.map((path) => [path.toLowerCase(), path]))
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const pid = typeof row.pid === 'number' && Number.isInteger(row.pid) ? row.pid : 0
    if (pid <= 0) continue
    const file = readText(row.file)
    const original = file ? requestedFiles.get(file.toLowerCase()) : null
    if (!original) continue
    const entry = grouped.get(pid) ?? {
      pid,
      name: readText(row.name) ?? readText(row.appName) ?? '',
      startedAt: normalizeProcessTimestamp(row.startedAt),
      sessionId: typeof row.sessionId === 'number' ? row.sessionId : -1,
      files: []
    }
    if (!entry.files.includes(original)) entry.files.push(original)
    grouped.set(pid, entry)
  }

  const processes: LockingProcess[] = [...grouped.values()]
    .map((entry) => {
      const safety = classifyLockingProcess(entry)
      return {
        pid: entry.pid,
        name: entry.name,
        startedAt: entry.startedAt,
        files: entry.files.sort(),
        safe: safety.safe,
        reason: safety.reason
      }
    })
    .sort((left, right) => left.pid - right.pid)
  return {
    processes,
    requested: plan.requested,
    registered: registered.length,
    truncated: plan.truncated
  }
}

export interface CloseProcessResult {
  closed: boolean
  killed: boolean
  error: string | null
}

/**
 * 结束占用文件的进程：先请求主窗口关闭并最多等待 5 秒，进程仍在时重新核对 PID 与创建
 * 时间，只有完全一致才 Stop-Process -Force。任何一步不确认都返回 error 而不结束进程。
 */
export async function closeProcess(
  pid: number,
  expectedStartedAt: string
): Promise<CloseProcessResult> {
  if (!Number.isInteger(pid) || pid <= 4) {
    return { closed: false, killed: false, error: '系统进程不允许结束。' }
  }
  if (pid === process.pid) return { closed: false, killed: false, error: '不能结束当前程序。' }
  if (pid === process.ppid) {
    return { closed: false, killed: false, error: '不能结束当前程序的父进程。' }
  }
  const expected = normalizeProcessTimestamp(expectedStartedAt)
  if (!expected) {
    return { closed: false, killed: false, error: '缺少可用的进程启动时间，无法确认目标进程。' }
  }
  try {
    const data = await runPowerShell<{ closed?: unknown; killed?: unknown; error?: unknown }>(
      locksSource,
      { action: 'close', pid, expectedStartedAt: expected },
      {
        timeoutMs: 30_000,
        maxBufferBytes: 64 * 1024,
        errorMessages: lockMessages,
        failureMessage: '无法结束进程。'
      }
    )
    return {
      closed: data?.closed === true,
      killed: data?.killed === true,
      error: readText(data?.error)
    }
  } catch (error) {
    return {
      closed: false,
      killed: false,
      error: error instanceof Error ? error.message : '无法结束进程。'
    }
  }
}
