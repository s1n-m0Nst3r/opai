import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { join, basename, isAbsolute } from 'node:path'
import type { CopyConfiguration, CopyPreferences } from '../../shared/dependencies'
import { validateConfiguration } from './dependency-copy'
import { findExecutable } from './offline-build'

export function repositoryFromSettings(
  xml: string,
  userHome: string,
  environment: NodeJS.ProcessEnv
): string | null {
  const content = xml.replace(/<!--[\s\S]*?-->/g, '')
  const value = content
    .match(/<(?:\w+:)?localRepository\s*>([\s\S]*?)<\/(?:\w+:)?localRepository\s*>/)?.[1]
    ?.trim()
  if (!value) return null
  const expanded = value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\$\{user\.home\}/g, () => userHome)
    .replace(/\$\{env\.([^}]+)\}/g, (original, key: string) => environment[key] ?? original)
  return expanded.includes('${') || !isAbsolute(expanded) ? null : expanded
}

export class CopyPreferencesStore {
  private queue: Promise<unknown> = Promise.resolve()
  constructor(private readonly directory: string) {}
  private get file(): string {
    return join(this.directory, 'dependency-copy.json')
  }
  async load(): Promise<CopyPreferences> {
    let configurations: CopyConfiguration[] = []
    try {
      const value: unknown = JSON.parse(await fs.readFile(this.file, 'utf8'))
      if (!Array.isArray(value)) throw new Error('invalid-config')
      configurations = value.map(validateConfiguration)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw new Error('依赖复制配置无法读取，请检查配置文件：' + this.file)
    }
    let defaultRepository = join(homedir(), '.m2', 'repository')
    const mavenHome = process.env.MAVEN_HOME || process.env.M2_HOME
    for (const path of [
      ...(mavenHome ? [join(mavenHome, 'conf', 'settings.xml')] : []),
      join(homedir(), '.m2', 'settings.xml')
    ]) {
      try {
        defaultRepository =
          repositoryFromSettings(await fs.readFile(path, 'utf8'), homedir(), process.env) ??
          defaultRepository
      } catch {
        /* The repository field remains editable if settings cannot be read. */
      }
    }
    const defaultMavenSettings = join(homedir(), '.m2', 'settings.xml')
    return {
      configurations,
      defaultRepository,
      defaultNpm: await findExecutable(process.platform === 'win32' ? 'npm.cmd' : 'npm'),
      defaultMaven: await findExecutable(process.platform === 'win32' ? 'mvn.cmd' : 'mvn'),
      defaultMavenSettings: await fs
        .stat(defaultMavenSettings)
        .then(() => defaultMavenSettings)
        .catch(() => '')
    }
  }
  save(input: unknown): Promise<CopyConfiguration[]> {
    return this.change(async (configurations) => {
      const value = validateConfiguration(input)
      value.id ||= randomUUID()
      value.name ||= basename(value.projectDirectory)
      const index = configurations.findIndex((item) => item.id === value.id)
      if (index < 0) configurations.push(value)
      else configurations[index] = value
      return configurations
    })
  }
  remove(id: unknown): Promise<CopyConfiguration[]> {
    if (typeof id !== 'string') return Promise.reject(new Error('无效的配置。'))
    return this.change(async (configurations) => configurations.filter((item) => item.id !== id))
  }
  private change(
    update: (configurations: CopyConfiguration[]) => Promise<CopyConfiguration[]>
  ): Promise<CopyConfiguration[]> {
    const operation = this.queue.then(async () => {
      const { configurations } = await this.load()
      const updated = await update(configurations)
      await fs.mkdir(this.directory, { recursive: true })
      const temporary = join(this.directory, `dependency-copy-${randomUUID()}.tmp`)
      try {
        await fs.writeFile(temporary, JSON.stringify(updated, null, 2), 'utf8')
        await fs.rename(temporary, this.file)
      } finally {
        await fs.rm(temporary, { force: true })
      }
      return updated
    })
    this.queue = operation.catch(() => {})
    return operation
  }
}
