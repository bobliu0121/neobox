# 构建与打包

本文档描述 NeoBox 主程序与传感器监视器的本地构建流程。命令默认在仓库根目录执行。

## 1. 环境要求

| 组件 | 版本 | 用途 |
| --- | --- | --- |
| Node.js | 22+（含 npm） | 前端构建、Tauri CLI |
| Rust | 1.77.2+ | 主程序 |
| .NET SDK | 8+ | 构建 `monitor/NeoBoxMonitor.csproj`（net48） |
| WebView2 Runtime | Windows 10/11 自带或单独安装 | 运行 Tauri 窗口 |

`monitor/` 的目标框架是 .NET Framework 4.8。若 `dotnet build` 报缺少 targeting pack，请安装 .NET Framework 4.8 Developer Pack，或安装 Visual Studio Build Tools 的“.NET Framework 4.8 SDK”组件。

### Windows 双击编译

首次构建先在仓库根目录执行 `npm ci`。之后双击根目录的 [build.bat](../build.bat)，即可依次构建前端、传感器监视器和 Rust Release 主程序。任一步失败都会停止，窗口会保留结果，按任意键关闭。命令行或自动化调用可用 `build.bat --no-pause`。

- 主程序默认输出到 `C:\rust\target\release\neobox.exe`。脚本只编译，跳过便携目录和 ZIP，已有 `artifacts` 不受影响。
- `CARGO_HOME` 和 `CARGO_TARGET_DIR` 默认分别为 `C:\rust\CARGO_HOME` 和 `C:\rust\target`，已有环境变量优先。
- 仓库路径含中文时，脚本将本次编译所需的源码和资源复制到 `C:\rust\tmp` 下的独立临时目录，构建结束后自动清理。无需手动同步旧工作副本。

### Windows 图形构建工作台

双击根目录的 [build-gui.pyw](../build-gui.pyw) 可直接进入工作台，不打开控制台。再次双击会切回已有窗口。若系统未关联 `.pyw`，可用 [build-gui.bat](../build-gui.bat) 启动。需要带 Tkinter 的 Windows Python 3.10 或更高版本，无需安装第三方 Python 包。打开窗口不会执行编译。

在左侧输入目录或点击「浏览」，确认后设置会自动保存到 `%LOCALAPPDATA%\NeoBox\BuildGUI\paths.json`。点击「恢复默认」可回到工作台所在仓库和 `C:\rust`。

- **项目主目录** 应包含 `package.json`、`src-tauri/Cargo.toml` 和 `src-tauri/tauri.conf.json`。版本号、源码、前端、监视器和便携版都取自这个目录。构建脚本由工作台提供。
- **编译区** 用于存放 `CARGO_HOME`、`tmp` 和 `target`，主程序输出到该目录下的 `target\release\neobox.exe`。工作台按选择的编译区配置子进程，不修改系统环境变量。Windows GNU 工具链建议选择纯英文路径。

