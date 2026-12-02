import { promises as fs } from 'node:fs'
import { spawn } from 'node:child_process'
import { resolve, join } from 'node:path'
import { loadTypeScript } from '../tests/load-typescript.mjs'
const { findExecutable } = loadTypeScript(
  new URL('../src/main/services/offline-build.ts', import.meta.url)
)
const root = resolve('artifacts/dependency-fixtures')
const project = join(root, 'backend')
const repository = join(root, 'maven-cache')
const settings = join(root, 'settings.xml')
await fs.mkdir(join(project, 'src/main/java/offline'), { recursive: true })
await fs.mkdir(repository, { recursive: true })
await fs.writeFile(settings, '<settings xmlns="http://maven.apache.org/SETTINGS/1.0.0"/>')
await fs.writeFile(
  join(project, 'pom.xml'),
  `<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion><groupId>opai.fixture</groupId><artifactId>offline-backend</artifactId><version>1.0.0</version><properties><maven.compiler.release>8</maven.compiler.release><project.build.sourceEncoding>UTF-8</project.build.sourceEncoding></properties><dependencies><dependency><groupId>org.apache.commons</groupId><artifactId>commons-lang3</artifactId><version>3.17.0</version></dependency></dependencies><build><plugins><plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-compiler-plugin</artifactId><version>3.13.0</version></plugin><plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-resources-plugin</artifactId><version>3.3.1</version></plugin><plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-surefire-plugin</artifactId><version>3.5.2</version></plugin><plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-jar-plugin</artifactId><version>3.4.2</version></plugin><plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-install-plugin</artifactId><version>3.1.3</version></plugin></plugins></build></project>`
)
await fs.writeFile(
  join(project, 'src/main/java/offline/App.java'),
  'package offline; import org.apache.commons.lang3.StringUtils; public class App { public static String label() { return StringUtils.capitalize("offline"); } }'
)
const executable = await findExecutable('mvn.cmd')
if (!executable) throw new Error('Maven is not available')
const child = spawn(
  join(process.env.SystemRoot, 'System32/cmd.exe'),
  [
    '/d',
    '/v:off',
    '/s',
    '/c',
    '""%OPAI_MAVEN%" -B -s "%OPAI_SETTINGS%" "-Dmaven.repo.local=%OPAI_REPO%" install"'
  ],
  {
    cwd: project,
    windowsHide: true,
    windowsVerbatimArguments: true,
    env: { ...process.env, OPAI_MAVEN: executable, OPAI_SETTINGS: settings, OPAI_REPO: repository },
    stdio: ['ignore', 'pipe', 'pipe']
  }
)
let log = ''
for (const stream of [child.stdout, child.stderr])
  stream.on('data', (chunk) => {
    log += chunk
    if (/BUILD SUCCESS|BUILD FAILURE|ERROR/.test(chunk.toString())) process.stdout.write(chunk)
  })
const code = await new Promise((resolvePromise, reject) => {
  child.on('error', reject)
  child.on('close', resolvePromise)
})
await fs.writeFile(join(root, 'prepare.log'), log)
if (code !== 0) {
  console.error(log.slice(-8000))
  process.exitCode = 1
} else console.log(JSON.stringify({ project, repository, executable }))
