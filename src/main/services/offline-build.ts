import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { CopyConfiguration } from '../../shared/dependencies'

export async function findExecutable(name: string): Promise<string> {
  for (const directory of (process.env.PATH ?? '').split(
    process.platform === 'win32' ? ';' : ':'
  )) {
    const executable = join(directory.replace(/^"|"$/g, ''), name)
    try {
      if ((await fs.stat(executable)).isFile()) return executable
    } catch {
      /* Continue searching PATH. */
    }
  }
  return ''
}

export function buildDescription(configuration: CopyConfiguration): string {
  return configuration.kind === 'frontend'
    ? `npm --offline run ${configuration.buildScript}`
    : 'mvn -B -o -s <复制出的设置文件> -Dmaven.repo.local=<复制出的仓库> install'
}

// Only Maven repository/profile configuration is exported; authentication is never needed offline.
export function offlineSettings(xml: string): string {
  const clean = xml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(
      /<(?:\w+:)?(?:servers|proxies)\b[^>]*>[\s\S]*?<\/(?:\w+:)?(?:servers|proxies)\s*>/g,
      ''
    )
    .replace(
      /<(?:\w+:)?(?:username|password|passphrase)\b[^>]*>[\s\S]*?<\/(?:\w+:)?(?:username|password|passphrase)\s*>/g,
      ''
    )
  const sections = ['mirrors', 'profiles', 'activeProfiles', 'pluginGroups']
    .map((tag) => clean.match(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`))?.[0] ?? '')
    .join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<settings xmlns="http://maven.apache.org/SETTINGS/1.0.0"><offline>true</offline>\n${sections}\n</settings>\n`
}

function within(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path))
}

export async function prepareBuildWorkspace(
  project: string,
  workspace: string,
  excluded: string[],
  cancelled: () => boolean
): Promise<void> {
  const projectRoot = await fs.realpath(project)
  const ignored = new Set(['.git', 'node_modules', 'target', 'dist'])
  const copy = async (source: string, target: string, ancestors: Set<string>): Promise<void> => {
    if (cancelled()) throw new Error('已取消')
    const real = await fs.realpath(source)
    if (excluded.some((path) => within(path, real))) return
    const stat = await fs.stat(real)
    if (stat.isDirectory()) {
      if (ancestors.has(real)) throw new Error(`项目文件中存在循环目录链接：${source}`)
      await fs.mkdir(target, { recursive: true })
      const branch = new Set(ancestors).add(real)
      for (const item of await fs.readdir(real, { withFileTypes: true })) {
        if (
          ignored.has(item.name) ||
          item.name.startsWith('.opai-copy-') ||
          item.name.startsWith('.opai-backup-')
        )
          continue
        await copy(join(real, item.name), join(target, item.name), branch)
      }
    } else if (stat.isFile()) await fs.copyFile(real, target)
    else throw new Error(`无法复制项目特殊文件：${source}`)
  }
  await copy(projectRoot, workspace, new Set())
}

export interface BuildExecution {
  cancel: () => void
  completion: Promise<void>
}

export async function launchOfflineBuild(
  configuration: CopyConfiguration,
  workspace: string,
  dependencies: string,
  output: (chunk: string) => void
): Promise<BuildExecution> {
  const executable = await fs.realpath(configuration.compilerExecutable)
  if (!(await fs.stat(executable)).isFile()) throw new Error('构建工具不是可执行文件。')
  const environment = { ...process.env }
  delete environment.MAVEN_ARGS
  delete environment.ELECTRON_RUN_AS_NODE
  delete environment.NODE_PATH
  environment.npm_config_offline = 'true'
  environment.npm_config_audit = 'false'
  environment.npm_config_fund = 'false'
  environment.npm_config_cache = join(workspace, '.opai-npm-cache')
  environment.OPAI_BUILD_EXECUTABLE = executable
  environment.OPAI_BUILD_SCRIPT = configuration.buildScript
  environment.OPAI_BUILD_REPOSITORY = dependencies
  environment.OPAI_BUILD_SETTINGS = join(dependencies, '.opai', 'settings-offline.xml')
  let args: string[]
  let program: string
  if (configuration.kind === 'maven') {
    let settings = ''
    if (configuration.mavenSettings)
      settings = await fs.readFile(configuration.mavenSettings, 'utf8')
    await fs.mkdir(join(dependencies, '.opai'), { recursive: true })
    await fs.writeFile(environment.OPAI_BUILD_SETTINGS, offlineSettings(settings), 'utf8')
    try {
      const mavenConfig = await fs.readFile(join(workspace, '.mvn', 'maven.config'), 'utf8')
      if (
        /maven\.repo\.local|(?:^|\s)(?:-s|--settings|-fn|--fail-never)(?:\s|=|$)/m.test(mavenConfig)
      )
        throw new Error(
          '.mvn/maven.config 指定了其他仓库或设置文件，无法验证独立的离线仓库。请移除这些固定路径后重试。'
        )
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  const buildArgs =
    configuration.kind === 'frontend'
      ? ['--offline', 'run', configuration.buildScript]
      : [
          '-B',
          '-o',
          '-s',
          environment.OPAI_BUILD_SETTINGS,
          `-Dmaven.repo.local=${dependencies}`,
          'install'
        ]
  if (process.platform === 'win32') {
    program = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe')
    // Values expand once inside quotes. Delayed expansion stays disabled; no CALL reparsing.
    const command =
      configuration.kind === 'frontend'
        ? '""%OPAI_BUILD_EXECUTABLE%" --offline run "%OPAI_BUILD_SCRIPT%""'
        : '""%OPAI_BUILD_EXECUTABLE%" -B -o -s "%OPAI_BUILD_SETTINGS%" "-Dmaven.repo.local=%OPAI_BUILD_REPOSITORY%" install"'
    args = ['/d', '/v:off', '/s', '/c', command]
  } else {
    program = executable
    args = buildArgs
  }
  const child = spawn(program, args, {
    cwd: workspace,
    env: environment,
    windowsHide: true,
    windowsVerbatimArguments: process.platform === 'win32',
    stdio: ['ignore', 'pipe', 'pipe']
  })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', output)
  child.stderr.on('data', output)
  let cancellation = false
  const completion = new Promise<void>((resolvePromise, reject) => {
    child.once('error', (error) => reject(new Error(`无法启动构建工具：${error.message}`)))
    child.once('close', (code) => {
      if (cancellation) reject(new Error('已取消'))
      else if (code === 0) resolvePromise()
      else
        reject(
          new Error(
            `离线构建失败（退出码 ${code ?? '未知'}）。请查看构建输出，补齐缺失依赖后重试。`
          )
        )
    })
  })
  return {
    completion,
    cancel: () => {
      cancellation = true
      if (child.pid && process.platform === 'win32') {
        const killer = spawn(
          join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
          ['/PID', String(child.pid), '/T', '/F'],
          { windowsHide: true, stdio: 'ignore' }
        )
        killer.on('error', () => child.kill())
      } else child.kill('SIGTERM')
    }
  }
}
