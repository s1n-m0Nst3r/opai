export interface PortConnection {
  id: string
  protocol: 'TCP' | 'TCP6' | 'UDP' | 'UDP6'
  port: number
  localAddress: string
  remoteAddress: string | null
  state: string
  pid: number
  processName: string
  canTerminate: boolean
  terminationBlockedReason: string | null
}

export interface PortSnapshot {
  connections: PortConnection[]
  scannedAt: string
  warning: string | null
}

export type Result<T> = { ok: true; data: T } | { ok: false; error: string }

export interface PortsApi {
  scan: () => Promise<Result<PortSnapshot>>
  terminate: (connectionId: string) => Promise<Result<null>>
}
