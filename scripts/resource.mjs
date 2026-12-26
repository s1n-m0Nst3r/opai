import { readFileSync, writeFileSync } from 'node:fs'
import * as ResEdit from 'resedit'

const [source, destination, version] = process.argv.slice(2)
const exe = ResEdit.NtExecutable.from(readFileSync(source))
const resources = ResEdit.NtExecutableResource.from(exe)
const icons = ResEdit.Data.IconFile.from(readFileSync('build/icon.ico')).icons
const lang = 2052
ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
  resources.entries,
  101,
  lang,
  icons.map((icon) => icon.data)
)
const info = ResEdit.Resource.VersionInfo.create(lang, {}, [])
info.setFileVersion(version, lang)
info.setProductVersion(version, lang)
info.setStringValues(
  { lang, codepage: 1200 },
  {
    ProductName: 'opai 工具箱',
    FileDescription: 'opai 工具箱',
    OriginalFilename: 'opai.exe'
  }
)
info.outputToResourceEntries(resources.entries)
resources.outputResource(exe)
writeFileSync(destination, Buffer.from(exe.generate()))
