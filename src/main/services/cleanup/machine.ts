/// <reference types="vite/client" />

/**
 * 机器标识与备份来源凭据。
 *
 * - 硬件标识来自 Win32_ComputerSystemProduct.UUID，经严格规范化后只保存 SHA-256 摘要；
 *   不保存原始 UUID，避免把可识别信息写进备份清单。
 * - 凭据用 DPAPI（LocalMachine 作用域）保护，熵固定为 'opai.backup.credential.v1'。
 *   脚本内部使用 .NET ProtectedData，它总是以 CRYPTPROTECT_UI_FORBIDDEN 调用
 *   CryptProtectData / CryptUnprotectData，因此完全非交互、不会弹窗。
 * - 凭据只用于“同一台机器”的交叉校验，判定结果分四类：
 *   match / mismatch / unconfirmed / invalid。
 */

import { createHash } from 'node:crypto'
import type { BackupVerdict, BatchInfo } from '../../../shared/cleanup'
import { runPowerShell } from './win32'
import dpapiSource from './assets/credential-dpapi.ps1?raw'
import uuidSource from './assets/machine-uuid.ps1?raw'

/** 硬件标识摘要算法版本；摘要内容变化时必须提升。 */
export const digestVersion = 1

/** 凭据结构版本与清单格式版本。 */
export const credentialVersion = 1
export const formatVersion = 1

/** DPAPI 附加熵：把凭据绑定到本应用的这一版格式。 */
export const credentialEntropy = 'opai.backup.credential.v1'

/** 摘要前缀：避免与其它用途的 UUID 摘要混用。 */
export const uuidDigestPrefix = 'opai.uuid.v1|'

/** base64 凭据的上限（64 KiB），与 DPAPI 脚本内部的限制保持一致。 */
export const maxCredentialBytes = 64 * 1024

/** 凭据 JSON 明文上限；凭据只有几个字段，超过即视为异常。 */
const maxCredentialJsonBytes = 16 * 1024

/** 已知的占位/无效 UUID（统一大写比较）。 */
const placeholderUuids = new Set([
  '03000200-0400-0500-0006-000700080009',
  'DEFAULT STRING',
  'TO BE FILLED BY O.E.M.',
  'TO BE FILLED BY OEM',
  'NOT APPLICABLE',
  'NOT SPECIFIED',
  'SYSTEM SERIAL NUMBER',
  '0123456789',
  'NONE',
  'UNKNOWN',
  'N/A',
  'OEM'
])

const uuidPattern = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/
const digestPattern = /^[0-9A-F]{64}$/i
const batchIdPattern = /^[A-Za-z0-9._:-]+$/

/**
 * 规范化硬件 UUID：去空白、去花括号、大写、标准 8-4-4-4-12。空值、非法值、全零、全 F
 * 以及主板厂商的占位字符串都返回 null（表示“本机没有可用硬件标识”）。
 */
export function normalizeHardwareUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  const upper = trimmed.toUpperCase()
  if (placeholderUuids.has(upper)) return null
  const compact = upper.replace(/^\{/, '').replace(/\}$/, '').replace(/[\s-]/g, '')
  if (!/^[0-9A-F]{32}$/.test(compact)) return null
  if (/^0{32}$/.test(compact) || /^F{32}$/.test(compact)) return null
  const normalized = [
    compact.slice(0, 8),
    compact.slice(8, 12),
    compact.slice(12, 16),
    compact.slice(16, 20),
    compact.slice(20)
  ].join('-')
  if (!uuidPattern.test(normalized)) return null
  if (placeholderUuids.has(normalized)) return null
  return normalized
}

/** 硬件标识摘要：sha256('opai.uuid.v1|' + normalized)。入参必须是合法 UUID。 */
export function uuidDigest(normalized: string): string {
  const canonical = normalizeHardwareUuid(normalized)
  if (!canonical) throw new Error('硬件标识无效，无法计算摘要。')
  return createHash('sha256').update(`${uuidDigestPrefix}${canonical}`).digest('hex')
}

export type HardwareUuidInfo =
  | { status: 'ok'; normalized: string; digest: string; digestVersion: number }
  | { status: 'unavailable'; reason: string }

