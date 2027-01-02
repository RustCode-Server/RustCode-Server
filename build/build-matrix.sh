#!/usr/bin/env bash
# RustCode-Server 多平台矩阵构建脚本。必须在项目根目录执行：
#   ./build/build-matrix.sh <os> <arch>
#   os   : linux | windows
#   arch : amd64 | arm64 | armv7 | 386（windows 不提供 armv7）
#
# 产物（全部静态，目标机不需要任何运行时）：
#   dist-<os>-<arch>/             Linux：二进制平铺在根目录
#     rustcode-go                 PTY / 会话服务
#     rustcode-server             Rust 静态资源服务 + /ws/pty 转发
#     rustcode-patch              给 vscweb 打补丁
#     rustcode-icons              生成品牌图标
#     rustcode-verify             验收工具
#     config/rustcode.json        配置
#     start.sh / README-*.md      启动脚本与说明
#   dist-windows-<arch>/          Windows：二进制放 bin/，带 start.bat
#
# 交叉链接方式：
#   Linux   : rust-lld 自包含（-C link-self-contained=yes），musl 目标全静态
#   Windows : rust-lld + 自包含 crt + MSYS2 的导入库（libkernel32.a 等）
#             + tools/unwind-stub（_Unwind_* 桩）+ tools/winstub（__mingw_oldexcpt_handler
#               / _gnu_exception_handler，i686 另补 ___chkstk_ms）
#
# 前置条件：
#   rustup target add <见下>
#     linux/amd64  x86_64-unknown-linux-musl
#     linux/arm64  aarch64-unknown-linux-musl
#     linux/armv7  armv7-unknown-linux-musleabihf
#     linux/386    i686-unknown-linux-musl
#     windows/amd64  x86_64-pc-windows-gnullvm
#     windows/arm64  aarch64-pc-windows-gnullvm
#     windows/386    i686-pc-windows-gnullvm
#   Windows 导入库：用 RUSTCODE_MINGW_ROOT 指向一个根目录，脚本按 arch 在这些候选里挑
#     含 libkernel32.a 的 lib 目录：
#       $ROOT/amd64/lib  $ROOT/x64/mingw64/lib
#       $ROOT/386/lib    $ROOT/x86/mingw32/lib
#       $ROOT/arm64/lib  $ROOT/arm64/clangarm64/lib
#     也可以单架构指定 RUSTCODE_MINGW_LIB=<...>/lib。
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

OS="${1:-}"
ARCH="${2:-}"
TAG="$OS-$ARCH"

log() { printf '[build-%s] %s\n' "$TAG" "$*"; }
die() { printf '[build-%s][error] %s\n' "$TAG" "$*" >&2; exit 1; }

[ -n "$OS" ] && [ -n "$ARCH" ] || die "usage: ./build/build-matrix.sh <linux|windows> <amd64|arm64|armv7|386>"
[ -f "$ROOT_DIR/vscweb/index.html" ] || die "vscweb/index.html not found"
[ -d "$ROOT_DIR/lib" ] || die "lib/ directory not found"

# ---------- 0. 目标映射 ----------
GOOS=""
GOARCH=""
# 默认离线构建；CI 上无本地 crates 缓存时用 RUSTCODE_CARGO_OFFLINE="" 放开
OFFLINE="${RUSTCODE_CARGO_OFFLINE---offline}"
GOARM=""
RUST_TARGET=""
ERE=""
case "$OS/$ARCH" in
  linux/amd64)  GOOS=linux   GOARCH=amd64 RUST_TARGET=x86_64-unknown-linux-musl ;;
  linux/arm64)  GOOS=linux   GOARCH=arm64 RUST_TARGET=aarch64-unknown-linux-musl ;;
  linux/armv7)  GOOS=linux   GOARCH=arm   GOARM=7 RUST_TARGET=armv7-unknown-linux-musleabihf ;;
  linux/386)    GOOS=linux   GOARCH=386   RUST_TARGET=i686-unknown-linux-musl ;;
  windows/amd64) GOOS=windows GOARCH=amd64 RUST_TARGET=x86_64-pc-windows-gnullvm ;;
  windows/arm64) GOOS=windows GOARCH=arm64 RUST_TARGET=aarch64-pc-windows-gnullvm ;;
  windows/386)   GOOS=windows GOARCH=386   RUST_TARGET=i686-pc-windows-gnullvm ;;
  *) die "unsupported combination: $OS/$ARCH (armv7 is not available for windows)" ;;
