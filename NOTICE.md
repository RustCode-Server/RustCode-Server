# Third-party components

## vscweb/

This directory is a Web build of Microsoft VS Code (`code-oss` 1.107.0),
copyright Microsoft Corporation, distributed under the MIT License. The original license is at
<https://github.com/microsoft/vscode/blob/main/LICENSE.txt>.

This project makes only two changes, both documented in `vscweb/RUSTCODE_PATCHES.md`:

1. `out/vs/workbench/workbench.web.main.internal.js` inlines `vscweb/rustcode/rustcode-pty-bridge.js`
   so the stock Terminal panel uses this project's local PTY backend;
2. `favicon.ico` / `code-192.png` / `code-512.png` / `manifest.json` are replaced with RustCode brand assets.

## Go / Rust dependencies

`src-go` uses the standard library only; `src-rs` has zero third-party crates (see `src-rs/Cargo.lock`).