/** 读取并规范化本机硬件标识；任何失败都以 unavailable 返回，不抛出。 */
export async function readHardwareUuid(): Promise<HardwareUuidInfo> {
  if (process.platform !== 'win32') {
    return { status: 'unavailable', reason: '当前系统不提供硬件标识。' }
  }
  try {
    const data = await runPowerShell<{ uuid?: unknown }>(
      uuidSource,
      { action: 'uuid' },
      {
        timeoutMs: 20_000,
        maxBufferBytes: 256 * 1024,
        failureMessage: '无法读取硬件标识。'
      }
    )
    const raw = data?.uuid
    const normalized = normalizeHardwareUuid(raw)
    if (!normalized) {
      return {
        status: 'unavailable',
        reason:
          typeof raw === 'string' && raw.trim()
            ? '硬件标识为空或为占位值，无法用于校验。'
            : '系统未提供硬件标识。'
      }
    }
    return { status: 'ok', normalized, digest: uuidDigest(normalized), digestVersion }
  } catch (error) {
    return {
      status: 'unavailable',
      reason: error instanceof Error ? error.message : '无法读取硬件标识。'
    }
  }
}

export interface CredentialHardwareUuidPresent {
  status: 'ok'
  digest: string
  digestVersion: number
}

export interface CredentialHardwareUuidMissing {
  status: 'unavailable'
  reason: string
}

export type CredentialHardwareUuid = CredentialHardwareUuidPresent | CredentialHardwareUuidMissing

export interface CredentialPayload {
  app: 'opai'
  kind: 'backup-source'
  credentialVersion: 1
  formatVersion: 1
  batchId: string
  manifestSha256: string
  createdAt: string
  hardwareUuid: CredentialHardwareUuid
}

export type CredentialValidation =
  | { ok: true; payload: CredentialPayload }
  | { ok: false; status: 'invalid' | 'unsupported'; reason: string }

function invalid(reason: string): CredentialValidation {
  return { ok: false, status: 'invalid', reason }
}

/** 严格校验凭据字段；版本不认识时报 unsupported（调用方据此给出 unconfirmed）。 */
export function validateCredentialPayload(value: unknown): CredentialValidation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return invalid('凭据内容不是对象。')
  }
  const record = value as Record<string, unknown>

  const version = record.credentialVersion
  if (typeof version !== 'number' || !Number.isInteger(version)) {
    return invalid('凭据版本字段无效。')
  }
  if (version !== credentialVersion) {
    return {
      ok: false,
      status: 'unsupported',
      reason: `凭据版本 ${version} 不受支持（当前支持 ${credentialVersion}）。`
    }
  }
  const format = record.formatVersion
  if (typeof format !== 'number' || !Number.isInteger(format)) {
    return invalid('清单格式版本字段无效。')
  }
  if (format !== formatVersion) {
    return {
      ok: false,
      status: 'unsupported',
      reason: `清单格式版本 ${format} 不受支持（当前支持 ${formatVersion}）。`
    }
  }
  if (record.app !== 'opai') return invalid('凭据的应用标识不符。')
  if (record.kind !== 'backup-source') return invalid('凭据的用途标识不符。')

  const batchId = record.batchId
  if (
    typeof batchId !== 'string' ||
    !batchId.trim() ||
    batchId.length > 128 ||
    !batchIdPattern.test(batchId)
  ) {
    return invalid('凭据中的批次标识无效。')
  }
  const manifestSha256 = record.manifestSha256
  if (typeof manifestSha256 !== 'string' || !digestPattern.test(manifestSha256)) {
    return invalid('凭据中的清单摘要无效。')
  }
  const createdAt = record.createdAt
  if (typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt))) {
    return invalid('凭据中的创建时间无效。')
  }

  const hardware = record.hardwareUuid
  if (!hardware || typeof hardware !== 'object' || Array.isArray(hardware)) {
    return invalid('凭据中的硬件标识字段无效。')
  }
  const hardwareRecord = hardware as Record<string, unknown>
  if (hardwareRecord.status === 'ok') {
    const digest = hardwareRecord.digest
    if (typeof digest !== 'string' || !digestPattern.test(digest)) {
      return invalid('凭据中的硬件标识摘要无效。')
    }
    const digestVersionValue = hardwareRecord.digestVersion
    if (
      typeof digestVersionValue !== 'number' ||
      !Number.isInteger(digestVersionValue) ||
      digestVersionValue <= 0
    ) {
      return invalid('凭据中的硬件标识摘要版本无效。')
    }
    return {
      ok: true,
      payload: {
        app: 'opai',
        kind: 'backup-source',
        credentialVersion: 1,
        formatVersion: 1,
        batchId,
        manifestSha256: manifestSha256.toLowerCase(),
        createdAt,
        hardwareUuid: {
          status: 'ok',
          digest: digest.toLowerCase(),
          digestVersion: digestVersionValue
        }
      }
    }
  }
  if (hardwareRecord.status === 'unavailable') {
    const reason = hardwareRecord.reason
    if (typeof reason !== 'string' || !reason.trim()) {
      return invalid('凭据中的硬件标识说明无效。')
    }
    return {
      ok: true,
      payload: {
        app: 'opai',
        kind: 'backup-source',
        credentialVersion: 1,
        formatVersion: 1,
        batchId,
        manifestSha256: manifestSha256.toLowerCase(),
        createdAt,
        hardwareUuid: { status: 'unavailable', reason }
      }
    }
  }
  return invalid('凭据中的硬件标识状态无效。')
}

