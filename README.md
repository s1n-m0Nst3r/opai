# opai

面向 Windows 的桌面工具箱，使用 Electron、Vue 3 和 TypeScript。

## 功能

- **端口占用**：查看 TCP、UDP 连接和占用进程，支持搜索、筛选、无限滚动及确认后结束进程。
- **依赖复制**：将前端 `node_modules` 或本地 Maven 仓库复制到指定目录，离线构建验证通过后再写入目标。目标机需准备项目源码和匹配的开发环境。
- **启动项管理**：查看和管理注册表、启动文件夹及计划任务中的启动项。符合条件的第三方开机或登录任务可禁用和恢复，Windows 系统任务保持只读。
- **Hosts 管理**：编辑本机 Hosts 映射，保存时备份原文件。写入可能需要管理员权限。
- **文件归集**：按扩展名扫描指定文件夹、磁盘或整机，支持新建和追加 ZIP、永久删除、备份校验后删除，以及将文件还原到原位置或指定目录。

原位置还原需要通过来源机器和原卷校验。普通 ZIP 可解压到指定目录。永久删除会绕过回收站。

## 开发

在项目目录运行，建议使用 Node.js 22.12 或更新版本。

```powershell
npm ci
npm run dev
```

```powershell
npm run lint
npm test
npm run build
```

## Windows 打包

```powershell
npm run build:win       # x64
npm run build:win:ia32  # 32 位
```

安装版和便携版输出到 `dist/`，运行打包后的 EXE 无需安装 Node.js。

兼容目标为 Windows 7 SP1、8、8.1、10 和 11，项目使用 Electron 22.3.27。当前实机验证覆盖 Windows 11 x64，其他版本及 32 位系统待验证。

## 开源许可

本项目采用 [MIT 许可证](LICENSE)，保留了 [create-electron](https://github.com/alex8088/quick-start/tree/master/packages/create-electron) 脚手架的版权声明。第三方依赖遵循各自的许可证。