1. 默认编译前端、监视器和 Rust Release 主程序。取消前两项中的任一项会复用已有文件，相应的源码修改不会进入本次构建。缺少可复用文件时界面会提示。
2. 需要分发时勾选「打包便携版」，可另选「生成 ZIP」。每次打包使用独立的 `artifacts\gui-日期-时间-微秒\`，保留旧版产物。若中途停止打包，该目录可能只包含部分文件。
3. 点击「开始编译」或按 F5。完成后点击「打开输出目录」。停止按钮只终止本次构建进程组，关闭正在构建的窗口时会先询问。

CPU 为本次构建进程组占整机的比例，内存为进程组已提交的内存。界面还显示采样峰值和耗时。总进度与预计剩余时间均为估算，Cargo 提供任务计数时会显示实际完成数与总数。首次使用预设耗时，之后参考成功构建的分阶段耗时，分别记录 Rust 缓存存在和缺失的情况。记录保存在 `%LOCALAPPDATA%\NeoBox\BuildGUI\times.json`。

日志只在窗口内保留最近 6,000 行。可筛选警告和错误、关闭自动滚动或按 Ctrl+S 导出全部保留的日志。工作台依赖 [build_gui.py](../build_gui.py)、[scripts/build_runner.py](../scripts/build_runner.py) 和 [scripts/build-portable.ps1](../scripts/build-portable.ps1)，请保持仓库目录结构。

在仓库根目录运行 `python -B -m unittest -v scripts.test_build_gui` 可执行隔离测试。测试使用临时目录、模拟命令和隐藏窗口，不编译项目。

## 2. 前端

```bash
npm ci
npm run lint      # ESLint（Vite/React 配置）
npm run build     # tsc 类型检查 + vite 生产构建，输出 dist/
```

`npm run build:store` 使用 store 模式构建（`src/lib/build-flags.ts` 中的 `IS_STORE_BUILD` 会隐藏第三方软件获取入口）。商店版请使用该命令。

### 压缩器：terser + target esnext

生产构建固定使用 **terser** 压缩，并显式设置 `build.target: "esnext"`（见 `vite.config.ts`，`terser` 已在 `devDependencies` 中，`npm ci` 会自动安装）：

- **为什么不用 esbuild 压缩**：esbuild 的 Node API 在输入超过 1MB 时，会先把内容写入 `%TEMP%` 下的临时文件再立即删除。部分 Windows 环境（安全软件实时扫描、`TEMP` 指向受限目录、非官方 Node 构建等）会在这里拒绝删除，构建在 `rendering chunks` 之后报 `remove ...: Access is denied` 而中断。terser 是纯 JS 实现的压缩器，压缩阶段不再依赖 esbuild 的临时文件。
- **为什么是 esnext**：NeoBox 只运行在常青版 WebView2（Chromium）中，不需要把产物降级成旧语法；`target: "esnext"` 让 esbuild 不再对大于 1MB 的输出 chunk 做语法降级，避开同一类临时文件问题。
- **应急开关仍然保留**：设置环境变量 `NEOBOX_NO_ESBUILD=1` 会完全关闭压缩（`minify: false`，仍为 `target: "esnext"`），产物更大但功能一致，仅在 terser 也无法运行时作为临时出包手段：

  ```powershell
  $env:NEOBOX_NO_ESBUILD = "1"; npm run build
  ```

  该开关只对当前终端会话生效；恢复正式压缩请关闭该变量或新开终端。

## 3. 传感器监视器

```bash
npm run build:monitor
# 等价于：dotnet build monitor/NeoBoxMonitor.csproj -c Release
```

输出目录：`monitor/bin/Release/net48/`。主程序运行时会按以下顺序查找 `NeoBoxMonitor.exe`：

1. `<exe目录>/monitor/`
2. `<exe目录>/NeoBox/monitor/`
3. `<exe目录>/resources/monitor/`
4. `<exe目录>/monitor/bin/Release/net48/`
5. 开发环境下向上回溯项目根目录的 `monitor/bin/Release/net48/`

目标机器运行 `NeoBoxMonitor.exe` 需要 **.NET Framework 4.8**：Windows 10 1903 及以上已内置，1809 及更早版本需单独安装（应用内「运行库修复」在 build < 19042 的系统上使用 4.8 安装包，20H2 及以上使用 4.8.1）。缺少运行库时子进程无法启动，主程序的传感器/硬件详情功能会降级为空数据。

## 4. Rust 后端

```bash
cd src-tauri
cargo build --release --features custom-protocol
```

- **必须带 `--features custom-protocol`**：否则 release 版仍会使用 `devUrl`，启动后页面空白。
- 默认产物：`src-tauri/target/release/neobox.exe`。
- 设置 `CARGO_TARGET_DIR` 时，产物位于 `$CARGO_TARGET_DIR/release/neobox.exe`。

### Windows GNU 工具链注意（重要）

本仓库当前可在 MSYS2 `x86_64-pc-windows-gnu` 工具链下构建，但 GNU 工具链对非 ASCII 路径支持不完整，需要同时满足：

- **源码目录**使用纯 ASCII 路径。`tauri-winres` 调用 `windres` 编译 `src-tauri/icons/icon.ico` 时，如果仓库位于含中文的路径，会报 `windres: can't open icon file ...: Invalid argument`；此时请把仓库复制/克隆到 `C:\nexbox-src` 等 ASCII 目录构建。
- **CARGO_HOME** 使用纯 ASCII 路径。`ring` 的构建脚本会调用 `ar` 归档预编译对象；如果 `CARGO_HOME` 位于含中文的路径（例如 `C:\Users\明轩\.cargo`），`ar` 可能无法打开其中的 `.o` 文件，报：

