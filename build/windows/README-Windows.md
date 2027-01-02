# RustCode-Server · Windows package

This directory is a runnable Windows package. It uses only components shipped with Windows; no Go / Rust / Node / Python installation is needed. The same layout is used for `windows-amd64`, `windows-arm64` and `windows-386` archives.

```
RustCode-Server-windows-<arch>/
  bin\
    rustcode-server.exe   Rust: static file server + WebSocket forwarding (/ws/pty)
    rustcode-go.exe       Go: session and PTY management (ConPTY on Windows)
    rustcode-patch.exe    patch vscweb (idempotent)
    rustcode-icons.exe    generate brand icons (optional)
    rustcode-verify.exe   verification tool (optional)
  config\rustcode.json    ports, network mode, shell, static directory
  start.bat               start script (supports --desktop)
  logs\                   runtime logs (created automatically, English text)
  vscweb\                 front end (already patched + brand icons)
```

## 1. Requirements

- Windows 10 1809 or later, or Windows 11 (ConPTY exists from 1809)
- Matching architecture: amd64, arm64 or x86 (386)

## 2. Front end directory (included)

`vscweb\` inside the package is already the complete front end and works out of the box.

Only if you replace the front end with another VS Code Web build do you need to run the patch tool (idempotent):

```
bin\rustcode-patch.exe
bin\rustcode-icons.exe
```

## 3. Start

Double-click `start.bat`, or from a terminal:

```
start.bat
start.bat --desktop
```

The console prints the access URLs with a token, for example:

```
RustCode-Server 2.3.0 listening on 0.0.0.0:8765
Access URL: http://192.168.1.23:8765/?token=xxxxxxxx
Access URL: http://127.0.0.1:8765/?token=xxxxxxxx
```

The LAN address lets phones, tablets and other computers on the same network open the same IDE (it is not limited to the local machine). The token changes on every start unless `security.fixed_token` is configured.

## 4. Network mode

`network.mode` in `config\rustcode.json`:

| Value | Meaning |
| --- | --- |
| `loopback` | listen on 127.0.0.1 only, local machine only |
| `lan` | listen on 0.0.0.0, reachable on the local network (default) |
| `any` | listen on 0.0.0.0, potentially reachable from the internet (keep the token secret) |

`lan` / `any` require `security.token = true`; otherwise the server refuses to start.

Windows Firewall prompts on first run. Allow `rustcode-server.exe` on private networks, or LAN devices cannot connect.

## 5. Which shell the terminal uses

Default is `cmd.exe`. To use PowerShell 7:

```json
"windows_shell": "C:\\Program Files\\PowerShell\\7\\pwsh.exe"
```

The Windows terminal runs over ConPTY, so full-screen programs such as `vim`, `top` (GOW/Cygwin) and `ssh` work.

## 6. Known limitations (read first)

- **The Windows side has not been run on real Windows hardware by the maintainer**: it is cross-compiled on Linux into PE32+ executables. If the terminal does not work on first run, check `logs\go.log` (English logs) and share the error.
- Rust binaries link with `panic=abort` plus symbol stubs (`tools/unwind-stub`), so a Rust panic exits the process instead of unwinding; Go detects the child exit and logs it.
- One Rust process serves static files and forwards `/ws/pty`; Go listens on 127.0.0.1 only and is never exposed.
- `vscweb` included in the package already has the terminal bridge patch and brand icons; if replaced with stock files, rerun `bin\rustcode-patch.exe`.

## 7. Rebuild from source

From the project root (needs Go, Rust, and the MSYS2 mingw import libraries):

```
bash build/build-matrix.sh windows amd64
bash build/package-matrix.sh windows amd64
```

Windows can build natively too: install rustup + Go + MSYS2, set `RUSTCODE_MINGW_LIB=C:\msys64\mingw64\lib`, then run the same script. When using the MSVC toolchain, switch the target to `x86_64-pc-windows-msvc` and drop the `-L` related flags.
