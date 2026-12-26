# opai

Windows 桌面工具箱。Rust 负责窗口和系统操作，Vue 3 界面内嵌在程序中，由 WebView2 显示。

- **端口占用**　查询 TCP、UDP 连接，按端口、进程或地址筛选，确认后结束进程。
- **依赖复制**　复制 `node_modules` 或本地 Maven 仓库。通过 `npm --offline run build` 或 `mvn -o install` 验证后再替换目标。
- **启动项管理**　查看启动项、服务和计划任务。服务和 Windows 系统任务只读，可禁用和恢复符合条件的第三方开机或登录任务。
- **Hosts 管理**　编辑域名映射，保存前检查外部修改并备份原文件。
- **文件归集**　按扩展名扫描、备份、追加 ZIP、还原或永久删除。原位置还原需要通过来源机器和卷校验。永久删除会绕过回收站。

## 运行

兼容目标为 Windows 7 SP1 至 Windows 11。需要 Microsoft Edge WebView2 运行时，Windows 7、8 和 8.1 使用 109 版。部分系统操作会调用 Windows PowerShell。当前实机验证环境为 Windows 11 x64。

免安装版请保留目录中的所有文件。运行工具箱无需安装 Node.js。验证项目依赖时，需要对应的 Node.js、npm 或 JDK、Maven，并且会执行项目自己的构建脚本。

## 开发

准备 Node.js 22.12 或更新版本、Rust 1.77.2、Visual Studio C++ 构建工具及 Windows SDK。制作安装包还需要 NSIS 3。

```powershell
npm ci
npm run dev
npm test
npm run build            # 免安装目录 dist/rust-x64
npm run build:win        # x64 安装包
npm run build:win:ia32   # 32 位安装包，需先安装 i686 Rust 目标和 x86 编译工具
```

`npm run test:integration` 额外执行本机只读启动项扫描、npm 和 Maven 离线构建测试。首次运行前，在联网环境执行 `node scripts/prepare-maven-fixture.mjs` 准备 Maven 测试仓库。

## 许可

[MIT](LICENSE)。保留原脚手架的版权声明，第三方依赖遵循各自的许可证。