export interface BuildCredentialOptions {
  batchId: string
  manifestSha256: string
  createdAt?: string
  hardwareUuid?: HardwareUuidInfo | CredentialHardwareUuid
}

/** 构造凭据负载；字段不合法时直接抛出，避免把坏数据写进备份。 */
export function buildCredentialPayload(options: BuildCredentialOptions): CredentialPayload {
  const hardware = options.hardwareUuid
  let record: CredentialHardwareUuid
  if (!hardware) {
    record = { status: 'unavailable', reason: '生成凭据时未读取硬件标识。' }
  } else if (hardware.status === 'ok' && 'normalized' in hardware) {
    const normalized = normalizeHardwareUuid(hardware.normalized)
    if (!normalized) throw new Error('硬件标识无效，无法生成凭据。')
    record = {
      status: 'ok',
      digest: uuidDigest(normalized),
      digestVersion: hardware.digestVersion
    }
  } else if (hardware.status === 'ok') {
    record = { status: 'ok', digest: hardware.digest, digestVersion: hardware.digestVersion }
  } else {
    record = { status: 'unavailable', reason: hardware.reason }
  }
  const candidate: CredentialPayload = {
    app: 'opai',
    kind: 'backup-source',
    credentialVersion: 1,
    formatVersion: 1,
    batchId: options.batchId,
    manifestSha256: options.manifestSha256.toLowerCase(),
    createdAt: options.createdAt ?? new Date().toISOString(),
    hardwareUuid: record
  }
  const validation = validateCredentialPayload(candidate)
  if (!validation.ok) throw new Error(validation.reason)
  return validation.payload
}

/** DPAPI 保护/解保护的抽象，测试可以注入假实现。 */
export interface CredentialProtector {
  protect: (plaintext: string, entropy: string) => Promise<string>
  unprotect: (ciphertext: string, entropy: string) => Promise<string>
}

function readDpapiValue(data: { value?: unknown } | null): string {
  const value = data && typeof data.value === 'string' ? data.value.trim() : ''
  if (!value) throw new Error('DPAPI 未返回数据。')
  if (Buffer.byteLength(value, 'utf8') > maxCredentialBytes) throw new Error('DPAPI 数据超出限制。')
  return value
}

