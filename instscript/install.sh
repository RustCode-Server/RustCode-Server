#!/usr/bin/env bash
# RustCode-Server installer
#   1. Detect the CPU architecture from the machine itself and install the matching build;
#      unsupported architectures exit immediately with a red error.
#   2. Install into $RUSTCODE_PREFIX (default /opt/rustcode-server).
#   3. Create a launcher in $RUSTCODE_BIN_DIR (default /usr/bin) named rustcode-server,
#      which execs start.sh from the install directory and passes every argument through.
#
# This script lives on its own branch (ins) in the repository and can be used directly,
# no build required:
#   curl -fsSL https://raw.githubusercontent.com/oranedev-boop/Rust-Code-Server/ins/install.sh | sudo bash
#
# Usage:
#   sudo ./install.sh                    # auto source: local tree -> local zip -> GitHub Release -> JSDMirror
#   sudo ./install.sh --mirror https://cdn.jsdmirror.com   # custom mirror (jsDelivr compatible layout)
#   sudo ./install.sh --no-mirror        # skip mirrors, use GitHub only
#   sudo ./install.sh --from-zip /path/to/archive.zip      # use a specific archive
#   sudo ./install.sh --prefix /opt/rsc --bin-dir /usr/local/bin
#   ./install.sh --dry-run               # detect system, choose source, write nothing
#
# Environment: RUSTCODE_PREFIX / RUSTCODE_BIN_DIR (install locations)
#              RUSTCODE_VERSION / RUSTCODE_MIRROR (version and mirror base URL)
set -euo pipefail

RED=$'\033[31m'
GREEN=$'\033[32m'
YELLOW=$'\033[33m'
RESET=$'\033[0m'

err()  { printf '%sERROR: %s%s\n' "$RED" "$*" "$RESET" >&2; }
info() { printf '[install] %s\n' "$*"; }
warn() { printf '%s[install][warning] %s%s\n' "$YELLOW" "$*" "$RESET" >&2; }
ok()   { printf '%s[install] %s%s\n' "$GREEN" "$*" "$RESET"; }

usage() {
  sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
}

HERE="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
PREFIX="${RUSTCODE_PREFIX:-/opt/rustcode-server}"
BIN_DIR="${RUSTCODE_BIN_DIR:-/usr/bin}"
VERSION="${RUSTCODE_VERSION:-0.10}"
ZIP_ARG=""
DRY_RUN=0
GH_OWNER="oranedev-boop"
GH_REPO="Rust-Code-Server"
MIRROR_BASE="${RUSTCODE_MIRROR:-https://cdn.jsdmirror.com}"
RELEASE_BASE="https://github.com/${GH_OWNER}/${GH_REPO}/releases/download/v${VERSION}"
USE_MIRROR=1
case "$MIRROR_BASE" in ""|none|off|no) USE_MIRROR=0 ;; esac

while [ $# -gt 0 ]; do
  case "$1" in
    --prefix)   PREFIX="${2:?--prefix requires a directory}"; shift 2 ;;
    --bin-dir)  BIN_DIR="${2:?--bin-dir requires a directory}"; shift 2 ;;
    --from-zip) ZIP_ARG="${2:?--from-zip requires a file}"; shift 2 ;;
    --mirror)   MIRROR_BASE="${2:?--mirror requires a URL}"; USE_MIRROR=1
                case "$MIRROR_BASE" in ""|none|off|no) USE_MIRROR=0 ;; esac; shift 2 ;;
    --no-mirror) USE_MIRROR=0; shift ;;
    --dry-run)  DRY_RUN=1; shift ;;
    -h|--help)  usage; exit 0 ;;
    *) err "unknown argument: $1"; exit 2 ;;
  esac
done

# ---------- 1. System and architecture detection ----------
# Read only what the machine reports about itself: uname output, system files,
# the Android property store. Nothing is taken from the caller.
RAW_OS="$(uname -s 2>/dev/null || echo unknown)"
RAW_ARCH="$(uname -m 2>/dev/null || echo unknown)"

# Some Android kernels report nothing for the machine type; ask the system again.
case "$RAW_ARCH" in
  ""|unknown)
    if command -v getprop >/dev/null 2>&1; then
      RAW_ARCH="$(getprop ro.product.cpu.abi 2>/dev/null || echo unknown)"
    fi ;;
esac

