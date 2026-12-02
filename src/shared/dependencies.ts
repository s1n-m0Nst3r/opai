import type { Result } from './ports'

export interface CopyConfiguration {
  id: string
  name: string
  kind: 'frontend' | 'maven'
  projectDirectory: string
  targetDirectory: string
  repositoryDirectory: string
  compilerExecutable: string
  buildScript: string
  mavenSettings: string
}

export interface CopyPreferences {
  configurations: CopyConfiguration[]
  defaultRepository: string
  defaultNpm: string
  defaultMaven: string
  defaultMavenSettings: string
}

export interface CopyPreview {
  id: string
  kind: CopyConfiguration['kind']
  source: string
  destination: string
  files: number
  directories: number
  links: number
  bytes: number
  replacesExisting: boolean
  command: string
}

export type CopyPhase =
  | 'idle'
  | 'analyzing'
  | 'ready'
  | 'copying'
  | 'validating'
  | 'committing'
  | 'completed'
  | 'cancelled'
  | 'failed'

export interface CopyProgress {
  phase: CopyPhase
  configurationId: string
  files: number
  copiedFiles: number
  bytes: number
  copiedBytes: number
  links: number
  currentFile: string
  destination: string
  backupDirectory: string | null
  error: string | null
  log: string
  command: string
}

export interface DependencyCopyApi {
  load: () => Promise<Result<CopyPreferences>>
  save: (configuration: CopyConfiguration) => Promise<Result<CopyConfiguration[]>>
  remove: (id: string) => Promise<Result<CopyConfiguration[]>>
  browse: (initialDirectory: string, mode?: 'directory' | 'file') => Promise<Result<string | null>>
  analyze: (configuration: CopyConfiguration) => Promise<Result<CopyPreview>>
  start: (previewId: string) => Promise<Result<CopyProgress>>
  cancel: () => Promise<Result<boolean>>
  state: () => Promise<Result<CopyProgress>>
  onProgress: (listener: (progress: CopyProgress) => void) => () => void
  openDirectory: (directory: string) => Promise<Result<null>>
}
