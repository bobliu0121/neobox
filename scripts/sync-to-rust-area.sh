#!/usr/bin/env bash
# 把仓库同步到 C:\rust 编译区，并逐项核对关键文件。
#
# 为什么单独写脚本：robocopy 的增量判断在本仓库多次出现「没有真正覆盖」的情况
# （曾导致编译区停留在旧 main.rs，构建出的 exe 仍带自动提权）。
# 这里一律用 cp -rf 强制覆盖，并在编译前断言关键标记，避免再拿到旧产物。
set -euo pipefail

REPO="/c/Users/明轩/Desktop/Git/neobox"
WORK="/c/rust/work/neobox"

echo "=== 强制同步源码 ==="
cp -rf "$REPO/src/." "$WORK/src/"
cp -rf "$REPO/src-tauri/src/." "$WORK/src-tauri/src/"
cp -rf "$REPO/dist/." "$WORK/dist/"
echo "同步完成"

fail() { echo "❌ $1" >&2; exit 1; }
ok()   { echo "✅ $1"; }

echo
echo "=== 逐项核对 ==="

# 1) 自动提权必须已移除
if grep -q "ensure_elevation" "$WORK/src-tauri/src/main.rs"; then
  fail "编译区 main.rs 仍含 ensure_elevation（旧代码）"
else
  ok "main.rs 无自动提权"
fi

# 2) 提权重启相关标记必须存在
grep -q "RELAUNCH_FLAG" "$WORK/src-tauri/src/lib.rs" \
  && ok "lib.rs 含 RELAUNCH_FLAG" || fail "lib.rs 缺 RELAUNCH_FLAG"
grep -q "ShellExecuteExW" "$WORK/src-tauri/src/lib.rs" \
  && ok "lib.rs 使用 ShellExecuteExW" || fail "lib.rs 未用 ShellExecuteExW"

# 3) 主页提权卡片
[ -f "$WORK/src/components/AdminRestartCard.tsx" ] \
  && ok "AdminRestartCard 存在" || fail "AdminRestartCard 缺失"
grep -q "AdminRestartCard" "$WORK/src/pages/HomePage.tsx" \
  && ok "HomePage 已引用" || fail "HomePage 未引用"

# 4) 前端产物包含新文案
grep -q "adminRestartCard" "$WORK/dist/assets/"index-*.js \
  && ok "dist 含 adminRestartCard" || fail "dist 缺新文案"

echo
echo "=== 全部核对通过，可以编译 ==="