esac
ERE="$(printf '%s' "$RUST_TARGET" | tr 'a-z-' 'A-Z_')"
log "target: $GOOS/$GOARCH${GOARM:+/GOARM=$GOARM}  Rust: $RUST_TARGET"

# ---------- 1. 工具链 ----------
GO_BIN=""
if [ -x "$ROOT_DIR/lib/toolchain/go/bin/go" ]; then
  GO_BIN="$ROOT_DIR/lib/toolchain/go/bin/go"
elif command -v go >/dev/null 2>&1; then
  GO_BIN="$(command -v go)"
else
  die "Go toolchain not found"
fi

CARGO_BIN=""
if [ -x "$ROOT_DIR/lib/toolchain/cargo/bin/cargo" ]; then
  CARGO_BIN="$ROOT_DIR/lib/toolchain/cargo/bin/cargo"
elif [ -x "$HOME/.cargo/bin/cargo" ]; then
  CARGO_BIN="$HOME/.cargo/bin/cargo"
elif command -v cargo >/dev/null 2>&1; then
  CARGO_BIN="$(command -v cargo)"
else
  die "cargo not found"
fi
CARGO_DIR="$(cd "$(dirname "$CARGO_BIN")" && pwd)"
RUSTC_BIN="$CARGO_DIR/rustc"
[ -x "$RUSTC_BIN" ] || RUSTC_BIN="$(command -v rustc || true)"
[ -x "$RUSTC_BIN" ] || die "rustc not found (not next to cargo either)"

log "Go: $GO_BIN"
log "Cargo: $CARGO_BIN"
log "Rustc: $RUSTC_BIN"

# ---------- 2. 输出目录 ----------
OUT="$ROOT_DIR/dist-$TAG"
rm -rf "$OUT"
mkdir -p "$OUT" "$ROOT_DIR/build/.cache"

if [ "$OS" = "windows" ]; then
  BINDIR="$OUT/bin"
  mkdir -p "$BINDIR"
  EXE=".exe"
else
  BINDIR="$OUT"
  EXE=""
fi

# ---------- 3. Go ----------
go_build() { # $1=输出文件名  $2=包路径（"." 或 ./cmd/xxx）
  local out="$1" pkg="$2"
  (
    cd "$ROOT_DIR/src-go"
    env CGO_ENABLED=0 GOOS="$GOOS" GOARCH="$GOARCH" ${GOARM:+GOARM=$GOARM} \
      "$GO_BIN" build -trimpath -ldflags "-s -w" -o "$BINDIR/$out" "$pkg"
  )
}

log "building Go: rustcode-go"
go_build "rustcode-go$EXE" "."
go_build "rustcode-patch$EXE" "./cmd/patchweb"
go_build "rustcode-icons$EXE" "./cmd/makeicons"
go_build "rustcode-verify$EXE" "./cmd/verify"

# ---------- 4. Rust ----------
RUST_STUB="$ROOT_DIR/build/.cache/$RUST_TARGET"
mkdir -p "$RUST_STUB"

if [ "$OS" = "linux" ]; then
  log "building Rust: $RUST_TARGET (fully static musl)"
  (
    cd "$ROOT_DIR/src-rs"
    env "CARGO_TARGET_${ERE}_LINKER=rust-lld" \
        RUSTFLAGS="-C linker=rust-lld -C link-self-contained=yes" \
      "$CARGO_BIN" build --release $OFFLINE --target "$RUST_TARGET"
  )
  cp "$ROOT_DIR/src-rs/target/$RUST_TARGET/release/rustcode-server" "$BINDIR/rustcode-server"
  chmod +x "$BINDIR"/rustcode-*