/** 默认的 DPAPI 保护器（LocalMachine 作用域、固定熵、禁用 UI）。 */
export const dpapiProtector: CredentialProtector = {
  async protect(plaintext: string, entropy: string): Promise<string> {
    const data = await runPowerShell<{ value?: unknown }>(
      dpapiSource,
      {
        action: 'protect',
        data: Buffer.from(plaintext, 'utf8').toString('base64'),
        entropy: Buffer.from(entropy, 'utf8').toString('base64')
      },
      {
        timeoutMs: 30_000,
        maxBufferBytes: 256 * 1024,
        failureMessage: '无法用 DPAPI 保护凭据。',
        errorMessages: {
          DPAPI_UNAVAILABLE: '当前系统不支持 DPAPI，无法保护凭据。',
          DPAPI_FAILED: 'DPAPI 保护凭据失败。',
          DATA_TOO_LARGE: '凭据数据超出限制。',
          INVALID_DATA: '凭据数据无效。',
          INVALID_REQUEST: 'DPAPI 请求无效。'
        }
      }
    )
    return readDpapiValue(data)
  },
  async unprotect(ciphertext: string, entropy: string): Promise<string> {
    const data = await runPowerShell<{ value?: unknown }>(
      dpapiSource,
      {
        action: 'unprotect',
        data: ciphertext,
        entropy: Buffer.from(entropy, 'utf8').toString('base64')
      },
      {
        timeoutMs: 30_000,
        maxBufferBytes: 256 * 1024,
        failureMessage: '无法用 DPAPI 解密凭据。',
        errorMessages: {
          DPAPI_UNAVAILABLE: '当前系统不支持 DPAPI，无法解密凭据。',
          DPAPI_FAILED: 'DPAPI 解密凭据失败。',
          DATA_TOO_LARGE: '凭据数据超出限制。',
          INVALID_DATA: '凭据数据无效。',
          INVALID_REQUEST: 'DPAPI 请求无效。'
        }
      }
    )
    return Buffer.from(readDpapiValue(data), 'base64').toString('utf8')
  }
}

/** 用 DPAPI（默认）保护凭据，输出可直接写入 ZIP 的 base64 字符串。 */
export async function encodeCredential(
  payload: CredentialPayload,
  protector: CredentialProtector = dpapiProtector
): Promise<string> {
  const validation = validateCredentialPayload(payload)
  if (!validation.ok) throw new Error(validation.reason)
  const json = JSON.stringify(validation.payload)
  if (Buffer.byteLength(json, 'utf8') > maxCredentialJsonBytes) {
    throw new Error('凭据内容超出限制。')
  }
  const encoded = await protector.protect(json, credentialEntropy)
  const value = typeof encoded === 'string' ? encoded.trim() : ''
  if (!value) throw new Error('DPAPI 未返回凭据数据。')
  if (Buffer.byteLength(value, 'utf8') > maxCredentialBytes) throw new Error('凭据数据超出限制。')
  return value
}

export type CredentialDecode =
  | { status: 'ok'; payload: CredentialPayload }
  | { status: 'missing'; reason: string }
  | { status: 'unreadable'; reason: string }
  | { status: 'unsupported'; reason: string }
  | { status: 'invalid'; reason: string }

