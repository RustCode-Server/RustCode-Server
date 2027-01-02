#!/usr/bin/env bash
# RustCode-Server 多平台批量打包。必须在项目根目录执行：
#   ./build/package-matrix.sh                 打全部已构建平台
#   ./build/package-matrix.sh linux amd64     只打一个
#
# 包内结构（zip 顶层目录 = 包名）：
#   RustCode-Server-<os>-<arch>/
#     [linux]  rustcode-go rustcode-server rustcode-patch rustcode-icons rustcode-verify
#              config/rustcode.json start.sh README.md vscweb/ logs/
#     [windows] bin/*.exe config/rustcode.json start.bat README.md vscweb/ logs/
#
# 只依赖 bash + zip。构建产物由 build/build-matrix.sh 生成，本脚本只负责叠加 vscweb 与压缩。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

log() { printf '[package-matrix] %s\n' "$*"; }
die() { printf '[package-matrix][error] %s\n' "$*" >&2; exit 1; }

ALL=(
  "linux amd64"
  "linux arm64"
  "linux armv7"
  "linux 386"
  "windows amd64"
  "windows arm64"
  "windows 386"
)

pack_one() { # $1=os  $2=arch
  local os="$1" arch="$2"
  local src="$ROOT/dist-$os-$arch"
  local name="RustCode-Server-$os-$arch"
  local zipf="$ROOT/$name.zip"

  if [ ! -d "$src" ]; then
    log "skipping $name (no $src; run ./build/build-matrix.sh $os $arch first)"
    return 0
  fi
  [ -f "$ROOT/vscweb/index.html" ] || die "vscweb/index.html not found"

  local tmp
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/rcs-matrix.XXXXXX")"
  log "packaging $name"
  cp -a "$src" "$tmp/$name"
  cp -a "$ROOT/vscweb" "$tmp/$name/vscweb"
  mkdir -p "$tmp/$name/logs"

  # 包内不许出现构建缓存/源码残留
  rm -rf "$tmp/$name/build" "$tmp/$name/src-rs" "$tmp/$name/src-go" 2>/dev/null || true
  # Linux 包补可执行位
  if [ "$os" = "linux" ]; then
    chmod +x "$tmp/$name"/rustcode-* "$tmp/$name/start.sh"
  fi

  rm -f "$zipf"
  # node_modules 只是 vscweb 的构建依赖，运行时用不到，不进包（省 49MB）
  ( cd "$tmp" && zip -qr -9 "$zipf" "$name" -x "$name/vscweb/node_modules/*" )
  rm -rf "$tmp"
  log "  -> $(basename "$zipf")  $(du -h "$zipf" | cut -f1)"
}

if [ "$#" -ge 2 ]; then
  pack_one "$1" "$2"
else
  for pair in "${ALL[@]}"; do
    pack_one $pair
  done
fi

log "all platform packages:"
ls -lh "$ROOT"/RustCode-Server-*.zip 2>/dev/null || true
