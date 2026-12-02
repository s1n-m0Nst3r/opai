import type { PortConnection } from '../../shared/ports'

export function parseTasklist(output: string): Map<number, string> {
  const names = new Map<number, string>()
  for (const line of output.split(/\r?\n/)) {
    const fields = [...line.matchAll(/"((?:[^"]|"")*)"/g)].map((match) =>
      match[1].replace(/""/g, '"')
    )
    if (fields.length >= 2 && /^\d+$/.test(fields[1])) {
      names.set(Number(fields[1]), fields[0])
    }
  }
  return names
}

export function parseNetstat(output: string, names = new Map<number, string>()): PortConnection[] {
  const connections: PortConnection[] = []
  const duplicates = new Map<string, number>()

  for (const line of output.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/)
    const protocol = fields[0]?.toUpperCase()
    if (protocol !== 'TCP' && protocol !== 'UDP') continue
    const tcp = protocol === 'TCP'
    if (fields.length !== (tcp ? 5 : 4)) continue

    const [, localAddress, remote] = fields
    const portMatch = localAddress.match(/:(\d+)$/)
    const pidText = fields[tcp ? 4 : 3]
    if (!portMatch || !/^\d+$/.test(pidText)) continue
    const port = Number(portMatch[1])
    if (port < 1 || port > 65535) continue

    const pid = Number(pidText)
    const state = tcp ? fields[3].toUpperCase() : 'BOUND'
    const family = localAddress.startsWith('[') ? `${protocol}6` : protocol
    const key = `${family}|${localAddress}|${remote}|${state}|${pid}`
    const occurrence = duplicates.get(key) ?? 0
    duplicates.set(key, occurrence + 1)

    connections.push({
      id: `${key}|${occurrence}`,
      protocol: family as PortConnection['protocol'],
      port,
      localAddress,
      remoteAddress: ['*:*', '0.0.0.0:0', '[::]:0'].includes(remote) ? null : remote,
      state,
      pid,
      processName: names.get(pid) ?? (pid === 0 ? 'System Idle Process' : '未知进程'),
      canTerminate: pid > 4,
      terminationBlockedReason: pid > 4 ? null : '系统进程，无法结束'
    })
  }

  return connections.sort(
    (left, right) =>
      left.port - right.port ||
      left.protocol.localeCompare(right.protocol) ||
      left.pid - right.pid ||
      left.localAddress.localeCompare(right.localAddress)
  )
}
