#!/usr/bin/env bash
# NeoBox 在 C:\rust 的编译区脚本。
#
# 为什么需要独立编译区：Windows GNU 工具链下 dlltool 无法处理含中文的源码路径
# （`C:\Users\明轩\...`），会报 "Can't create .lib file ... No such file or directory"。
# 把 target 放到纯 ASCII 路径即可绕开，源码本身可以不做备份/复制。
#
# 用法：
#   scripts/build-in-rust.sh check     # 只做类型检查（最快，日常用）
#   scripts/build-in-rust.sh test      # 跑 Rust 单元测试
#   scripts/build-in-rust.sh build     # 完整构建
#
# 环境变量：
#   NEOBOX_SRC    源码目录（默认当前仓库根）
#   RUST_AREA     编译区根目录（默认 C:\rust）
#   CARGO_HOME    依赖缓存（默认复用用户已有的 ~/.cargo，避免重复下载）
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${NEOBOX_SRC:-$REPO_ROOT}"
AREA="${RUST_AREA:-/c/rust}"
TASK="${1:-check}"

# 源码与 target 必须都落在 ASCII 路径上，否则 dlltool / ring 会失败
to_win_path() { command -v cygpath >/dev/null 2>&1 && cygpath -w "$1" || echo "$1"; }
SRC_WIN="$(to_win_path "$SRC")"
if printf '%s' "$SRC_WIN" | grep -qP '[^\x00-\x7F]'; then
  echo "错误：源码路径含非 ASCII 字符：$SRC_WIN" >&2
  echo "请把仓库放到纯英文路径，或设置 NEOBOX_SRC 指向 ASCII 副本。" >&2
  exit 1
fi

export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$AREA/target}"
export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}"
mkdir -p "$CARGO_TARGET_DIR"

# tauri 的 generate_context! 要求前端产物已存在；缺失时先做一次最小占位，
# 否则会在 proc macro 阶段直接报 "frontendDist ... doesn't exist"。
if [ ! -f "$SRC/dist/index.html" ]; then
  echo "==> dist/index.html 缺失，写入最小占位（仅用于编译校验，不是可运行产物）"
  mkdir -p "$SRC/dist"
  printf '<!doctype html><html><head><meta charset="UTF-8"><title>NeoBox</title></head><body><div id="root"></div></body></html>\n' \
    > "$SRC/dist/index.html"
fi

# monitor 的 Release 产物是 tauri.conf.json 的 resources 之一，缺了 build.rs 会 panic
if [ ! -d "$SRC/monitor/bin/Release/net48" ]; then
  echo "==> 构建 C# 监视器（resources 依赖它的输出）"
  (cd "$SRC" && dotnet build monitor/NeoBoxMonitor.csproj -c Release --nologo)
fi

cd "$SRC/src-tauri"
case "$TASK" in
  check) echo "==> cargo check（target=$CARGO_TARGET_DIR）"; cargo check --offline --features custom-protocol ;;
  test)  echo "==> cargo test（target=$CARGO_TARGET_DIR）";  cargo test --offline --features custom-protocol --lib ;;
  build) echo "==> cargo build（target=$CARGO_TARGET_DIR）"; cargo build --offline --features custom-protocol ;;
  fetch) echo "==> cargo fetch（首次需要联网补齐依赖）"; cargo fetch ;;
  *) echo "未知任务：$TASK（可用：check|test|build|fetch）" >&2; exit 2 ;;
esac