else
  # ---- Windows 导入库 ----
  MINGW_ROOT="${RUSTCODE_MINGW_ROOT:-}"
  MINGW_LIB="${RUSTCODE_MINGW_LIB:-}"
  if [ -z "$MINGW_LIB" ]; then
    # 按当前架构决定候选顺序，绝不跨架构混用导入库
    case "$ARCH" in
      amd64) CAND="amd64/lib x64/mingw64/lib x86_64-w64-mingw32/lib" ;;
      arm64) CAND="arm64/lib arm64/clangarm64/lib aarch64-w64-mingw32/lib" ;;
      386)   CAND="386/lib x86/mingw32/lib i686-w64-mingw32/lib" ;;
      *)     CAND="" ;;
    esac
    for rel in $CAND; do
      if [ -n "$MINGW_ROOT" ] && [ -f "$MINGW_ROOT/$rel/libkernel32.a" ]; then
        MINGW_LIB="$MINGW_ROOT/$rel"; break
      fi
      if [ -f "/usr/$rel/libkernel32.a" ]; then MINGW_LIB="/usr/$rel"; break; fi
    done
    if [ -z "$MINGW_LIB" ] && [ "$ARCH" = "amd64" ] && [ -f "/tmp/mingw/mingw64/lib/libkernel32.a" ]; then
      MINGW_LIB="/tmp/mingw/mingw64/lib"
    fi
  fi
  [ -n "$MINGW_LIB" ] && [ -f "$MINGW_LIB/libkernel32.a" ] || \
    die "Windows import library (libkernel32.a) not found. Set RUSTCODE_MINGW_ROOT=<root> or RUSTCODE_MINGW_LIB=<...>/lib"
  log "Windows import libraries: $MINGW_LIB"

  # ---- _Unwind_* 桩（libunwind.a）----
  log "building _Unwind_* stub -> $RUST_STUB/libunwind.a"
  (
    cd "$ROOT_DIR/tools/unwind-stub"
    RUSTFLAGS="-C panic=abort" "$CARGO_BIN" build --release $OFFLINE --target "$RUST_TARGET" >/dev/null
  )
  cp "$ROOT_DIR/tools/unwind-stub/target/$RUST_TARGET/release/libunwind_stub.a" "$RUST_STUB/libunwind.a"

  # ---- __mingw_oldexcpt_handler / _gnu_exception_handler（i686 另含 ___chkstk_ms）----
  log "building Windows CRT shim -> $RUST_STUB/winstub.o"
  "$RUSTC_BIN" --edition 2021 --crate-name winstub --crate-type lib --emit=obj \
    -C panic=abort -C opt-level=2 --target "$RUST_TARGET" \
    "$ROOT_DIR/tools/winstub/src/lib.rs" -o "$RUST_STUB/winstub.o"

  log "building Rust: $RUST_TARGET (gnullvm + self-contained crt)"
  (
    cd "$ROOT_DIR/src-rs"
    RUSTFLAGS="-C linker=rust-lld -C link-self-contained=yes -C panic=abort \
      -L $RUST_STUB -L $MINGW_LIB -C link-arg=$RUST_STUB/winstub.o" \
      "$CARGO_BIN" build --release $OFFLINE --target "$RUST_TARGET"
  )
  cp "$ROOT_DIR/src-rs/target/$RUST_TARGET/release/rustcode-server.exe" "$BINDIR/rustcode-server.exe"
fi

# ---------- 5. 配置与启动脚本 ----------
if [ "$OS" = "linux" ]; then
  mkdir -p "$OUT/config"
  cp "$ROOT_DIR/build/arm64/rustcode.json" "$OUT/config/rustcode.json"
  cp "$ROOT_DIR/build/arm64/start.sh" "$OUT/start.sh"
  cp "$ROOT_DIR/build/README-ARM64.md" "$OUT/README.md"
  chmod +x "$OUT/start.sh"
else
  mkdir -p "$OUT/config"
  cp "$ROOT_DIR/build/windows/rustcode.json" "$OUT/config/rustcode.json"
  cp "$ROOT_DIR/build/windows/start.bat" "$OUT/start.bat"
  cp "$ROOT_DIR/build/windows/README-Windows.md" "$OUT/README.md"
fi

# ---------- 6. 自检 ----------
log "artifacts:"
ls -lh "$BINDIR"
log "file types:"
for f in "$BINDIR"/rustcode-*; do
  printf '  %-26s ' "$(basename "$f")"
  if command -v file >/dev/null 2>&1; then file -b "$f" | cut -c1-96; else echo "(no file)"; fi
done
log "done: $OUT"
