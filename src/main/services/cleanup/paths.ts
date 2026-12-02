import { promises as fs } from 'node:fs'
import { isAbsolute, resolve, sep } from 'node:path'

const reservedNames = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9'
])

const windowsUnsafe = /[<>:"|?*]/

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

export interface PathProblem {
  reason: string
  path: string
}

/** 规范化 Windows 绝对路径（盘符或 UNC），保留根目录末尾反斜杠。 */
export function normalizeWindowsPath(input: string): string {
  const trimmed = input.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
  if (!trimmed) throw new Error('路径为空。')
  if (/^[a-zA-Z]:$/.test(trimmed)) return `${trimmed}\\`
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || /^\\\\[^\\]/.test(trimmed)) {
    const normalized = resolve(trimmed).replace(/\//g, '\\')
    return normalized
  }
  throw new Error(`不支持的路径：${input}。`)
}

/** 供 Node 文件 API 使用的长路径形式。 */
export function fsPath(displayPath: string): string {
  if (/^\\\\\?\\/.test(displayPath)) return displayPath
  if (/^\\\\[^\\]/.test(displayPath)) {
    if (displayPath.length < 240) return displayPath
    return `\\\\?\\UNC\\${displayPath.slice(2)}`
  }
  if (displayPath.length < 248) return displayPath
  return `\\\\?\\${displayPath}`
}

/** 判断 child 是否位于 parent 内（含相等）。 */
export function isInside(parent: string, child: string): boolean {
  const left = parent.replace(/[\\/]+$/, '').toLowerCase()
  const right = child.replace(/[\\/]+$/, '').toLowerCase()
  if (left === right) return true
  return right.startsWith(`${left}${sep}`)
}

/** 校验单个路径段的合法性（Windows 命名规则）。 */
export function validateSegment(segment: string): string | null {
  if (!segment) return '路径包含空段。'
  if (segment === '.' || segment === '..') return '路径包含相对段。'
  if (hasControlCharacter(segment)) return `路径段包含控制字符：${segment}。`
  if (windowsUnsafe.test(segment)) return `路径段包含不允许的字符：${segment}。`
  if (/[. ]$/.test(segment)) return `路径段不能以点或空格结尾：${segment}。`
  const base = segment.split('.')[0]?.toUpperCase() ?? ''
  if (reservedNames.has(base)) return `路径段使用了 Windows 保留名称：${segment}。`
  if (Buffer.byteLength(segment, 'utf8') > 255) return '路径段过长。'
  return null
}

/** 校验一个完整的目标路径（绝对路径且每段合法）。 */
export function validateWindowsPath(path: string): PathProblem | null {
  if (!path) return { reason: '路径为空。', path }
  if (/^\\\\[.?]\\/.test(path)) return { reason: '不支持设备路径。', path }
  if (path.includes('\0')) return { reason: '路径包含空字符。', path }
  if (!isAbsolute(path)) return { reason: '路径不是绝对路径。', path }
  const normalized = path.replace(/\//g, '\\')
  const unc = normalized.startsWith('\\\\')
  const body = unc ? normalized.slice(2) : normalized.slice(3)
  if (!unc && !/^[a-zA-Z]:\\/.test(normalized))
    return { reason: '路径不是盘符或 UNC 绝对路径。', path }
  const segments = body.split('\\').filter(Boolean)
  for (const segment of segments) {
    const problem = validateSegment(segment)
    if (problem) return { reason: problem, path }
  }
  if (segments.some((segment) => segment.includes(':')))
    return { reason: '路径包含备用数据流（ADS）。', path }
  return null
}

/** 从 ZIP 相对路径构建安全的目标路径；拒绝穿越、绝对路径与设备路径。 */
export function resolveRelativeTarget(root: string, relative: string): string {
  if (/^[a-zA-Z]:/.test(relative) || relative.startsWith('\\\\') || relative.startsWith('/'))
    throw new Error('ZIP 条目包含绝对路径。')
  const segments = relative.replace(/\//g, '\\').split('\\').filter(Boolean)
  if (!segments.length) throw new Error('ZIP 条目路径为空。')
  for (const segment of segments) {
    const problem = validateSegment(segment)
    if (problem) throw new Error(problem)
  }
  const target = resolve(root, ...segments)
  if (!isInside(root, target)) throw new Error('ZIP 条目路径越界。')
  return target
}

/** 检查从 root 到 target 的既有祖先中是否有重解析点（符号链接/目录联接）。 */
export async function hasReparseAncestor(root: string, target: string): Promise<string | null> {
  const normalizedRoot = root.replace(/[\\/]+$/, '')
  let current = target
  while (current && current.length > normalizedRoot.length && isInside(normalizedRoot, current)) {
    try {
      const stat = await fs.lstat(fsPath(current))
      if (stat.isSymbolicLink()) return current
    } catch {
      // 尚不存在的路径段由后续写入验证。
    }
    const parent = current.slice(0, current.lastIndexOf('\\'))
    if (parent === current) break
    current = parent
  }
  return null
}

/** 生成目标目录内的临时文件路径（同一卷，保证提交可原子重命名）。 */
export function temporarySibling(targetPath: string, token: string): string {
  const index = targetPath.lastIndexOf('\\')
  const directory = index > 0 ? targetPath.slice(0, index) : targetPath
  const name = index > 0 ? targetPath.slice(index + 1) : targetPath
  return `${directory}\\.opai-${token}-${name}.tmp`
}

/** 在目录内为同名冲突生成不重复的名称。 */
export function renameForConflict(directory: string, name: string, index: number): string {
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const extension = dot > 0 ? name.slice(dot) : ''
  return `${directory}\\${stem} (${index})${extension}`
}

export function displayPathFromFileUrl(url: string): string {
  return decodeURIComponent(url.replace(/^file:\/\/\//i, '').replace(/\//g, '\\'))
}
