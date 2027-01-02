#!/bin/sh
# 纯 POSIX sh，Android 的 mksh 也能跑。Android 上如果没有 /bin/sh，就用: sh ./start.sh
# 用法：cd 到本目录后 ./start.sh
#       ./start.sh --desktop   以桌面模式启动（首页是桌面面板，IDE 以窗口形式打开）
DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR" || exit 1

if [ ! -x ./rustcode-go ]; then
  echo "[start][error] no executable rustcode-go in the current directory" >&2
  echo "             hint: do not place it under /sdcard (noexec); use \$HOME or /data/local/tmp" >&2
  exit 1
fi
if [ ! -f ./vscweb/index.html ]; then
  echo "[start][warning] vscweb/index.html is missing; the browser will get a 404" >&2
fi

mkdir -p logs
exec ./rustcode-go -config ./config/rustcode.json "$@"
