import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTypeScript } from './load-typescript.mjs'

const shared = loadTypeScript(new URL('../src/shared/cleanup.ts', import.meta.url))
test('extension matching prefers the longest compound suffix and ignores case', () => {
  const known = new Set(['.gz', '.tar.gz', '.ts', '.txt'])
  assert.equal(shared.matchKnownExtension('ARCHIVE.TAR.GZ', known), '.tar.gz')
  assert.equal(shared.matchKnownExtension('notes.TXT', known), '.txt')
  assert.equal(shared.normalizeExtension('XML'), '.xml')
  assert.equal(shared.normalizeExtension('.Json'), '.json')
  assert.equal(shared.normalizeExtension('bad..ext'), null)
  assert.equal(shared.normalizeExtension(''), null)
  assert.equal(shared.extensionOf('movie.tar.gz', known), '.tar.gz')
  assert.equal(shared.extensionOf('README', known), '')
  assert.equal(shared.extensionOf('档案.未知', known), '.未知')
})

test('default maps cover the required groups and ambiguous notes', () => {
  const ids = shared.extensionGroups.map((group) => group.id)
  assert.deepEqual(ids, ['audio', 'archive', 'document', 'executable', 'image', 'video', 'data'])
  const all = new Set(shared.extensionGroups.flatMap((group) => group.extensions))
  for (const extension of ['.mp3', '.tar.gz', '.docx', '.msixbundle', '.psd', '.m2ts', '.jsonl'])
    assert(all.has(extension), extension)
  assert.equal(typeof shared.ambiguousExtensions['.ts'], 'string')
})