```text
ar: ...ring...pregenerated...o: No such file or directory
error: failed to run custom build command for `ring`
```

解决方式：把 `CARGO_HOME` 指向纯 ASCII 目录（该目录会被自动初始化）：

```powershell
$env:CARGO_HOME = "C:\cargo-home"
$env:CARGO_TARGET_DIR = "C:\nexbox-target"
```

另外 `dlltool` 也有同样的问题：编译 `windows-sys` / `parking_lot_core` 时会尝试在
**target 目录**下生成 `.lib`，若 target 位于中文路径会直接失败：

```text
dlltool.exe: Can't create .lib file: C:\Users\<中文>\...\kernel32.dll_imports.lib: No such file or directory
error: could not compile `windows-sys`
```

因此 `CARGO_TARGET_DIR` 必须落在 ASCII 路径上。仓库提供了封装脚本，一次性处理路径检查、
`dist` 占位与 monitor 预构建：

```bash
bash scripts/build-in-rust.sh check   # 类型检查（日常用，最快）
bash scripts/build-in-rust.sh test    # Rust 单元测试
bash scripts/build-in-rust.sh build   # 完整构建
```

脚本默认使用 `C:\rust\target` 作为 target、复用 `~/.cargo` 作为依赖缓存；源码仍可留在
原位置，只需把 `CARGO_TARGET_DIR` 指向 ASCII 目录即可绕开 `windres` / `dlltool` / `ar`
三个工具的老问题。

### ASCII 编译区（源码与 target 分离，可选）

如果仓库位于含中文的路径，推荐准备一个纯 ASCII 编译区再构建。下面以 `C:\rust` 为示例占位，换成你自己的 ASCII 目录即可：

| 用途 | 示例路径 | 对应设置 |
| --- | --- | --- |
| 编译区根目录 | `C:\rust` | `build-in-rust.sh` 的 `RUST_AREA`（默认 `/c/rust`） |
| 源码工作区 | `C:\rust\work\neobox` | 仓库的完整 ASCII 副本 |
| Rust target | `C:\rust\target` | `CARGO_TARGET_DIR` |
| 依赖缓存 | `C:\cargo-home` | `CARGO_HOME`（首次使用会自动初始化并重新下载依赖） |

1. 把仓库复制（或 `git clone`）到 ASCII 源码区，之后的命令都在该副本中执行，不要混用原仓库与副本的 `dist/`、`monitor/` 产物。
2. 日常检查 / 测试：`bash scripts/build-in-rust.sh check`（或 `test`）。其 `build` 任务是带 `--features custom-protocol` 的 **debug** 构建，产物在 `<CARGO_TARGET_DIR>/debug/neobox.exe`，不生成 release，也不生成便携版。
3. 发布便携版：先在源码区完成真实前端构建（`npm run build`），再执行：

   ```powershell
   $env:CARGO_TARGET_DIR = "C:\rust\target"
   $env:CARGO_HOME = "C:\cargo-home"
   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-portable.ps1 -SkipFrontend
   ```

   脚本会从 `CARGO_TARGET_DIR` 读取 `release\neobox.exe` 并生成第 5 节所述的目录与 zip。

`scripts/sync-to-rust-area.sh` 是这种双目录布局的同步助手：它用强制复制把 `src/`、`src-tauri/src/`、`dist/` 同步到编译区，并核对自动提权已移除、提权卡片与新文案已进入前端产物等关键标记。脚本顶部的 `REPO` / `WORK` 是示例值，使用前请改为你的仓库路径与 ASCII 源码区路径；它只负责同步与核对，不会触发编译。

> 注意：`npm run build` 若因 esbuild 在受限环境下无法删除临时文件而失败，
> 该脚本会自动写入一个最小的 `dist/index.html` 占位——它只用于让 Tauri 的
> `generate_context!` 通过编译校验，**不是可运行的前端产物**，发布前仍需真实构建。

或在 Windows 上使用 MSVC 工具链（`rustup default stable-x86_64-pc-windows-msvc`）。

### GNU 构建的运行时 DLL

GNU 产物会动态依赖 `WebView2Loader.dll`。发布时必须把仓库根目录的 `WebView2Loader.dll` 放在 `neobox.exe` 同目录，否则程序启动失败。

