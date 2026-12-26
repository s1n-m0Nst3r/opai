import { readFileSync } from 'node:fs'
import ts from 'typescript'

// Only the UI's dependency-free TypeScript modules are exercised outside WebView2.
export function loadTypeScript(location, window) {
  const { outputText } = ts.transpileModule(readFileSync(location, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  })
  const exports = {}
  new Function('exports', 'window', outputText)(exports, window)
  return exports
}
