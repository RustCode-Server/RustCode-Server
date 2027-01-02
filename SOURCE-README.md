# RustCode-Server source package

This is the **source code**. Everything needed to build is here; only the Go and Rust toolchains are external.

## About `vscweb/`

The full VS Code Web build is tracked in the Git repository, so a clone runs as-is:

```bash
git clone https://github.com/RustCode-Server/RustCode-Server
cd RustCode-Server
ls vscweb/index.html      # present: the complete front end
```

A lightweight source archive may omit the main `vscweb/` payload. In that case, clone the repository once and copy its `vscweb/` directory into this tree (or run the built `rustcode-patch` + `rustcode-icons` afterwards, which is idempotent).

## Layout

```
src-go/     Go: PTY sessions, WebSocket, Rust backend supervisor, built-in VCS backend
src-rs/     Rust: static server, /ws/pty forwarding, token checks, file API
build/      build.sh  build-matrix.sh  package-matrix.sh  start.sh  windows/  arm64/
config/     rustcode.json
tools/      unwind-stub / winstub (Windows cross-link symbol stubs)
lib/        toolchain placement notes
```

## Build (run from the project root)

```bash
./build/build.sh                                      # host Linux x64 -> dist/
./build/build-matrix.sh linux amd64                   # any matrix target -> dist-linux-amd64/
./build/build-matrix.sh linux arm64                   # fully static musl
./build/build-matrix.sh windows amd64                 # cross-compile -> dist-windows-amd64/
./build/package-matrix.sh                             # zip every built platform
```

Windows cross-builds additionally need:

```bash
rustup target add x86_64-pc-windows-gnullvm
export RUSTCODE_MINGW_ROOT=/path/to/mingw-root   # contains per-arch lib/libkernel32.a, or use RUSTCODE_MINGW_LIB=<...>/lib
```

## Go and Rust only

No Python / Node / Bun is invoked anywhere in the build chain. Patching, icon generation and verification are Go programs under `src-go/cmd/`; packaging uses `bash` + `zip`.
