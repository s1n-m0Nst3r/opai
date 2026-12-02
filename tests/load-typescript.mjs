import { readFileSync, existsSync } from 'node:fs'
import Module, { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

// 主进程服务用 Vite 的 `?raw` 后缀导入 PowerShell 脚本；node --test 没有 Vite，这里模拟。
const rawSuffix = /\?raw$/
if (!Module.__opaiRawPatched) {
  Module.__opaiRawPatched = true
  const load = Module._load
  Module._load = function patchedLoad(request, parent, isMain) {
    if (typeof request === 'string' && rawSuffix.test(request) && request.startsWith('.')) {
      const base = parent && parent.filename ? dirname(parent.filename) : process.cwd()
      return { default: readFileSync(resolve(base, request.replace(rawSuffix, '')), 'utf8') }
    }
    return load.call(this, request, parent, isMain)
  }
}

const cache = new Map()
export function loadTypeScript(location) {
  const file = location instanceof URL ? fileURLToPath(location) : location
  if (cache.has(file)) return cache.get(file).exports
  const module = { exports: {} }
  cache.set(file, module)
  const require = createRequire(file)
  const localRequire = (specifier) => {
    if (specifier.startsWith('.')) {
      const candidate = resolve(dirname(file), specifier + '.ts')
      if (existsSync(candidate)) return loadTypeScript(candidate)
    }
    return require(specifier)
  }
  const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  })
  new Function('require', 'module', 'exports', outputText)(localRequire, module, module.exports)
  return module.exports
}
