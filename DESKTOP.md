# GESP 备考助手 · 桌面版设计说明

`desktop` 分支把线上 Web 应用（Next.js + Supabase Postgres）改造成可以离线安装运行的桌面程序：
Windows 安装包（`.exe`）与 macOS 磁盘映像（`.dmg`）。程序仍然是 TypeScript，数据库改为本机 SQLite。
使用说明见 [README](README.md)。

## 总体规划

| # | 模块 | 做法 |
| --- | --- | --- |
| 1 | 外壳 | **Electron**：主进程用 `utilityProcess` 启动 Next.js 的 standalone 服务（只监听 `127.0.0.1`），窗口加载本地地址。单实例、启动画面、中文菜单、外链交给系统浏览器 |
| 2 | 数据库 | Postgres → **SQLite**。Drizzle 的 `sqlite-core` 重写 schema，迁移由 drizzle-kit 生成、启动时自动执行。驱动用运行时自带的 `node:sqlite`（Electron 45 / Node 24），Bun 脚本里用 `bun:sqlite`——**没有任何原生数据库模块**，因此可以在 macOS 上直接交叉打包 Windows 版 |
| 3 | 事务 | SQLite 单连接，把事务改成同步执行（`better-sqlite3` 风格），事务内部没有 `await`，并发请求不会交错进同一个事务；`SELECT … FOR UPDATE` 换成 `BEGIN IMMEDIATE` |
| 4 | 题库 | 106 份真题 JSON 与一至八级大纲随程序发布；首次启动（或升级后题库内容变化时）自动导入用户数据库。「一键更新题库」「考试大纲」照常可用（需要联网和大模型） |
| 5 | 相似题 | pgvector → 向量以 `Float32` BLOB 存进 SQLite，余弦相似度在内存里算（不到 3000 题，毫秒级）。后台新增「相似题向量」卡片（原来只有命令行 `bun run embed`） |
| 6 | 代码评测 | 默认本机编译器：**Windows 安装包自带 w64devkit（GCC 16）**；macOS 依次查找 Homebrew `g++-N`、Xcode 命令行工具的 `clang++`（自带 `bits/stdc++.h` 兼容头）。后台新增「代码评测」卡片：自动检测 / 指定编译器路径 / 改用 Judge0，可一键测试 |
| 7 | 账号与安全 | 账号、会话、金币、错题本、AI 讲解全部保留。`SETTINGS_SECRET` 首次启动自动生成并保存在数据目录；本地 http 下会话 Cookie 不加 `Secure` |
| 8 | 编辑器 | Monaco 原本从 jsDelivr CDN 加载，改为随程序打包的本地副本，离线可用 |
| 9 | 备份 | `pg_dump` 改为 `VACUUM INTO`：每天首次启动自动备份（保留 30 份），后台可「立即备份」「下载」「从备份恢复」 |
| 10 | 打包发布 | `bun run desktop:build`：建构建用数据库 → `next build`（standalone）→ 组装服务目录 → esbuild 编译主进程 → electron-builder 产出 `dmg`（arm64 / x64）与 NSIS `exe`（x64）→ GitHub Releases |
| 11 | 自动升级 | 见下节：Windows 用 `electron-updater` 从 GitHub Releases 下载并静默安装；macOS 提示并打开下载 |
| 12 | 配置导出 / 导入 | 后台「配置导出 / 导入」：金币比例、大模型设置、代码评测设置存成一个 JSON（`src/lib/settings-transfer.ts`），与网页版同一格式、可互相导入。API key 默认不导出，勾选后以明文写入；导入时用本机的 `secret.key` 重新加密；本机不存在的编译器路径改为自动检测 |

## 自动升级（v1.2.0 起）

程序启动后自动到 GitHub Releases（`DrWeiZhou/GESPLearner`，只看正式发布，草稿与预发布不算）检查新版本，也可以在菜单「帮助 → 检查更新…」手动检查。

| 平台 | 做法 |
| --- | --- |
| Windows | `electron-updater` 的 `NsisUpdater`（打进 `main.cjs`，不是运行时依赖）。发现新版本 → 提示「下载并安装 / 稍后 / 跳过此版本」→ 后台下载（任务栏显示进度，校验 `latest.yml` 里的 SHA-512）→ 提示「立即重启并升级 / 退出时再装」。安装是静默覆盖安装到原目录，完成后自动重新打开。没有代码签名证书，所以 `app-update.yml` 不写 `publisherName`，不做签名校验 |
| macOS | 没有 Apple 开发者证书，Squirrel.Mac 不接受 ad-hoc 签名的更新包，因此只做**检查**：调 GitHub API 取最新正式版，有新版本时提示并用浏览器下载对应芯片的 `.dmg` |