## 5. 便携版（推荐用于本地分发）

```powershell
npm run build:portable
# 或
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-portable.ps1
```

脚本依次执行前端、监视器、Rust 构建，把运行时文件归集到便携目录，再默认打包成同名的 zip：

```text
artifacts/
  NeoBox-<version>-portable/        # 可直接运行的目录（内容与之前一致）
    neobox.exe
    WebView2Loader.dll
    monitor/               # NeoBoxMonitor.exe 及其依赖
    resources/             # src-tauri/resources
    power-plans/
    aq_registry/
    aq_registry_restore/
  NeoBox-<version>-portable.zip     # 由上面的目录打包，用于分发
```

`<version>` 取自 `src-tauri/tauri.conf.json`。zip 的条目直接位于压缩包根目录（没有外层文件夹），以 `/` 分隔路径、文件名按 UTF-8 写入，与历史发布包 `artifacts/NeoBox-<version>-portable.zip` 的结构一致；解压到任意独立目录后，`neobox.exe` 与运行时资源位于同一层即可直接运行。

zip 的写入方式（Windows PowerShell 5.1 自带 .NET `ZipArchive`，无需额外安装工具）：

- 先写入与 zip 同目录的临时文件 `NeoBox-<version>-portable.zip.tmp-<PID>`，全部条目写完并关闭后才替换正式 zip，避免留下半成品。
- 目标已存在（例如上一轮同名旧包）时用 `File.Replace` 做原子替换，成功后再清理备份；目标不存在时用同卷 `File.Move` 落位。其它版本的历史 zip 不会被触碰。
- 打包失败（例如某个资源文件被占用）会清理临时文件，已有旧 zip 保持不变，脚本以错误退出。
- 成功结束时打印输出目录、文件数与总大小，以及 zip 路径与大小。

`tauri.conf.json` 中 `bundle.active=false`，因此普通 `cargo build` 不会生成安装包，也不会自动把外部资源放到 exe 旁边；便携脚本负责这一步。

可用参数：

| 参数 | 作用 |
| --- | --- |
| `-SkipFrontend` | 跳过 `npm run build`，复用已有 `dist/` |
| `-SkipMonitor` | 跳过 `dotnet build`，复用已有监视器产物 |
| `-SkipZip` | 只生成便携目录，不生成也不更新 zip（已有 zip 原样保留） |
| `-OutputRoot <目录>` | 指定输出根目录，默认为仓库下的 `artifacts/`；目录与 zip 都写在这里 |

不传任何参数时行为与之前一致（前端 → 监视器 → Rust → 归集目录），只是最后额外生成 zip。若只需要目录、或 zip 正被其它程序占用时，可加 `-SkipZip`。

## 6. 常见问题

| 现象 | 原因 / 处理 |
| --- | --- |
| release 启动白屏、访问 127.0.0.1 | 漏加 `--features custom-protocol` |
| 启动提示缺少 `WebView2Loader.dll` | 未把根目录 DLL 放到 exe 同目录 |
| `ring` 构建失败、`ar` 找不到 `.o` | `CARGO_HOME` 含非 ASCII 路径，改用 ASCII 目录或 MSVC |
| 无硬件温度/风扇数据 | 未构建或未放置 `NeoBoxMonitor.exe`，检查第 3 节目的查找路径 |
| 前端 lint 失败 | 先 `npm ci`，确保使用仓库内的 ESLint 9 + typescript-eslint 配置 |
| 前端构建在 `rendering chunks` 后报 `remove ...: Access is denied` | esbuild 删除 `%TEMP%` 临时文件被拒；确认使用当前 `vite.config.ts`（terser 压缩），应急可设 `NEOBOX_NO_ESBUILD=1` 关闭压缩，见第 2 节 |
| 便携版 zip 生成失败、提示文件被占用 | 关闭正在读取该 zip 或目录内文件的程序（解压工具、杀软扫描等）后重试；旧 zip 在替换成功前保持原样，也可用 `-SkipZip` 只出目录 |

## 7. CI

`.github/workflows/ci.yml` 包含两个作业：

- `web`：`npm ci` → `npm run lint` → `npm run build`
- `tauri`：`npm ci` → 前端构建 → `dotnet build monitor` → `cargo check --features custom-protocol`
