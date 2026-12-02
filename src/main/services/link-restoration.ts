import { promises as fs } from 'node:fs'
import { join } from 'node:path'

export async function writeLinkRestoration(
  directory: string,
  links: { from: string; to: string }[]
): Promise<void> {
  if (!links.length) return
  await fs.mkdir(join(directory, '.opai'), { recursive: true })
  await fs.writeFile(join(directory, '.opai', 'links.json'), JSON.stringify(links, null, 2), 'utf8')
  await fs.writeFile(
    join(directory, '.opai', 'restore-links.cjs'),
    `
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
const links = JSON.parse(fs.readFileSync(path.join(__dirname, 'links.json'), 'utf8'));
function safe(relative) {
  if (path.isAbsolute(relative)) throw new Error('Invalid link path');
  const resolved = path.resolve(root, relative);
  const inside = path.relative(root, resolved);
  if (inside === '..' || inside.startsWith('..' + path.sep) || path.isAbsolute(inside)) throw new Error('Invalid link path');
  return resolved;
}
for (const link of links) {
  const from = safe(link.from); const target = safe(link.to);
  let existing;
  try { existing = fs.lstatSync(from); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (existing) {
    if (!existing.isSymbolicLink()) throw new Error('Refusing to replace a real directory: ' + from);
    fs.unlinkSync(from);
  }
  fs.mkdirSync(path.dirname(from), {recursive:true});
  fs.symlinkSync(process.platform === 'win32' ? target : path.relative(path.dirname(from), target), from, process.platform === 'win32' ? 'junction' : 'dir');
}
console.log('Restored ' + links.length + ' dependency links.');
`,
    'utf8'
  )
}
