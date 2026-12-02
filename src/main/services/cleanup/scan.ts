import { promises as fs } from 'node:fs'
import type { Dir } from 'node:fs'
import { join } from 'node:path'
import type { ScanRequest, ScanState, ScanSummary, TypeSelection } from '../../../shared/cleanup'
import {
  cleanupLimits,
  extensionGroups,
  extensionOf,
  matchKnownExtension,
  normalizeExtension
} from '../../../shared/cleanup'
import { fsPath, isInside, normalizeWindowsPath } from './paths'
import type { ScanStore } from './scan-store'
import { listLocalDrives, systemExcludedDirectories, volumeIdentityForPath } from './win32'

export interface ScanDeps {
  store: ScanStore
  request: ScanRequest
  stateDirectory: string
  /** 需要排除的程序自身路径、临时目录和输出文件。 */
  excludePaths: string[]
  outputPaths: string[]
  report: (state: ScanState) => void
  signal: AbortSignal
}

export function selectionExtensions(selection: TypeSelection): Set<string> {
  const set = new Set<string>()
  for (const group of extensionGroups)
    if (selection.groups.includes(group.id)) for (const ext of group.extensions) set.add(ext)
  for (const ext of selection.extensions) {
    const normalized = normalizeExtension(ext)
    if (normalized) set.add(normalized)
  }
  return set
}

function displayExtensions(): Set<string> {
  const set = new Set<string>()
  for (const group of extensionGroups) for (const ext of group.extensions) set.add(ext)
  return set
}

async function dedupeRoots(roots: string[]): Promise<string[]> {
  const normalized = [...new Set(roots.map((root) => normalizeWindowsPath(root)))]
  normalized.sort((a, b) => a.length - b.length)
  const kept: string[] = []
  for (const root of normalized) {
    if (kept.some((parent) => isInside(parent, root))) continue
    kept.push(root)
  }
  return kept
}

/** 递归扫描；单个目录或文件失败只记录，不中断整体。 */
export async function runScan(deps: ScanDeps): Promise<ScanSummary> {
  const started = Date.now()
  const { request, store, signal, report } = deps
  const roots = [...request.roots]
  const warnings: string[] = []
  if (request.wholeComputer) {
    try {
      const drives = await listLocalDrives()
      for (const drive of drives) if (drive.fixed) roots.push(drive.root)
    } catch (error) {
      warnings.push(`无法枚举本地磁盘：${error instanceof Error ? error.message : '未知错误'}。`)
    }
  }
  const resolvedRoots = await dedupeRoots(roots)
  const systemExcluded = request.excludeDirectories
  const automatic: string[] = []
  if (request.wholeComputer) {
    try {
      automatic.push(...(await systemExcludedDirectories()))
    } catch (error) {
      warnings.push(`无法确定系统目录：${error instanceof Error ? error.message : '未知错误'}。`)
    }
  }
  const excluded = [
    ...new Set([...systemExcluded, ...automatic].map((item) => normalizeWindowsPath(item)))
  ]
  excluded.push(normalizeWindowsPath(deps.stateDirectory))
  for (const path of deps.excludePaths) {
    try {
      excluded.push(normalizeWindowsPath(path))
    } catch {
      /* 忽略无法规范化的程序路径。 */
    }
  }
  const excludedFiles = new Set(deps.outputPaths.map((item) => item.toLowerCase()))
  const known = selectionExtensions(request.selection)
  const display = displayExtensions()
  const allTypes = request.selection.allTypes

  const errorsPath = join(store.directory, 'errors.jsonl')
  const errorsHandle = await fs.open(errorsPath, 'w')
  let errors = 0
  let skippedLinks = 0
  let skippedFiltered = 0

  const recordError = async (path: string, error: unknown): Promise<void> => {
    errors++
    const message = error instanceof Error ? error.message : String(error)
    await errorsHandle
      .write(`${JSON.stringify({ path, error: message, at: new Date().toISOString() })}\n`)
      .catch(() => undefined)
  }

  const volumes = new Map<string, string | null>()
  const volumeFor = async (path: string): Promise<string | null> => {
    const key = path.slice(0, 3).toLowerCase()
    if (volumes.has(key)) return volumes.get(key) ?? null
    let volume: string | null = null
    try {
      const identity = await volumeIdentityForPath(path)
      volume = identity?.volume ?? null
    } catch {
      volume = null
    }
    volumes.set(key, volume)
    return volume
  }

  const isExcluded = (path: string): boolean =>
    excluded.some((item) => isInside(item, path)) || excludedFiles.has(path.toLowerCase())

  let lastReport = 0
  const publish = (current: string, force = false): void => {
    const now = Date.now()
    if (!force && now - lastReport < cleanupLimits.progressIntervalMs) return
    lastReport = now
    report({
      scanId: store.scanId,
      phase: 'scanning',
      files: store.files,
      bytes: store.bytes,
      current,
      errors,
      error: null
    })
  }

  const stack: string[] = []
  for (const root of resolvedRoots) {
    if (isExcluded(root)) continue
    try {
      const stat = await fs.lstat(fsPath(root))
      if (stat.isDirectory()) stack.push(root)
      else warnings.push(`扫描范围不是目录，已跳过：${root}`)
    } catch (error) {
      await recordError(root, error)
    }
  }

  let visited = 0
  while (stack.length) {
    if (signal.aborted) throw Object.assign(new Error('扫描已取消。'), { code: 'CANCELLED' })
    const directory = stack.pop() as string
    let handle: Dir | null = null
    try {
      handle = await fs.opendir(fsPath(directory), { bufferSize: 64 })
      for await (const entry of handle) {
        if (signal.aborted) throw Object.assign(new Error('扫描已取消。'), { code: 'CANCELLED' })
        visited++
        if ((visited & 0xff) === 0) publish(directory)
        const child = `${directory.replace(/\\$/, '')}\\${entry.name}`
        if (entry.isSymbolicLink()) {
          skippedLinks++
          continue
        }
        if (entry.isDirectory()) {
          if (!isExcluded(child)) stack.push(child)
          continue
        }
        if (!entry.isFile()) continue
        if (isExcluded(child)) continue
        if (/^\.opai-backup-|^\.opai-.*\.tmp$/i.test(entry.name)) continue
        let size = 0
        let modified = 0
        try {
          const stat = await fs.lstat(fsPath(child))
          if (!stat.isFile()) continue
          size = stat.size
          modified = stat.mtimeMs
        } catch (error) {
          await recordError(child, error)
          continue
        }
        const matched = matchKnownExtension(entry.name, known)
        if (!allTypes && !matched) {
          skippedFiltered++
          continue
        }
        try {
          await store.append({
            name: entry.name,
            extension: extensionOf(entry.name, display),
            size,
            modifiedAt: Math.round(modified),
            path: child,
            volume: await volumeFor(child)
          })
        } catch (error) {
          await recordError(child, error)
        }
      }
    } catch (error) {
      await recordError(directory, error)
    } finally {
      await handle?.close().catch(() => undefined)
    }
  }

  await errorsHandle.close()
  await store.finalize()
  publish('', true)
  return {
    scanId: store.scanId,
    files: store.files,
    bytes: store.bytes,
    skippedLinks,
    skippedOther: skippedFiltered,
    errors,
    durationMs: Date.now() - started,
    roots: resolvedRoots,
    excluded,
    warnings
  }
}