/** 解密并校验凭据；任何失败都以状态返回（不抛出），便于给出四类判定。 */
export async function decodeCredential(
  value: unknown,
  protector: CredentialProtector = dpapiProtector
): Promise<CredentialDecode> {
  if (typeof value !== 'string' || !value.trim()) {
    return { status: 'missing', reason: '备份中没有来源凭据。' }
  }
  const encoded = value.trim()
  if (Buffer.byteLength(encoded, 'utf8') > maxCredentialBytes) {
    return { status: 'invalid', reason: '凭据数据超出大小限制。' }
  }
  let plaintext: string
  try {
    plaintext = await protector.unprotect(encoded, credentialEntropy)
  } catch {
    return {
      status: 'unreadable',
      reason: '无法解密来源凭据：它可能由其它机器或其它系统的 DPAPI 生成。'
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(plaintext)
  } catch {
    return { status: 'invalid', reason: '凭据内容不是有效的 JSON。' }
  }
  const validation = validateCredentialPayload(parsed)
  if (!validation.ok) return { status: validation.status, reason: validation.reason }
  return { status: 'ok', payload: validation.payload }
}

/** 把凭据解析状态映射成清单里展示的 credential 字段。 */
export function credentialStatus(status: CredentialDecode): BatchInfo['credential'] {
  if (status.status === 'ok') return 'valid'
  if (status.status === 'missing') return 'missing'
  if (status.status === 'unsupported') return 'unsupported'
  return 'invalid'
}

export interface CredentialExpectation {
  batchId: string
  manifestSha256: string
}

export interface CredentialCheck {
  verdict: BackupVerdict
  reason: string
  hardwareCrossCheck: 'matched' | 'missing' | 'mismatch'
}

function resolveCredential(input: unknown): CredentialDecode {
  if (input === null || input === undefined) {
    return { status: 'missing', reason: '备份中没有来源凭据。' }
  }
  if (typeof input === 'object' && !Array.isArray(input)) {
    const record = input as Record<string, unknown>
    const status = record.status
    if (
      (status === 'missing' ||
        status === 'unreadable' ||
        status === 'unsupported' ||
        status === 'invalid') &&
      typeof record.reason === 'string'
    ) {
      return input as CredentialDecode
    }
    if (status === 'ok' && record.payload && typeof record.payload === 'object') {
      const validation = validateCredentialPayload(record.payload)
      if (!validation.ok) return { status: validation.status, reason: validation.reason }
      return { status: 'ok', payload: validation.payload }
    }
  }
  const validation = validateCredentialPayload(input)
  if (!validation.ok) return { status: validation.status, reason: validation.reason }
  return { status: 'ok', payload: validation.payload }
}

/**
 * 判定备份来源与当前机器/当前批次是否一致：
 * - 凭据缺失、无法解密、版本不支持 → unconfirmed（无法判断，不代表不可信）
 * - 字段类型、应用标识、批次或清单摘要不符 → invalid（凭据不可信）
 * - 双方都有有效硬件标识且不同 → mismatch
 * - 其余情况 → match；任一方没有硬件标识时 hardwareCrossCheck = 'missing'
 */
export function checkBatchCredential(
  input: unknown,
  expectation: CredentialExpectation,
  localUuid: HardwareUuidInfo | null
): CredentialCheck {
  const decoded = resolveCredential(input)
  if (decoded.status === 'missing') {
    return { verdict: 'unconfirmed', reason: decoded.reason, hardwareCrossCheck: 'missing' }
  }
  if (decoded.status === 'unreadable') {
    return { verdict: 'unconfirmed', reason: decoded.reason, hardwareCrossCheck: 'missing' }
  }
  if (decoded.status === 'unsupported') {
    return { verdict: 'unconfirmed', reason: decoded.reason, hardwareCrossCheck: 'missing' }
  }
  if (decoded.status === 'invalid') {
    return { verdict: 'invalid', reason: decoded.reason, hardwareCrossCheck: 'missing' }
  }

  const payload = decoded.payload
  const batchId = typeof expectation?.batchId === 'string' ? expectation.batchId : ''
  if (!batchId.trim()) {
    return { verdict: 'invalid', reason: '缺少用于比对的批次标识。', hardwareCrossCheck: 'missing' }
  }
  if (payload.batchId !== batchId) {
    return {
      verdict: 'invalid',
      reason: '凭据中的批次标识与本批次不符。',
      hardwareCrossCheck: 'missing'
    }
  }
  const manifest = typeof expectation.manifestSha256 === 'string' ? expectation.manifestSha256 : ''
  if (!digestPattern.test(manifest)) {
    return { verdict: 'invalid', reason: '缺少用于比对的清单摘要。', hardwareCrossCheck: 'missing' }
  }
  if (payload.manifestSha256.toLowerCase() !== manifest.toLowerCase()) {
    return {
      verdict: 'invalid',
      reason: '凭据中的清单摘要与本批次不符。',
      hardwareCrossCheck: 'missing'
    }
  }

  const stored = payload.hardwareUuid
  if (!localUuid || localUuid.status !== 'ok') {
    return {
      verdict: 'match',
      reason: '本机没有可用的硬件标识，未能完成硬件交叉校验。',
      hardwareCrossCheck: 'missing'
    }
  }
  if (stored.status !== 'ok') {
    return {
      verdict: 'match',
      reason: '备份没有记录硬件标识，未能完成硬件交叉校验。',
      hardwareCrossCheck: 'missing'
    }
  }
  if (stored.digestVersion !== localUuid.digestVersion) {
    return {
      verdict: 'match',
      reason: '硬件标识摘要版本不同，未能完成硬件交叉校验。',
      hardwareCrossCheck: 'missing'
    }
  }
  if (stored.digest.toLowerCase() !== localUuid.digest.toLowerCase()) {
    return {
      verdict: 'mismatch',
      reason: '备份来自另一台机器：硬件标识与本机不一致。',
      hardwareCrossCheck: 'mismatch'
    }
  }
  return {
    verdict: 'match',
    reason: '备份来源凭据与本机、本批次一致。',
    hardwareCrossCheck: 'matched'
  }
}
