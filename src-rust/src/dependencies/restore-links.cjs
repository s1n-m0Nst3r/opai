// Run with the project's Node.js after moving the exported node_modules.
const fs = require('fs')
const path = require('path')
const root = path.resolve(__dirname, '..')
const links = JSON.parse(fs.readFileSync(path.join(__dirname, 'links.json'), 'utf8'))

function resolveInside(relative) {
  if (typeof relative !== 'string' || path.isAbsolute(relative)) throw new Error('Invalid link path')
  const file = path.resolve(root, relative)
  const inside = path.relative(root, file)
  if (inside === '..' || inside.startsWith('..' + path.sep) || path.isAbsolute(inside)) {
    throw new Error('Invalid link path')
  }
  return file
}

for (const link of links) {
  const from = resolveInside(link.from)
  const target = resolveInside(link.to)
  const parent = path.dirname(from)
  if (from === root || fs.realpathSync(parent) !== parent || fs.realpathSync(target) !== target) {
    throw new Error('Unexpected directory link in dependency path: ' + from)
  }
  let existing
  try {
    existing = fs.lstatSync(from)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (existing) {
    if (!existing.isSymbolicLink()) throw new Error('Refusing to replace a real directory: ' + from)
    fs.unlinkSync(from)
  }
  fs.symlinkSync(target, from, 'junction')
}
console.log('Restored ' + links.length + ' dependency links.')
