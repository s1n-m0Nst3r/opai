# opai

Windows 桌面工具箱，包含端口占用、离线开发依赖复制、启动项管理、Hosts 管理和文件归集与清理。界面使用 Vue 3 + TypeScript，系统操作在 Electron 主进程或独立工作进程中执行。

## 当前功能

- 读取本机 TCP、UDP、IPv4、IPv6 连接，显示端口、本地/远程地址、状态、进程名和 PID。
- 按端口、进程名、PID、协议、地址或状态搜索，支持协议和状态筛选。
- 按端口或 PID 排序；每页 20、50、100 条，记住每页条数。筛选后返回第一页，刷新后修正超出范围的页码。
- 手动刷新，支持 F5。刷新失败时保留上次结果并提示。
- 结束进程前确认，再次核对连接与进程；结束后刷新列表。系统关键进程和工具自身进程禁止结束。

“结束进程”会断开该进程的所有连接，并非只关闭当前一条连接。

## 依赖复制

1. 在顶部切换到“依赖复制”，新建前端或 Java / Maven 配置。
2. 选择项目根目录和目标目录。前端项目需要 `package.json` 和已经安装好的 `node_modules`；Java 项目需要 `pom.xml` 和已缓存依赖的本地 Maven 仓库。
3. 核对 npm 或 Maven 的完整路径。前端可修改构建脚本，例如 `build`、`build:prod`；Java 可选择需要的 `settings.xml`。
4. 点击“检查目录”查看文件数量、大小和最终路径。这一步也会保存配置，下次打开可以直接选用。
5. 点击“复制并验证”。工具先复制依赖，再使用临时项目副本和复制出的依赖运行离线构建。只有命令成功退出，才提交目标目录；失败或取消会显示输出并清理临时文件。

| 类型         | 复制内容                                           | 最终目录              | 必须通过的验证                              |
| ------------ | -------------------------------------------------- | --------------------- | ------------------------------------------- |
| 前端         | 整个 node_modules，含开发依赖和 pnpm 目录链接      | 目标目录/node_modules | npm --offline run build，或所配置的脚本     |
| Java / Maven | 所选本地仓库的完整缓存，含 JAR、POM、父 POM 和插件 | 目标目录/repository   | mvn -B -o install，仓库明确指向复制出的目录 |

Maven 当前采用完整仓库复制，不做“只复制当前项目依赖”的裁剪。空仓库或缺少编译依赖、生命周期插件时不能通过验证。工具不会在验证期间替项目下载缺失依赖，应先在联网环境补齐，再复制验证。

验证会复制一份项目源码到临时目录，跳过 `.git`、`node_modules`、`target`、`dist`；构建输出不会写回原项目。最终只提交依赖目录，不复制项目源码。已有目标依赖目录会更名为同目录下的 `.opai-backup-*` 备份。复制过程需要同时容纳新依赖、临时项目和已有依赖。

