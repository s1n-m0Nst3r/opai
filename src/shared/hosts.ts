export type HostsErrorCode = 'permission' | 'conflict' | 'invalid' | 'unavailable' | 'unknown'

export type HostsResult<T> =
  { ok: true; data: T } | { ok: false; error: string; code: HostsErrorCode }

export interface HostsSnapshot {
  path: string
  content: string
  exists: boolean
  writable: boolean
  digest: string
  modifiedAt: string | null
  backupDirectory: string
  lastBackup: string | null
  canElevate: boolean
  /** Edits kept while restarting with administrator rights. */
  draft: HostsPendingDraft | null
}

export interface HostsPendingDraft {
  content: string
  savedAt: string
}

export interface HostsEntry {
  /** Index of the entry in the file's line array; stable while the document is unchanged. */
  index: number
  address: string
  hostnames: string[]
  comment: string
  enabled: boolean
}

export interface HostsDocument {
  lines: string[]
  eol: '\r\n' | '\n'
  trailingNewline: boolean
}

export interface HostsEntryDraft {
  address: string
  hostnames: string[]
  comment: string
  enabled: boolean
}

export interface HostsApi {
  load: () => Promise<HostsResult<HostsSnapshot>>
  save: (content: string, digest: string) => Promise<HostsResult<HostsSnapshot>>
  reveal: () => Promise<HostsResult<null>>
  elevate: (content: string | null, digest: string | null) => Promise<HostsResult<null>>
  clearDraft: () => Promise<HostsResult<null>>
  setDirty: (dirty: boolean) => void
}

export const hostsMaxFileSize = 1024 * 1024
export const hostsMaxHostnames = 64

const ipv4Pattern =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/
const hostnameLabelPattern = /^[\p{L}\p{N}_*-]+$/u

export function isIPv4(value: string): boolean {
  return ipv4Pattern.test(value)
}

export function isIPv6(value: string): boolean {
  if (!value.includes(':') || !/^[0-9a-fA-F:.]+$/.test(value)) return false
  const halves = value.split('::')
  if (halves.length > 2) return false
  const groups = (part: string): string[] | null => {
    if (!part) return []
    const items = part.split(':')
    const last = items[items.length - 1]
    if (last.includes('.')) {
      if (!isIPv4(last)) return null
      items.splice(items.length - 1, 1, '0', '0')
    }
    return items.every((item) => /^[0-9a-fA-F]{1,4}$/.test(item)) ? items : null
  }
  const head = groups(halves[0])
  if (!head) return false
  if (halves.length === 1) return head.length === 8
  const tail = groups(halves[1])
  if (!tail) return false
  return head.length + tail.length < 8
}

export function isIPAddress(value: string): boolean {
  return isIPv4(value) || isIPv6(value)
}

export function isHostname(value: string): boolean {
  if (!value || value.length > 253) return false
  const name = value.endsWith('.') ? value.slice(0, -1) : value
  if (!name) return false
  return name
    .split('.')
    .every((label) => label.length > 0 && label.length <= 63 && hostnameLabelPattern.test(label))
}

/** Splits user input into unique hostnames; spaces, commas and semicolons all separate names. */
export function normalizeHostnames(value: string): string[] {
  const names = value
    .split(/[\s,;]+/)
    .map((name) => name.trim())
    .filter(Boolean)
  return [...new Set(names)]
}

function parseEntryLine(raw: string, index: number): HostsEntry | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const enabled = !trimmed.startsWith('#')
  const body = enabled ? trimmed : trimmed.replace(/^#+\s*/, '')
  const commentIndex = body.indexOf('#')
  const head = (commentIndex >= 0 ? body.slice(0, commentIndex) : body).trim()
  if (!head) return null
  const parts = head.split(/\s+/)
  if (parts.length < 2) return null
  const [address, ...hostnames] = parts
  if (!isIPAddress(address) || !hostnames.length) return null
  return {
    index,
    address,
    hostnames,
    comment: commentIndex >= 0 ? body.slice(commentIndex + 1).trim() : '',
    enabled
  }
}