# Distribution / runtime label, used in the log line only.
DISTRO=""
if [ "$RAW_OS" = "Linux" ]; then
  if [ -d "/data/data/com.termux/files/usr" ]; then
    DISTRO="Termux"
  elif [ -r /etc/os-release ]; then
    DISTRO="$(sed -n 's/^PRETTY_NAME=//p' /etc/os-release 2>/dev/null | head -n1 | tr -d '"')"
  elif [ -r /etc/issue ]; then
    DISTRO="$(head -n1 /etc/issue 2>/dev/null | tr -d '\\n \\l')"
  fi
fi

case "$RAW_OS" in
  Linux) ;;
  MINGW*|MSYS*|CYGWIN*|Windows*|windows*)
    win_url="${RELEASE_BASE}/RustCode-Server-Windows-x64.zip"
    ok "Windows detected. Archive: ${win_url}"
    printf '\n  Unpack it and run start.cmd, or do it from PowerShell:\n'
    printf '    Invoke-WebRequest -OutFile RustCode-Server-Windows-x64.zip "%s"\n' "$win_url"
    printf '    Expand-Archive .\\RustCode-Server-Windows-x64.zip -DestinationPath .\\RustCode-Server -Force\n'
    printf '    cd .\\RustCode-Server; .\\start.cmd --bind-addr 127.0.0.1:8765\n\n'
    exit 0 ;;
  *) err "this script supports Linux only (detected ${RAW_OS}); on Windows download RustCode-Server-Windows-x64.zip and run start.cmd"
     exit 1 ;;
esac

case "$RAW_ARCH" in
  x86_64|amd64)      PKG="linux-x64"; ABI_HINT="built from source (no prebuilt archive)" ;;
  aarch64|arm64)     PKG="arm64";     ABI_HINT="aarch64-unknown-linux-musl (Linux arm64 archive)" ;;
  *)
    err "The architecture doesn't support it"
    printf '%s      detected: %s (%s)\n' "$RED" "$RAW_ARCH" "$RAW_OS" >&2
    printf '%s      only x86_64 and aarch64 builds exist; for armv7, i686, riscv64, mips and others build your own.%s\n' "$RED" "$RESET" >&2
    exit 1 ;;
esac

if [ -n "$DISTRO" ]; then
  info "${RAW_OS} (${DISTRO}) / ${RAW_ARCH} -> target ${PKG} (${ABI_HINT})"
else
  info "${RAW_OS} / ${RAW_ARCH} -> target ${PKG} (${ABI_HINT})"
fi

# ---------- 2. Permission check ----------
if [ "$DRY_RUN" -eq 0 ] && [ "$(id -u)" -ne 0 ]; then
  case "$PREFIX$BIN_DIR" in
    /opt/rustcode-server/usr/bin)
      err "root is required to write ${PREFIX} and ${BIN_DIR}; run: sudo $0"
      exit 1 ;;
    *)
      warn "not running as root, will try to write ${PREFIX} and ${BIN_DIR}" ;;
  esac
fi

# ---------- 3. Choose an install source ----------
# Priority: explicit archive > local source tree > archive next to this script > Release > mirror.
SRC_KIND=""
SRC_PATH=""
FILE="RustCode-Server-${PKG}.zip"

if [ -n "$ZIP_ARG" ]; then
  [ -f "$ZIP_ARG" ] || { err "archive not found: $ZIP_ARG"; exit 1; }
  SRC_KIND="zip"; SRC_PATH="$ZIP_ARG"
elif [ -x "$HERE/dist/rustcode-go" ] && [ -f "$HERE/vscweb/index.html" ]; then
  SRC_KIND="tree"; SRC_PATH="$HERE"
else
  for cand in \
    "$HERE/RustCode-Server-${PKG}.zip" \
    "$HERE/RustCode-Server-${PKG%-x64}.zip"
  do
    if [ -f "$cand" ]; then SRC_KIND="zip"; SRC_PATH="$cand"; break; fi
  done
fi

# Remote candidates: the official Release link first, mirrors as fallback.
CANDIDATES=()
# Only two prebuilt archives are published: Linux arm64 and Windows x64.
case "$PKG" in
  arm64)    REL_URL="${RELEASE_BASE}/RustCode-Server-arm64.zip" ;;
  *)        REL_URL="" ;;