“离线构建通过”表示包管理器开启离线模式，并使用复制出的依赖实际执行了构建。**这不是操作系统级断网隔离**：项目脚本或 Maven 插件若自行发起网络请求，`--offline` / `-o` 不能阻止任意程序联网。因此，严格物理离线要求仍需在断网目标机验收；本次未进行物理断网测试。参见 [npm offline 配置](https://docs.npmjs.com/cli/v10/using-npm/config/#offline) 和 [Maven 命令行选项](https://maven.apache.org/ref/3.9.9/maven-embedder/cli.html)。

### 在目标机使用

目标机需要已有项目源码，以及匹配的 Node/npm 或 JDK/Maven。依赖复制不包含这些开发工具，也不能消除原生 Node 模块对系统、架构和 Node ABI 的要求。

前端：把 `node_modules` 放到目标项目根目录，在该项目中执行：

```powershell
npm --offline run build
```

如果使用 pnpm 等目录链接结构，并且复制后又更换了目录或机器，先重建链接，再构建。修复脚本只重建记录在依赖包中的链接，不需要联网：

```powershell
node node_modules\.opai\restore-links.cjs
npm --offline run build
```

Java：假设目标目录配置为 `C:\offline\backend`，则使用下面的命令。界面完成后也会显示对应实际路径的命令。

```powershell
mvn -B -o -s "C:\offline\backend\repository\.opai\settings-offline.xml" "-Dmaven.repo.local=C:\offline\backend\repository" install
```

导出的 Maven 设置保留镜像、profile 等离线解析配置，移除 `servers`、`proxies` 和常见认证字段。`.opai/verification.json` 记录验证时间、项目、工具路径、命令、系统和架构。

### 依赖工具验证

`npm test` 覆盖真实 npm 离线构建、复制失败保留原目录、备份、pnpm 链接搬移修复、取消与清理、配置持久化和路径重叠检查。

另有真实 Maven 示例：先在联网环境准备一个独立的小型 Java 项目及仓库，再测试复制后的离线编译和 install；删除必需依赖 JAR 后，验证必须失败且原目标目录保留。

```powershell
cd C:\Project\opai
node scripts\prepare-maven-fixture.mjs
node scripts\verify-maven-fixture.mjs
npm run test:dependencies
```

第一条脚本会下载测试工程使用的公共 Maven 依赖，范围在 `artifacts/dependency-fixtures`；后续验证使用复制出的独立仓库和 Maven 离线参数。UI 测试覆盖配置保存/重载、前端和 Maven 的真实复制构建以及窄窗口布局，报告在 `artifacts/dependencies-smoke-report.json`。

## 启动项管理

从顶部打开“启动项管理”。可以按名称、命令和位置搜索，也可以按来源、范围和状态筛选。点击名称查看启动命令、触发条件和原始位置。

| 来源                     | 支持的操作                                                                                                     |
| ------------------------ | -------------------------------------------------------------------------------------------------------------- |
| 注册表 `Run`、启动文件夹 | 查看、禁用、恢复。包含当前用户和所有用户；64 位 Windows 分别读取系统注册表的 32 位与 64 位视图。               |
| 注册表 `RunOnce`         | 只读展示一次性登录启动项。                                                                                     |
| 计划任务                 | 仅展示开机／登录触发的任务。符合条件的第三方任务支持禁用、恢复；Windows 系统任务及其他不可确认的任务保持只读。 |

- 禁用和恢复只影响后续自启，不会结束当前进程。点击“禁用”或“恢复”后会先显示确认；原配置在扫描后发生变化时，操作会停下来提示刷新。
- 可管理的计划任务只包含开机／登录触发器，且启动程序具有可验证的非 Microsoft 签名。Windows / Microsoft 任务、包含定时等其他触发器的任务、无有效签名或无法确认执行程序的任务只读。修改时再次核对任务定义，通过 [Task Scheduler 的 Enabled 属性](https://learn.microsoft.com/en-us/windows/win32/taskschd/registeredtask-enabled) 切换状态，不会重新注册任务、改写触发器或结束运行中的任务。
- Windows 8 及以后通过 `StartupApproved` 管理 `Run` 和启动文件夹状态。禁用前保留原始状态；恢复时如果原来没有状态值，就移除 opai 写入的值。不认识的状态只展示，不写入。
- Windows 7 将原始注册表值或启动文件备份到 opai 的数据目录后再移除，恢复从 opai 完成；这个方式不会写入 `MSConfig` 的禁用列表。同名项被重建时不会覆盖。修改全局项可能需要管理员权限，程序不会自动提权。
- 扫描使用系统自带的 Windows PowerShell 和 Windows API。单个来源读取失败时展示可读结果和提示，不把失败当作空列表。

实现时参考了 [BCUninstaller 的版本分流](https://github.com/BCUninstaller/Bulk-Crap-Uninstaller/blob/master/source/UninstallTools/Startup/Normal/StartupEntryManager.cs) 和 [osquery 的扫描范围](https://github.com/osquery/osquery/blob/master/osquery/tables/system/windows/startup_items.cpp)，应用不依赖这两个工具。`RunOnce` 与任务触发方式参见 [Run / RunOnce](https://learn.microsoft.com/en-us/windows/win32/setupapi/run-and-runonce-registry-keys) 和 [Task Scheduler](https://learn.microsoft.com/en-us/windows/win32/taskschd/task-scheduler-start-page)。

`npm test` 覆盖开关状态、原始值恢复、同名与并发修改冲突、Windows 7 旧机制模拟以及只读限制。`npm run test:startup` 在受支持的测试环境中使用唯一命名的临时启动项进行真实读写校验，结束后清理，不修改原有条目。没有在对应系统实际登录前，注册表读回不能代替开机自启验收。

## 文件归集与清理

从顶部打开“文件归集”，包含“扫描与处理”和“备份还原”两个视图。

### 扫描与处理

- 扫描范围可以同时包含多个文件夹、一个或多个磁盘，或整台电脑的本地固定磁盘；重叠目录按规范化路径去重，位于已选范围内层的目录不会重复扫描。
- 递归扫描子目录，支持配置排除目录。全机扫描默认排除 Windows、System32、SysWOW64、Program Files、ProgramData、各卷的 `$Recycle.Bin`、`System Volume Information`、`Recovery` 等系统目录，这些目录由 Windows 系统接口和卷信息确定，不硬编码盘符。
- 默认跳过符号链接、目录联接点等重解析点；权限不足、文件消失、磁盘断开等错误单独写入扫描错误索引（`errors.jsonl`），其余文件继续处理。
- 扫描在独立工作进程中异步执行，可取消；界面只接收分页数据和限频进度。
- ZIP 输出、写入中的临时文件、程序自身目录和状态目录不进入扫描结果。

文件类型按扩展名分组：音频、压缩、文档、可执行及安装、图片、视频、数据与配置；每个分组可以展开后多选具体扩展名。扩展名忽略大小写，复合扩展名按最长后缀优先匹配（如 `.tar.gz`）。自定义扩展名支持输入 `xml` 或 `.xml`，统一规范化为 `.xml` 并持久化。提供全选、清空、反选；“全部类型”包含未知扩展名和无扩展名文件，选择具体扩展名时自动退出该模式。`.ts` 等存在多种用途的扩展名会显示歧义提示。

结果表显示名称、扩展名、大小、完整路径和修改时间，支持搜索、按名称/大小/路径/修改时间排序、分页和勾选。翻页保留选择；改变扫描范围或筛选条件会清空旧选择并给出提示。“选择本页”“选择全部筛选结果”“清空”“反选”通过磁盘索引和位图选择记录完成，前端只保存当前页和有限预取数据。执行前会把当前选择冻结成磁盘清单，后续重新扫描不会扩大本次处理范围。

处理方式：

| 操作             | 行为                                                                 |
| ---------------- | -------------------------------------------------------------------- |
| 仅备份           | 流式写入 ZIP，不删除源文件。                                          |
| 仅永久删除       | 直接删除，不进入回收站；删除前再次核对文件大小与修改时间。            |
| 备份并校验后删除 | 先提交并逐条从最终 ZIP 读回校验 SHA-256，再核对源文件身份与内容后删除。 |

### ZIP 备份、批次与清单

- 只输出 ZIP，支持新建和向已有 ZIP 追加。追加时先复制原 ZIP 的数据区并原样保留其中央目录记录，再写入新条目；全部在目标目录的临时文件中完成，写入、校验和刷新之后才替换原 ZIP。异常或取消时保留原 ZIP 并清理临时文件。
- 支持 ZIP64：大于 4 GiB 的单个文件、超过 65535 个条目以及超过 4 GiB 的目录偏移。
- 文件按“批次 + 来源磁盘”组织，在批次内部保留原目录层级；不同磁盘、不同批次和同名文件不会互相混淆。每个文件有独立条目标识，清单中保存原始绝对路径、ZIP 内相对路径、大小、修改时间、SHA-256、来源卷标识和版本关联。
- 每次备份或追加生成新的批次、清单和来源凭据，历史批次保持不变。同一原始路径的新版本使用新的条目标识，并通过 `versionOf` 建立版本链。
- 逻辑同名冲突可选跳过（默认）、更新为新版本或重命名保留旧版。
- 清单采用带版本号的 JSONL（`opai/batches/<batchId>/manifest.jsonl`），逐行流式读写，单条记录限制 32 KiB；清单与 ZIP 条目必须一致。清单原始字节的 SHA-256 绑定到来源凭据。
- 普通 ZIP 没有本工具清单和来源凭据：原有条目会保留，但只支持还原到指定目录。

### 机器来源校验（原位置还原）

每个批次使用 Windows DPAPI（`CryptProtectData`，`CRYPTPROTECT_LOCAL_MACHINE`，非交互、无 UI）保护来源凭据。凭据绑定应用与格式标识、凭据格式版本、批次 ID、该批次清单原始字节的 SHA-256、创建时间和有效硬件 UUID 的摘要（或“未取得”状态）。文件内容仍是普通 ZIP 条目，其他机器可以选择指定目录解压。

硬件 UUID 通过 `Win32_ComputerSystemProduct.UUID` 读取，规范化后拒绝空值、非法值、全零、全 F 及已知占位值；摘要使用 `sha256('opai.uuid.v1|' + 规范化 UUID)` 并记录摘要版本。

| 结果 | 条件                                                                     | 原位置还原 |
| ---- | ------------------------------------------------------------------------ | ---------- |
| A    | DPAPI 凭据、应用标识、批次和清单摘要验证通过；双方有效 UUID 相同或缺失时记录“未完成硬件交叉检查” | 允许       |
| B    | 凭据和清单验证通过，双方都有有效 UUID 但不同                              | 禁止       |
| C    | 凭据缺失、无法解密、版本不支持，或当前系统无法完成验证                   | 禁止       |
| D    | 凭据字段、批次、清单摘要或文件关联不一致，清单损坏或路径非法             | 禁止并报告 |

DPAPI 解密失败不等于“另一台电脑”：系统重装或数据损坏也会导致该结果，因此按“无法确认”处理。机器名称、用户名、IP、MAC 和程序路径只作为展示信息，不参与同机判定。完整系统克隆同时复制系统密钥和硬件标识时，本功能无法区分两台机器；这是机器级来源校验的边界。

DPAPI 凭据验证通过后，原位置还原还会检查：原盘符对应的卷标识是否与备份一致、原卷是否可访问、路径是否符合 Windows 命名规则、目标目录是否包含重解析点、是否存在同名冲突以及写入权限。原盘符指向其他卷、原卷缺失或卷身份无法确认时停止原位置还原，引导选择指定目录。

### 永久删除与占用处理

删除绕过回收站，执行前展示文件数量与总大小并二次确认。文件被占用或拒绝访问时，结果中记录失败原因；可查询占用程序（名称、PID、关联文件），同一进程的占用合并展示。

“自动处理占用并强制删除”默认关闭。开启后先请求程序正常退出，超时后再核对 PID 与创建时间，只有完全一致才结束已确认且可安全处理的普通应用；系统关键进程、受保护进程、当前程序及无法确认身份的进程会跳过并显示原因。释放占用后重新核对文件身份，再重试删除。

### 路径与解压安全

路径在内部始终作为数据处理，使用文件系统 API 和结构化 JSON，不拼接命令行。支持盘符绝对路径、UNC、长路径（必要时使用 `\\?\` 形式）、根目录和中文/空格/特殊字符。调用外部程序使用独立可执行文件路径和参数数组，不经过 shell，PowerShell 文件操作使用字面路径。

解压前检查路径穿越、绝对路径、设备路径、NTFS 备用数据流、Windows 保留名称、尾随空格或点、大小写与规范化冲突，以及符号链接/目录联接点和目标越界。指定目录还原的所有写入都限制在选定目录内；原位置还原同样校验来源清单中的路径。

### 有界内存与资源限制

- 文件读取、压缩、解压、复制和 SHA-256 全部流式处理，缓冲区默认 64 KiB，同时只处理一个文件，正确处理背压；不会把整个文件、ZIP 或解压结果读入内存。
- 扫描结果、选择状态、ZIP 目录、清单、版本索引、结果和错误明细都落在磁盘索引中，按批读写和分页查询。排序使用外部归并排序，选择使用磁盘位图，冻结清单逐行流式读取。
- 文件处理在独立的 `utilityProcess` 工作进程中执行；默认内存预算 256 MiB，同时监测工作进程私有提交内存、RSS、JS 堆和外部 Buffer，并分别限制并发、队列、缓存和打开文件数量。超过预算时停止读取并安全终止任务，不做无限重试，也不通过增大 JS 堆上限规避。
- 工作进程异常退出后，主进程将任务标记为失败，并清理本次的临时 ZIP、中央目录临时文件和还原临时文件；未提交或未校验的源文件保留，原 ZIP 保留，未完成校验的还原文件不会覆盖目标。
- 清单大小、条目数量、单文件解压大小、总解压字节数和磁盘剩余空间都有明确上限；限制按实际流经的数据计算，不信任 ZIP 头部声明。超限时安全停止并报告原因。

### 文件归集验证

```powershell
cd C:\Project\opai
npm run test:cleanup          # 类型、路径、ZIP、清单、凭据、版本、删除与还原单元测试
npm run test:cleanup:smoke    # 真实 Electron + 工作进程，扫描/备份/列出/还原/结果分页
npm run test:cleanup:acceptance -- --scenario=large   # 4 GiB 单文件
npm run test:cleanup:acceptance -- --scenario=many    # 10 万小文件
npm run test:cleanup:acceptance -- --scenario=cancel  # 取消（建议 OPAI_TEST_SLOW_WRITE_BPS=2000000）
npm run test:cleanup:acceptance -- --scenario=crash   # 工作进程异常退出（建议 OPAI_TEST_SLOW_WRITE_BPS=1500000）
npm run test:cleanup:acceptance -- --scenario=disk    # 空间不足（建议 OPAI_TEST_FAIL_WRITE_AFTER=8192）
npm run test:cleanup:acceptance -- --scenario=locks   # 文件占用与强制删除
```

验收报告写入 `artifacts/cleanup-acceptance-<scenario>.json` 与 `artifacts/cleanup-smoke-report.json`，包含主进程、渲染进程和工作进程的私有提交内存峰值。

本次实测（Windows 11 x64 10.0.26100、Electron 22.3.27、31.7 GiB 内存）：

| 场景                         | 结果                                                                 | 峰值私有内存（主/渲染/工作） |
| ---------------------------- | -------------------------------------------------------------------- | ---------------------------- |
| 4 GiB 单文件备份             | 194.5 s，ZIP 4098 MiB                                                 | 73.4 / 33.8 / 58.9 MiB       |
| 4 GiB 单文件还原并校验       | 68.0 s，SHA-256 一致                                                  | 同上                         |
| 4 GiB ZIP 追加               | 21.0 s，旧条目与批次保留                                              | 同上                         |
| 取消（慢磁盘，2 MB/s）       | 原 ZIP 字节不变，临时文件清理                                          | 62.0 / 34.9 / 57.0 MiB       |
| 工作进程异常退出             | 任务标记失败，临时 ZIP 清理                                            | 61.7 / 34.8 / 41.0 MiB       |
| 空间不足（写入 8 KiB 后失败）| 源文件全部保留，无 ZIP 提交                                            | 63.4 / 31.3 / 44.6 MiB       |
| 文件占用与强制删除           | 占用文件保留并报告，解除后重试删除成功                                 | 57.8 / 34.8 / 37.3 MiB       |
| 10 万小文件                  | 扫描 50.5 s，备份 250.2 s，ZIP 37.7 MiB，还原列表分页 10 万条           | 57.5 / 33.1 / 83.9 MiB       |

主进程、渲染进程和工作进程的内存峰值在不同文件规模下保持在同一量级（约 30–85 MiB），没有随文件大小或数量线性增长；4 GiB 单文件和 10 万小文件的峰值差异主要来自进程基线，而不是文件内容。

已实际完成的规模测试：4 GiB 单文件备份/还原/追加、10 万小文件扫描/备份/列表分页、慢磁盘取消、空间不足、工作进程异常退出、文件占用与强制删除、中文/空格/特殊字符、超过 260 字符的长路径、普通 ZIP 指定目录还原、路径穿越拦截。

未实际完成的测试：整机全盘扫描（只验证了多文件夹和磁盘枚举，未对整块系统盘跑完整扫描）、UNC 网络共享、盘符被其他卷占用或原卷缺失、真实磁盘断开、普通用户权限不足时的实际提权流程、4 GiB 文件的“备份并删除”组合（4 GiB 场景验证的是备份、校验和还原，删除组合使用小文件验证）、多版本文件在界面上的还原冲突交互（后端有单元覆盖）。Windows 7/8/8.1/10、32 位系统未实机验证。

## Windows 兼容范围

运行目标是 Windows 7 SP1、8、8.1、10、11。64 位系统使用 x64 包，32 位 Windows 使用 ia32 包。

为保留 Windows 7 支持，Electron 固定为 **22.3.27**，主进程编译目标为 Node 16，界面为 Chromium 108。不能直接升级至 Electron 23 或更高版本，否则会失去 Windows 7/8/8.1 支持。Electron 22 已停止安全更新。参见 [Electron 22 官方说明](https://www.electronjs.org/blog/electron-22-0)。

系统查询使用 Windows 自带的 `netstat -ano` 和 `tasklist /fo csv /nh`，不依赖 `Get-NetTCPConnection`、WMIC 或额外安装的命令。普通权限可以查询连接；部分进程只有管理员才能结束，失败时会显示提示，不会自动提权。

**当前验证环境：Windows 11 x64（10.0.26100）、Electron 22.3.27。** Windows 7/8/8.1/10 以及 32 位系统尚未进行实机验证，兼容目标不能代替这些系统的验收结果。文件归集的 DPAPI 凭据、卷标识、Restart Manager 占用查询和长路径处理也只在 Windows 11 x64 上实测；Windows 7 的 PowerShell 2.0 分支、32 位 `Sysnative` 分支、UNC 网络共享以及整机全盘扫描未做实机验证。4 GiB 单文件、10 万小文件、取消、空间不足、工作进程异常退出和文件占用场景已用真实临时文件验证。

开发和打包在较新的 Windows 机器上进行，旧系统只运行生成的程序，不需要安装 Node.js。

## 开发

开发机使用 Node.js 22.12+（本次使用 24.19.0）。

```powershell
cd C:\Project\opai
npm install
npm run dev
```

如果安装时 Electron 下载脚本被本机 npm 策略跳过，可以单独执行：

```powershell
node node_modules\electron\install.js
```

## 检查

```powershell
cd C:\Project\opai
npm run lint
npm test
npm run build
npm run test:smoke
npm run test:cleanup
npm run test:cleanup:smoke
```

`npm test` 检查 Windows 命令输出解析，包括 CSV、中文进程名、IPv6、UDP、重复连接和异常行，以及文件归集的扩展名、路径、ZIP64、清单、凭据判定、版本、删除和还原逻辑。

`npm run test:smoke` 会启动实际 Electron 应用和一个临时测试进程，验证真实 TCP/UDP 查询、分页、筛选、排序、每页条数记忆、窄窗口布局，以及确认/取消结束进程。结束操作只针对脚本创建的测试进程。测试会短暂显示窗口，截图和报告保存在 `artifacts`。

`npm run test:cleanup:smoke` 在真实 Electron 与工作进程中验证扫描、分页、选择、备份、ZIP 批次与来源凭据、指定目录还原和结果分页；`npm run test:cleanup:acceptance -- --scenario=...` 提供规模、内存、取消、空间不足、工作进程退出和文件占用验收，报告同样写入 `artifacts`。

## Windows 打包

```powershell
cd C:\Project\opai
# 64 位安装版和便携版
npm run build:win

# 32 位安装版和便携版
npm run build:win:ia32
```

输出目录为 `C:\Project\opai\dist`，文件名带有 `x64` 或 `ia32`。目标机器运行生成的 EXE，不需要复制源码或 node_modules。若只需解包目录，可运行 `npm run build:unpack`。

## 代码位置

| 位置                                             | 用途                                 |
| ------------------------------------------------ | ------------------------------------ |
| `src/main/services/ports.ts`                     | Windows 连接查询、进程关联和结束进程 |
| `src/main/services/port-parsers.ts`              | netstat / tasklist 输出解析          |
| `src/shared/ports.ts`                            | 主进程与界面的数据和 IPC 类型        |
| `src/main/services/dependency-copy.ts`           | 依赖扫描、复制、备份和提交事务       |
| `src/main/services/offline-build.ts`             | 临时项目准备和离线构建执行           |
| `src/main/services/copy-preferences.ts`          | 项目复制配置持久化                   |
| `src/shared/cleanup.ts`                          | 文件归集契约、扩展名映射和资源上限   |
| `src/main/services/cleanup/scan.ts`              | 扫描范围、排除目录和递归遍历         |
| `src/main/services/cleanup/scan-store.ts`        | 扫描磁盘索引、分页、位图选择和冻结   |
| `src/main/services/cleanup/zip/`                 | 流式 ZIP64 读写、CRC 和摘要          |
| `src/main/services/cleanup/backup.ts`            | 批次、清单、凭据、追加和备份后删除   |
| `src/main/services/cleanup/restore.ts`           | 还原索引、机器校验、路径与冲突处理   |
| `src/main/services/cleanup/machine.ts`           | DPAPI 来源凭据与硬件 UUID 判定       |
| `src/main/services/cleanup/win32.ts`             | 卷标识、磁盘列表、占用查询和进程结束 |
| `src/main/cleanup-worker.ts`                     | 文件处理工作进程                     |
| `src/renderer/src/components/CleanupTool.vue`    | 文件归集两个视图和结果/进度界面      |
| `src/preload/index.ts`                           | 受限的端口、依赖复制和文件归集 IPC   |
| `src/renderer/src/App.vue`                       | 工具切换与状态保留                   |
| `src/renderer/src/components/PortTool.vue`       | 端口表格、筛选、分页和确认框         |
| `src/renderer/src/components/DependencyTool.vue` | 依赖复制配置、预览与进度             |
| `src/renderer/src/assets/main.css`               | 界面样式                             |
