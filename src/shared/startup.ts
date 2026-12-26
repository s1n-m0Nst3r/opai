import type { Result } from './ports'

export type StartupSource = 'run' | 'folder' | 'runOnce' | 'task'
export type StartupScope = 'user' | 'machine' | 'unknown'
export type StartupStatus = 'enabled' | 'disabled' | 'unknown'
export type StartupCopyField = 'command' | 'location'

export interface StartupEntry {
  id: string
  name: string
  displayName?: string | null
  description?: string | null
  source: StartupSource
  scope: StartupScope
  command: string
  location: string
  targetPath: string | null
  status: StartupStatus
  canToggle: boolean
  reason: string | null
  trigger: string | null
}

export interface StartupSnapshot {
  entries: StartupEntry[]
  warnings: string[]
}

export type StartupServiceStartType =
  'automatic' | 'delayedAutomatic' | 'manual' | 'disabled' | 'unknown'
export type StartupServiceState =
  'running' | 'stopped' | 'paused' | 'starting' | 'stopping' | 'pausing' | 'resuming' | 'unknown'

export interface StartupServiceEntry extends Pick<
  StartupEntry,
  'id' | 'name' | 'command' | 'location' | 'targetPath'
> {
  source: 'service'
  displayName: string
  description: string | null
  startType: StartupServiceStartType
  state: StartupServiceState
}

export interface StartupServicesSnapshot {
  entries: StartupServiceEntry[]
  warnings: string[]
}

export interface StartupApi {
  scan: () => Promise<Result<StartupSnapshot>>
  services: () => Promise<Result<StartupServicesSnapshot>>
  icon: (id: string) => Promise<Result<string | null>>
  setEnabled: (id: string, enabled: boolean) => Promise<Result<StartupSnapshot>>
  reveal: (id: string) => Promise<Result<null>>
  copy: (id: string, field: StartupCopyField) => Promise<Result<null>>
}

/** Internal boundary between the Windows adapter and service; never sent directly to UI. */
export type RegistryValue = { kind: string; value: string }
export type RunReference = {
  scope: 'user' | 'machine'
  view: 'default' | '32' | '64'
  name: string
}
export type ApprovalReference = RunReference & { source: 'run' | 'folder' }
export type TaskReference = { path: string; enabled: boolean; fingerprint: string }

export interface StartupPlatformEntry {
  name: string
  displayName?: string | null
  description?: string | null
  source: StartupSource
  scope: StartupScope
  command: string
  location: string
  targetPath: string | null
  trigger: string | null
  status: StartupStatus
  run: (RunReference & { value: RegistryValue }) | null
  approval: { ref: ApprovalReference; readable: boolean; value: RegistryValue | null } | null
  file: { directory: string; path: string } | null
  task?: TaskReference & { reason: string | null }
}

export interface StartupPlatformScan {
  entries: StartupPlatformEntry[]
  warnings: string[]
  modern: boolean
  folders: { user: string | null; machine: string | null }
  incomplete?: string[]
}

export interface StartupPlatform {
  scan: () => Promise<StartupPlatformScan>
  setApproval: (
    ref: ApprovalReference,
    expected: RegistryValue | null,
    value: RegistryValue,
    expectedRun?: RegistryValue
  ) => Promise<void>
  deleteApproval: (
    ref: ApprovalReference,
    expected: RegistryValue,
    expectedRun?: RegistryValue
  ) => Promise<void>
  deleteRun: (ref: RunReference, expected: RegistryValue) => Promise<void>
  restoreRun: (ref: RunReference, value: RegistryValue) => Promise<void>
  setTaskEnabled: (ref: TaskReference, enabled: boolean) => Promise<void>
}