- **检查时机**：主窗口出现 10 秒后检查一次，之后每 6 小时一次；菜单「帮助 → 自动检查更新」可关闭。自动检查失败（国内网络连不上 GitHub 很常见）只写日志 `<数据目录>/logs/updater.log`，不打扰；手动检查失败才弹窗，并提供「打开下载页」。
- **设置**：`<数据目录>/update.json`（`autoCheck`、`skippedVersion`）。跳过某个版本后自动检查不再提示它，手动检查仍会提示。
- **升级前备份**：主进程记录上次运行的版本（`<数据目录>/last-version`）；版本变化且已有数据库时，给服务进程传 `GESP_UPGRADE_FROM`，服务在**执行迁移之前**先 `VACUUM INTO` 一份 `gesp-…-upgrade.db`（后台「数据备份」里显示为「升级前」）。
- **发布产物**：electron-builder 配了 `publish: github`（只为生成 `app-update.yml` 与 `latest.yml`，构建仍是 `--publish never`）。发布时除了三个安装包，还要上传 `latest.yml` 和 `…-win-x64-setup.exe.blockmap`（差量下载用）。
- **测试开关**：`GESP_UPDATE_URL` 把 Windows 的更新源换成一个普通 HTTP 目录（`generic` provider）；`GESP_UPDATE_UNATTENDED=1` 时不弹任何对话框，发现即下载并静默安装。只给 `desktop/update-smoke.cjs` 用：CI 在 Windows 上装好程序后，用本地 HTTP 服务伪造一个 99.0.0 版本（就是同一个安装包），验证「检查 → 下载 → 校验 → 退出 → 静默安装 → 自动重启」整条链路。

## 运行时结构

```
GESPLearner(.exe / .app)            Electron 主进程（desktop/main.ts → app.asar 里的 main.cjs）
 ├─ 启动画面 → 等 /api/health 就绪 → 主窗口 http://127.0.0.1:47831
 └─ utilityProcess: resources/server/server.js   Next.js standalone 服务
      ├─ node:sqlite ──> <数据目录>/gesp.db        启动时迁移 + 导入内置题库 + 每日自动备份
      └─ 本机编译器 ──> resources/toolchain/w64devkit/bin/g++.exe（Windows）
                       /opt/homebrew/bin/g++-N 或 /usr/bin/clang++（macOS）
```

- **端口固定为 47831**（被占用时才随机）：代码草稿存在 `localStorage`，它按「协议 + 主机 + 端口」隔离，端口一变草稿就看不到了。
- 传给服务进程的环境变量是白名单：开发者 shell 里的 `DATABASE_URL`、`SETTINGS_SECRET`、`CXX` 等不会漏进去。
- 服务进程意外退出时弹窗提供「重新启动 / 打开日志」；日志在 `<数据目录>/logs/server.log`。
- 程序目录可能只读（`Program Files`、签过名的 `.app`），所以关掉了 Next 的 ISR 落盘（`experimental.isrFlushToDisk: false`），
  重新生成的页面只留在内存里；所有可写的东西都在用户数据目录。

## 数据库层

- `src/db/sqlite.ts`：在 `node:sqlite` / `bun:sqlite` 上包一层 better-sqlite3 风格的接口（`prepare` / `run` / `all` / `get` / `raw` / `transaction`），
  直接复用 Drizzle 的 better-sqlite3 会话类；两个模块都用 `process.getBuiltinModule` 加载，打包器不会去解析 `bun:sqlite`。
- `src/db/index.ts`：打开数据库（WAL、`foreign_keys = ON`、`busy_timeout`），执行 `drizzle/` 里的迁移，然后 `bootstrapContent()` 导入内置题库，
  最后按需做每日备份；进程退出时关闭连接，把 WAL 合并回 `gesp.db`。
- `src/db/bootstrap.ts`：题库版本 = `data/papers`、`data/syllabus`、`data/tests` 文件内容的哈希，存在 `app_settings.content_version`。
  版本没变时启动只多一次查询；变了（程序升级带来新题）就幂等地重新导入，答题记录挂在不变的题目 id 上，不受影响。
- 事务一律同步：`seedPaper`、`seedSyllabus`、`rewardQuestions`、`spendCoins` 与交卷都写成 `db.transaction((tx) => { … .run() … })`，
  回调返回 Promise 会直接报错，从根上杜绝「另一个请求的语句落进这个事务」。
- 时间戳存毫秒整数（`timestamp_ms`），比较「未过期的会话」用数据库时钟 `strftime('%s','now') * 1000`（Cache Components 预渲染时不允许读 `new Date()`）。

## 跨平台注意

同一份服务端 bundle 在 macOS 上构建、发给 Windows 用，所以**判断平台必须在运行时**：Turbopack 会把应用代码里的
`process.platform` 替换成构建机器的值（`"darwin"`），`process.platform === "win32"` 的分支在 Windows 包里就整个没了。
统一用 `src/lib/platform.ts` 的 `isWindows()`（内部是 `os.platform()`）；构建脚本会检查 Windows 分支是否还在 bundle 里。

