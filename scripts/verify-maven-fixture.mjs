import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { resolve, join } from 'node:path'
import { loadTypeScript } from '../tests/load-typescript.mjs'
const { DependencyCopyService } = loadTypeScript(
  new URL('../src/main/services/dependency-copy.ts', import.meta.url)
)
const { findExecutable } = loadTypeScript(
  new URL('../src/main/services/offline-build.ts', import.meta.url)
)
const root = resolve('artifacts/dependency-fixtures')
const configuration = {
  id: 'maven-verification',
  name: '离线 Java 示例',
  kind: 'maven',
  projectDirectory: join(root, 'backend'),
  targetDirectory: join(root, 'maven-offline'),
  repositoryDirectory: join(root, 'maven-cache'),
  compilerExecutable: await findExecutable('mvn.cmd'),
  buildScript: 'build',
  mavenSettings: join(root, 'settings.xml')
}
const service = new DependencyCopyService()
const preview = await service.analyze(configuration)
const completed = await service.start(preview.id)
assert.equal(completed.phase, 'completed')
assert.match(completed.log, /BUILD SUCCESS/)
assert(
  (
    await fs.stat(
      join(completed.destination, 'opai/fixture/offline-backend/1.0.0/offline-backend-1.0.0.jar')
    )
  ).isFile()
)
await fs.writeFile(
  join(root, 'maven-verification.json'),
  JSON.stringify({ ok: true, preview, result: completed }, null, 2)
)
console.log('PASS real Maven offline compilation and install against the copied repository')
const incompleteRepository = join(root, 'incomplete-cache')
await fs.mkdir(incompleteRepository, { recursive: true })
await fs.cp(configuration.repositoryDirectory, incompleteRepository, { recursive: true })
await fs.rm(
  join(incompleteRepository, 'org/apache/commons/commons-lang3/3.17.0/commons-lang3-3.17.0.jar'),
  { force: true }
)
await fs.writeFile(join(incompleteRepository, 'placeholder.txt'), 'incomplete Maven cache')
const failedConfiguration = {
  ...configuration,
  repositoryDirectory: incompleteRepository,
  targetDirectory: join(root, 'maven-failure')
}
await fs.mkdir(join(failedConfiguration.targetDirectory, 'repository'), { recursive: true })
await fs.writeFile(
  join(failedConfiguration.targetDirectory, 'repository', 'original.txt'),
  'unchanged'
)
const badPreview = await service.analyze(failedConfiguration)
await assert.rejects(service.start(badPreview.id), /离线构建失败/)
assert.equal(
  await fs.readFile(
    join(failedConfiguration.targetDirectory, 'repository', 'original.txt'),
    'utf8'
  ),
  'unchanged'
)
assert.match(service.getState().log, /offline|has not been downloaded/i)
await fs.writeFile(
  join(root, 'maven-failure-verification.json'),
  JSON.stringify({ ok: true, result: service.getState() }, null, 2)
)
console.log('PASS incomplete Maven cache is rejected and the original target remains intact')