esac
if [ "$USE_MIRROR" -eq 1 ] && [ -n "$MIRROR_BASE" ]; then
  BASE="${MIRROR_BASE%/}"
  case "$BASE" in
    *cdn.jsdmirror.com*|*jsdmirror*)
      # jsDelivr layout: /gh/user/repo@ref/file
      for ref in "v${VERSION}" "master" "main"; do
        CANDIDATES+=("${BASE}/gh/${GH_OWNER}/${GH_REPO}@${ref}/${FILE}")
      done ;;
    *)
      # Self-hosted or other mirror: try both shapes.
      CANDIDATES+=("${BASE}/gh/${GH_OWNER}/${GH_REPO}@master/${FILE}")
      CANDIDATES+=("${BASE}/${FILE}") ;;
  esac
fi

if [ -z "$SRC_KIND" ] && [ -z "$REL_URL" ]; then
  err "no prebuilt archive for Linux x86_64: v${VERSION} publishes Linux arm64 and Windows x64 only"
  printf '%s      three options, pick one:\n' "$RED" >&2
  printf '%s        1) build here: cd src-rs && cargo build --release, then ./build/build.sh && sudo ./install.sh\n' "$RED" >&2
  printf '%s        2) build elsewhere: sudo ./install.sh --from-zip RustCode-Server-linux-x64.zip\n' "$RED" >&2
  printf '%s        3) grab a published archive: Linux arm64 -> %s/RustCode-Server-arm64.zip\n' "$RED" "$RELEASE_BASE" >&2
  printf '%s                                       Windows x64 -> %s/RustCode-Server-Windows-x64.zip%s\n' "$RED" "$RELEASE_BASE" "$RESET" >&2
  exit 1
fi

if [ -z "$SRC_KIND" ]; then
  CANDIDATES=("$REL_URL" ${CANDIDATES[@]+"${CANDIDATES[@]}"})
  SRC_KIND="remote"; SRC_PATH="$REL_URL"
fi

if [ "$SRC_KIND" = "remote" ]; then
  # Split archives: jsDelivr style mirrors cap a single file at 20MB, so large
  # archives are published as .part-a, .part-b, ... and joined here.
download_parts() {
  _u="$1"; _dir="$(dirname "$_u")"; _name="$(basename "$_u")"
  _acc="$TMP/pkg.concat"; : > "$_acc"; _n=0
  for _suf in a b c d e f g h i j k l m n o p q r s t u v w x y z; do
    _pu="$_dir/$_name.part-$_suf"
    if curl -fL --retry 1 --connect-timeout 12 -m 600 -o "$TMP/p.$_suf" "$_pu" 2>/dev/null && [ -s "$TMP/p.$_suf" ]; then
      cat "$TMP/p.$_suf" >> "$_acc"; _n=$((_n+1))
    else
      break
    fi
  done
  [ "$_n" -gt 0 ] || { rm -f "$_acc"; return 1; }
  [ "$(head -c2 "$_acc" 2>/dev/null)" = "PK" ] || { rm -f "$_acc"; return 1; }
  mv "$_acc" "$TMP/pkg.zip"
  unzip -tq "$TMP/pkg.zip" >/dev/null 2>&1
}

info "source: remote, ${#CANDIDATES[@]} candidate(s), Release first then mirrors"
else
  info "source: ${SRC_KIND} -> ${SRC_PATH}"
fi

if [ "$DRY_RUN" -eq 1 ]; then
  ok "dry run passed: ${RAW_ARCH} is installable, source ${SRC_KIND}, target ${PREFIX}"
  exit 0
fi

# ---------- 4. Stage the files ----------
TMP="$(mktemp -d "${TMPDIR:-/tmp}/rustcode-install.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

