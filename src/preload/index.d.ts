import type { PortsApi } from '../shared/ports'
import type { DependencyCopyApi } from '../shared/dependencies'
import type { StartupApi } from '../shared/startup'
import type { HostsApi } from '../shared/hosts'
import type { CleanupApi } from '../shared/cleanup'

declare global {
  interface Window {
    api: PortsApi & {
      dependencies: DependencyCopyApi
      startup: StartupApi
      hosts: HostsApi
      cleanup: CleanupApi
    }
  }
}
