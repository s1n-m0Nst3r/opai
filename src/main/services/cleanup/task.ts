import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import type {
  CleanupTaskKind,
  CleanupTaskResult,
  MemorySample,
  ResultStatus,
  TaskPhase,
  TaskProgress
} from '../../../shared/cleanup'
import { cleanupLimits } from '../../../shared/cleanup'
import { JsonlWriter } from './jsonl'

export interface ResultRecord {
  p: string
  s: ResultStatus
  r: string | null
  z: string | null
  b: string | null
  l: string[] | null
}

/** 工作进程侧的任务上下文：进度合并、结果落盘、取消和内存采样。 */
export class TaskContext {
  readonly controller = new AbortController()
  readonly startedAt = new Date().toISOString()
  private phase: TaskPhase = 'preparing'
  private files = 0
  private bytes = 0
  private doneFiles = 0
  private doneBytes = 0
  private ok = 0
  private skipped = 0
  private failed = 0
  private current = ''
  private message = ''
  private lastReport = 0
  private readonly results: JsonlWriter
  private peakRss = 0
  private peakHeap = 0
  private privateBytes = 0
  private peakPrivate = 0
  memoryAborted = false

  constructor(
    readonly taskId: string,
    readonly kind: CleanupTaskKind,
    readonly directory: string,
    private readonly report: (progress: TaskProgress) => void,
    private readonly budgetBytes: number
  ) {
    this.results = new JsonlWriter(join(directory, 'results.jsonl'))
  }

  get signal(): AbortSignal {
    return this.controller.signal
  }

  get resultPath(): string {
    return join(this.directory, 'results.jsonl')
  }

  setTotals(files: number, bytes: number): void {
    this.files = files
    this.bytes = bytes
  }

  setPhase(phase: TaskPhase, message = ''): void {
    this.phase = phase
    this.message = message
    this.publish(true)
  }

  setCurrent(path: string): void {
    this.current = path
  }

  advance(size: number, status: ResultStatus, reason: string | null = null): void {
    this.doneFiles++
    this.doneBytes += size
    if (status === 'ok') this.ok++
    else if (status === 'skipped') this.skipped++
    else this.failed++
    if (reason) this.message = reason
  }

  /** 只推进已处理字节，成功/跳过/失败在最终结果阶段统计。 */
  markProgress(size: number): void {
    this.doneFiles++
    this.doneBytes += size
  }

  async record(record: ResultRecord): Promise<void> {
    await this.results.write(record)
  }

  check(): void {
    if (this.memoryAborted)
      throw Object.assign(new Error('内存预算不足，任务已安全终止。'), { code: 'RESOURCE' })
    if (this.controller.signal.aborted)
      throw Object.assign(new Error('操作已取消。'), { code: 'CANCELLED' })
  }

  updatePrivateBytes(value: number): void {
    this.privateBytes = value
    this.peakPrivate = Math.max(this.peakPrivate, value)
    if (value > this.budgetBytes) this.memoryAborted = true
  }

  private sample(): MemorySample {
    const usage = process.memoryUsage()
    this.peakRss = Math.max(this.peakRss, usage.rss)
    this.peakHeap = Math.max(this.peakHeap, usage.heapUsed)
    return {
      rss: usage.rss,
      heapUsed: usage.heapUsed,
      heapTotal: usage.heapTotal,
      external: usage.external,
      arrayBuffers: usage.arrayBuffers,
      privateBytes: this.privateBytes,
      peakPrivateBytes: this.peakPrivate,
      peakRss: this.peakRss,
      budgetBytes: this.budgetBytes
    }
  }

  publish(force = false): void {
    const now = Date.now()
    if (!force && now - this.lastReport < cleanupLimits.progressIntervalMs) return
    this.lastReport = now
    this.report({
      taskId: this.taskId,
      kind: this.kind,
      phase: this.phase,
      files: this.files,
      bytes: this.bytes,
      doneFiles: this.doneFiles,
      doneBytes: this.doneBytes,
      ok: this.ok,
      skipped: this.skipped,
      failed: this.failed,
      current: this.current,
      message: this.message,
      memory: this.sample(),
      startedAt: this.startedAt
    })
  }

  progress(): TaskProgress {
    return {
      taskId: this.taskId,
      kind: this.kind,
      phase: this.phase,
      files: this.files,
      bytes: this.bytes,
      doneFiles: this.doneFiles,
      doneBytes: this.doneBytes,
      ok: this.ok,
      skipped: this.skipped,
      failed: this.failed,
      current: this.current,
      message: this.message,
      memory: this.sample(),
      startedAt: this.startedAt
    }
  }

  async finish(phase: TaskPhase, error: string | null = null): Promise<CleanupTaskResult> {
    this.phase = phase
    this.publish(true)
    await this.results.close()
    const result: CleanupTaskResult = {
      taskId: this.taskId,
      phase,
      ok: this.ok,
      skipped: this.skipped,
      failed: this.failed,
      bytes: this.doneBytes,
      durationMs: Date.now() - Date.parse(this.startedAt),
      zipPath: null,
      outputPath: null,
      error,
      cancelled: phase === 'cancelled',
      resource: phase === 'resource',
      logPath: this.resultPath
    }
    await this.saveResult(result)
    return result
  }

  async saveResult(result: CleanupTaskResult): Promise<void> {
    await fs.writeFile(join(this.directory, 'result.json'), JSON.stringify(result), 'utf8')
  }
}