/**
 * Splits the file into lines without losing blank lines, indentation or line endings.
 * Only the line ending style and the trailing newline are normalised.
 */
export function parseHosts(text: string, fallbackEol: '\r\n' | '\n' = '\r\n'): HostsDocument {
  const normalized = text.replace(/^\uFEFF/, '')
  const eol: '\r\n' | '\n' = normalized.includes('\r\n')
    ? '\r\n'
    : normalized.includes('\n')
      ? '\n'
      : fallbackEol
  if (!normalized) return { lines: [], eol, trailingNewline: false }
  const lines = normalized.split(/\r\n|\n|\r/)
  const trailingNewline = lines[lines.length - 1] === ''
  if (trailingNewline) lines.pop()
  return { lines, eol, trailingNewline }
}

export function serializeHosts(document: HostsDocument): string {
  if (!document.lines.length) return ''
  return document.lines.join(document.eol) + (document.trailingNewline ? document.eol : '')
}

export function listEntries(document: HostsDocument): HostsEntry[] {
  const entries: HostsEntry[] = []
  document.lines.forEach((line, index) => {
    const entry = parseEntryLine(line, index)
    if (entry) entries.push(entry)
  })
  return entries
}

export function formatHostEntry(draft: HostsEntryDraft): string {
  const comment = draft.comment.trim()
  return `${draft.enabled ? '' : '# '}${draft.address}\t${draft.hostnames.join(' ')}${
    comment ? `\t# ${comment}` : ''
  }`
}

function withLines(document: HostsDocument, lines: string[]): HostsDocument {
  return {
    lines,
    eol: document.eol,
    trailingNewline: document.lines.length ? document.trailingNewline : true
  }
}

export function addHostEntry(document: HostsDocument, draft: HostsEntryDraft): HostsDocument {
  const lines = [...document.lines]
  let at = lines.length
  while (at > 0 && !lines[at - 1].trim()) at--
  lines.splice(at, 0, formatHostEntry(draft))
  return withLines(document, lines)
}

export function updateHostEntry(
  document: HostsDocument,
  index: number,
  draft: HostsEntryDraft
): HostsDocument {
  if (!document.lines[index]) return document
  const lines = [...document.lines]
  lines[index] = formatHostEntry(draft)
  return withLines(document, lines)
}

export function removeHostEntry(document: HostsDocument, index: number): HostsDocument {
  if (!document.lines[index]) return document
  return withLines(
    document,
    document.lines.filter((_, current) => current !== index)
  )
}

export function setHostEntryEnabled(
  document: HostsDocument,
  index: number,
  enabled: boolean
): HostsDocument {
  const raw = document.lines[index]
  const entry = raw === undefined ? null : parseEntryLine(raw, index)
  if (!entry || entry.enabled === enabled) return document
  const indent = raw.match(/^\s*/)?.[0] ?? ''
  const body = raw.trim()
  const line = enabled ? `${indent}${body.replace(/^#+\s*/, '')}` : `${indent}# ${body}`
  const lines = [...document.lines]
  lines[index] = line
  return withLines(document, lines)
}

export function validateHostsDraft(draft: {
  address: string
  hostnames: string[]
  comment: string
}): string | null {
  const address = draft.address.trim()
  if (!address) return '请输入 IP 地址。'
  if (!isIPAddress(address)) return '请输入有效的 IPv4 或 IPv6 地址。'
  if (!draft.hostnames.length) return '请至少输入一个域名。'
  if (draft.hostnames.length > hostsMaxHostnames)
    return `一条映射最多包含 ${hostsMaxHostnames} 个域名。`
  const seen = new Set<string>()
  for (const hostname of draft.hostnames) {
    if (!isHostname(hostname)) return `域名“${hostname}”格式不正确。`
    const key = hostname.toLowerCase()
    if (seen.has(key)) return `域名“${hostname}”重复了。`
    seen.add(key)
  }
  if (draft.comment.includes('\n') || draft.comment.includes('\r')) return '备注不能包含换行。'
  return null
}