Windows 上 MinGW 工具链只认 ANSI 路径，而中国用户的用户名常是中文（`C:\Users\张三\`），默认安装目录与 `%TEMP%` 都在它下面：

- **编译器位置**：GCC 从自身可执行文件的真实路径推算库目录，中文路径会变成 `C:/??/…`，链接时找不到 `crt2.o`
  （目录联接没用，GCC 会解析回真实路径）。安装路径含非 ASCII 字符时，首次检测编译器时在 `C:\Users\Public\GESPLearner\gcc-<哈希>`
  用**硬链接**镜像一份工具链（瞬间完成、不占额外空间），不在同一个盘时改为复制一次（`lib/judge/compiler.ts`）。
- **临时文件**：评测工作目录在 `%TEMP%` 含中文时改到 `C:\Users\Public\GESPLearner`，并把编译器进程的 `TMP`/`TEMP` 指向它，
  GCC 的中间文件也就不会写进中文目录（`lib/judge/local.ts`）。

## 打包流程（`scripts/desktop/build.ts`）

1. `scripts/desktop/prepare-db.ts` 建一个带内置题库的构建用数据库，`next build` 预渲染页面时读它。
2. `next build` 输出到 `.next-desktop/`（独立的 `distDir`，不和正在运行的 `next dev` 抢 `.next`）。
   `outputFileTracingExcludes` 与 `turbopackIgnore` 注释保证 `data/`（本地数据库、备份、PDF）不会被文件追踪拷进安装包。
3. 组装 `dist-desktop/server/`：standalone + `static` + `public`（含 Monaco）+ `data/papers|syllabus` + `drizzle/`；
   符号链接解引用（NSIS 存不了链接），去掉 `sharp`（不用 `next/image`）和各平台的 canvas 二进制，最后检查没有 `.env`、`.db`、`secret.key` 混进来。
4. `dist-desktop/native/<平台>-<架构>/`：用 `npm pack`（校验 registry 的完整性哈希）取对应平台的 `@napi-rs/canvas-*`，
   electron-builder 按 `${arch}` 放进各自的安装包——这是唯一的原生模块，只在「更新题库」渲染 PDF 时用到。
5. Windows 编译器：下载固定版本的 w64devkit（校验 SHA-256），解压后只保留 C/C++ 编译所需（去掉 Fortran、32 位库、cmake、gdb、vim、
   busybox、源码和用不到的大型导入库），解压后约 290 MB；含编译器的 Windows 安装包约 200 MB。
6. esbuild 把 `desktop/main.ts` 打成 `dist-desktop/app/main.cjs`，配一个**没有依赖**的 `package.json`。
7. electron-builder（`desktop/electron-builder.cjs`）以 `dist-desktop/app` 为项目目录运行，否则它会把仓库的整个 `node_modules` 当依赖打进 asar；
   每个平台单独跑一次（`--arm64/--x64` 对同一次运行的所有平台生效）。macOS 没有开发者证书，`afterPack` 里做 ad-hoc 签名
   （Apple 芯片要求可执行文件至少有 ad-hoc 签名）；Windows 的图标与版本信息由 electron-builder 用纯 JS 写入，不需要 Wine。

产物：`dist-desktop/release/GESPLearner-<版本>-mac-arm64.dmg`、`…-mac-x64.dmg`、`…-win-x64-setup.exe`。

## 验证

- `desktop/smoke.cjs`：用安装好的程序自带的 Electron（`ELECTRON_RUN_AS_NODE=1`）跑——服务启动与题库导入、各页面、编译器检测、
  C++ 运行（`bits/stdc++.h` + 一百万层递归，验证 Windows 上的 256 MB 栈）、编译错误、提交参考程序得 AC、客观题判分与金币、
  手动与每日自动备份、GUI 程序自行拉起服务。数据目录与临时目录的路径都带中文。
- `.github/workflows/desktop-smoke.yml`：在 GitHub 的 Windows 机器上下载发布里的安装包，静默安装到 `C:\测试\GESP备考助手`，再跑上面的冒烟测试。
  推送 `v*` 标签时自动运行，也可手动指定版本。之后用系统 Node 跑 `desktop/update-smoke.cjs` 做自动升级的端到端测试（见上文「自动升级」）；
  正式发布后可手动运行并勾选 `github_check`，确认装好的程序能从真实的 GitHub 发布里查到这个版本。
- **发布流程**：`bun run desktop:build --mac --win` → 建草稿发布，上传三个安装包 + `latest.yml` + `…-win-x64-setup.exe.blockmap` →
  推 `v*` 标签触发上面的 Windows 测试 → 通过后发布草稿 → `gh workflow run desktop-smoke.yml --ref desktop -f tag=vX -f github_check=true`。

## 已知限制

- 没有代码签名证书：Windows 首次运行会有 SmartScreen 提示，macOS 需要在「隐私与安全性」里允许一次（README 有说明）。
- 本机评测按墙钟时间计时、不限制内存，是真实评测机的近似；需要严格评测时在「代码评测」里改用 Judge0。
- macOS 只能提示新版本、由用户自己下载 `.dmg` 替换（没有开发者证书就无法自动安装）；v1.1.0 及更早的版本没有升级检查，要手动装一次 v1.2.0。