case "$SRC_KIND" in
  tree)
    STAGE="$TMP/stage"
    mkdir -p "$STAGE/dist" "$STAGE/config"
    cp -a "$HERE/dist/." "$STAGE/dist/"
    cp -a "$HERE/config/." "$STAGE/config/"
    cp -a "$HERE/vscweb" "$STAGE/vscweb"
    cp "$HERE/start.sh" "$STAGE/start.sh"
    [ -f "$HERE/README.md" ] && cp "$HERE/README.md" "$STAGE/README.md"
    ;;
  zip)
    unzip -q "$SRC_PATH" -d "$TMP/unzip"
    # Archives usually wrap everything in one top level directory.
    STAGE="$(find "$TMP/unzip" -maxdepth 1 -mindepth 1 -type d | head -n1)"
    [ -n "$STAGE" ] || STAGE="$TMP/unzip"
    ;;
  remote)
    GOT=""
    for u in "${CANDIDATES[@]}"; do
      info "downloading: ${u}"
      rm -f "$TMP/pkg.zip"
      if curl -fL --retry 2 --retry-delay 1 --connect-timeout 12 -m 600 \
              -o "$TMP/pkg.zip" "$u" 2>/dev/null \
         && [ -s "$TMP/pkg.zip" ] \
         && [ "$(head -c2 "$TMP/pkg.zip")" = "PK" ] \
         && unzip -tq "$TMP/pkg.zip" >/dev/null 2>&1; then
        GOT="$u"; break
      fi
      rm -f "$TMP/pkg.zip"
      info "whole archive unavailable, trying split parts: ${u}.part-a ..."
      if download_parts "$u"; then
        GOT="$u (split parts)"; break
      fi
      warn "source unavailable, moving on: ${u}"
    done
    if [ -z "$GOT" ]; then
      err "every download source failed"
      printf '%s      tried:\n' "$RED" >&2
      for u in "${CANDIDATES[@]}"; do printf '%s        - %s\n' "$RED" "$u" >&2; done
      [ -n "$REL_URL" ] && printf '%s      download manually: %s\n' "$RED" "$REL_URL" >&2
      printf '%s      or use: sudo ./install.sh --from-zip /path/to/archive.zip %s\n' "$RED" "$RESET" >&2
      exit 1
    fi
    ok "downloaded: ${GOT}"
    unzip -q "$TMP/pkg.zip" -d "$TMP/unzip"
    STAGE="$(find "$TMP/unzip" -maxdepth 1 -mindepth 1 -type d | head -n1)"
    [ -n "$STAGE" ] || STAGE="$TMP/unzip"
    ;;
esac

# Refuse to install half a package.
for must in rustcode-go rustcode-server; do
  if [ ! -x "$STAGE/dist/$must" ] && [ ! -x "$STAGE/$must" ]; then
    err "incomplete archive: missing executable $must"
    exit 1
  fi
done
[ -f "$STAGE/vscweb/index.html" ] || { err "incomplete archive: missing vscweb/index.html"; exit 1; }

# Normalise everything into dist/, the only layout start.sh accepts.
if [ ! -d "$STAGE/dist" ]; then
  mkdir -p "$STAGE/dist"
  for f in "$STAGE"/rustcode-*; do
    [ -f "$f" ] || continue
    case "$f" in *.json) continue ;; esac
    mv "$f" "$STAGE/dist/" 2>/dev/null || true
  done
fi
chmod +x "$STAGE/dist/"* 2>/dev/null || true

if [ ! -f "$STAGE/start.sh" ]; then
  cp "$HERE/start.sh" "$STAGE/start.sh" 2>/dev/null || {
    err "archive has no start.sh and none is available next to this script"
    exit 1
  }
fi
chmod +x "$STAGE/start.sh"

mkdir -p "$PREFIX"
# Keep existing logs/, replace everything else.
rm -rf "$PREFIX/dist" "$PREFIX/vscweb"
mkdir -p "$PREFIX/logs"
cp -a "$STAGE/." "$PREFIX/"
chmod +x "$PREFIX/dist/"* 2>/dev/null || true
chmod +x "$PREFIX/start.sh"

# ---------- 5. Create the rustcode-server command ----------
mkdir -p "$BIN_DIR"
cat > "$BIN_DIR/rustcode-server" <<EOF
#!/bin/sh
# Generated by the RustCode-Server installer: exec start.sh from the install
# directory and pass every argument through untouched.
exec "${PREFIX}/start.sh" "\$@"
EOF
chmod 0755 "$BIN_DIR/rustcode-server"

# ---------- 6. Self check ----------
if ! "$PREFIX/dist/rustcode-go" --version >/dev/null 2>&1; then
  err "self check failed: ${PREFIX}/dist/rustcode-go will not run (wrong architecture or missing libraries)"
  exit 1
fi

ok "installed"
printf '\n  install dir: %s\n' "$PREFIX"
printf '  command:     %s/rustcode-server\n\n' "$BIN_DIR"
printf '  start: rustcode-server\n'
printf '  example: rustcode-server --bind-addr 0.0.0.0:8765 --auth password --password YOUR_PASSWORD\n'
printf '  multi-address: rustcode-server --bind-addr 127.0.0.1:8765 --bind-addr 192.168.1.10:8765\n\n'
printf '  logs: %s/logs/\n' "$PREFIX"
