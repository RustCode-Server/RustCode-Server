# lib/

This directory is for runtimes and prebuilt dependencies distributed with the project. **Do not rely on globally installed Node, Go, Rust or Bun by default.**

## 1. What the runtime actually needs

| Component | Needed at runtime | Notes |
| --- | --- | --- |
| Node.js / Bun | **No** | `vscweb/` is a prebuilt VS Code Web output; the browser loads it directly, the server executes no JS. |
| Go | **No** (runtime) / Yes (build) | `dist/rustcode-go` is a compiled static binary. |
| Rust | **No** (runtime) / Yes (build) | `dist/rustcode-server` is a compiled binary. |

In other words: **running `./build/start.sh` only needs `dist/rustcode-go`, `dist/rustcode-server` and the `vscweb/` directory.** No language toolchain is needed at runtime.

Build and verification also use Go and Rust only:

| Tool | Language | Purpose |
| --- | --- | --- |
| `dist/rustcode-patch` | Go | inline the pty bridge patch into the VS Code Web bundle (idempotent) |
| `dist/rustcode-icons` | Go | generate favicon / PWA icons from `vscweb/rustcode/brand/logo-master.png` |
| `dist/rustcode-verify` | Go | local verification: `pty` (protocol level) and `browser` (CDP-driven Chromium) |

No Python, Node.js or Bun is used for building or verification.

## 2. Dependencies distributed with the project

| Name | Version | Source | License | Location |
| --- | --- | --- | --- | --- |
| VS Code Web (code-oss uncompressed web build) | product `1.107.0` (`code-oss` version in `package.json`) | VS Code Web build derived from `YieldRay/code-oss` | MIT (VS Code itself) | `vscweb/` |
| xterm.js and other front-end dependencies | see `dependencies` / `bundledDependencies` in `vscweb/package.json` | bundled in `vscweb/node_modules/` | MIT | `vscweb/node_modules/` |

`vscweb/` is the stock Microsoft VS Code Web output; this project patches only one bundle in it (see `vscweb/RUSTCODE_PATCHES.md`).

## 3. Not distributed (build toolchains)

At this stage the Go and Rust toolchains are **not** placed under `lib/`. The versions used for local testing were:

| Tool | Tested version | How to get it |
| --- | --- | --- |
| Go | `go1.23.0 linux/amd64` | <https://go.dev/dl/> |
| Rust / Cargo | `rustc 1.100.0` / `cargo 1.100.0` | <https://rustup.rs/> |

For a fully self-contained build (no system toolchains), extract them to these paths; `build/build.sh` prefers them:

```
lib/toolchain/go/bin/go
lib/toolchain/cargo/bin/cargo
```

**About checksums:** these toolchains were not downloaded or verified by this project at this stage, so no SHA-256 values are listed here. Verify against the official `SHA256SUMS` from the vendor's release page, and never use binaries from unknown sources.

## 4. Why there are zero third-party code dependencies

- Go side: PTY is created directly via `/dev/ptmx` + `ioctl`, WebSocket is implemented by hand per RFC 6455 (`src-go/ws.go`), and `src-go/go.mod` has **no requires**.
- Rust side: HTTP, WebSocket, SHA-1, Base64 and JSON parsing are all implemented in this repository (`src-rs/src/*.rs`); `Cargo.toml` has an empty `[dependencies]` and builds with `cargo build --offline`.

The verification tools also use only the standard library: the WebSocket client is in `src-go/internal/wsclient/`, CDP interaction in `src-go/cmd/verify/`, and PNG scaling / ICO wrapping in `src-go/cmd/makeicons/`.

So neither side needs to reach a package registry, nor any prebuilt library from `lib/`.
