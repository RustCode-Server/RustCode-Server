# RustCode-Server

A self-hosted web IDE server with a **stock VS Code Web front end**: **Rust** serves static files and forwards WebSocket traffic, and **Go** manages PTYs and shell lifetimes. Everything runs as static binaries — no Node.js, no `node_modules`, no JS runtime.

> PTY ≠ TTY. The code, variable names, protocol fields and docs in this project always use `pty`.

## Why it is faster than upstream code-server

Upstream code-server is a **Node process**: HTTP, WebSocket, static files and the terminal all share one event loop, and the terminal depends on the native `node-pty` module. This project removes that layer entirely:

| Stage | Upstream code-server | RustCode-Server |
| --- | --- | --- |
| Static files | Node `fs.createReadStream` + stream pipeline | Rust `open`/`read`/`write` straight to the socket |
| Terminal | native `node-pty` module + Node callbacks | Go `read`/`write` directly on the pty master fd |
| Forwarding | multiple hops inside one process | Rust `/ws/pty` ↔ Go `/pty`, a fixed two-hop path |
| Runtime | Node + `node_modules` required | static binaries, no interpreter, no dependencies |
| Extension host | separate process | not started |

No JS runtime, no GC pauses, no `node_modules` resolution, and no event loop queueing a 28.7 MB `workbench.web.main.internal.js` behind terminal byte streams.

**About the "3.5× faster" figure:** it comes from the author's own measurement against upstream code-server on the author's machine. This repository contains no built-in benchmark and does not claim it as a universal result. For reproducible numbers, run `src-go/cmd/bench` (not yet included).

## Features

- **Stock VS Code Web UI** — the real VS Code workbench (Explorer, editor, Terminal panel, Source Control, extensions gallery via Open VSX), served locally.
- **Built-in file manager** — folder and file access operates on the **server's** filesystem. "Open Folder" / "Open File" show a light path picker above the editor; the Explorer shows only the opened workspace. Browser refreshes never lose the workspace because nothing depends on the client's filesystem.
- **Built-in Git and SVN** — clone, stage, commit, tag, push and init from the Source Control view, implemented by the bundled Go engine (`go-git` for Git, HTTP-DAV for SVN). The target machine does not need `git` or `svn` installed.
- **Run and preview inside the editor** — press ▶ to build/run supported languages; HTML/XHTML/MHTML files render in a built-in preview with relative assets resolved; GUI programs can run on a virtual display (Xvfb).
- **Interface languages** — switch in Settings without reloading the page (SPA in-place switch) and the choice persists. Default is English; Simplified Chinese translates the full editor shell as well as the custom UI; the picker lists ~185 languages grouped by region.
- **Themes** — light and dark color themes (Light Modern, Light+, Dark Modern, Dark+, Monokai, Solarized, Quiet Light, Abyss, Kimbie, Seti and more) switch for real and survive a refresh.
- **Desktop mode** — `./start.sh --desktop` turns the home page into a desktop-style panel (start menu, taskbar, clock, draggable/resizable/minimizable windows) with the IDE opened in a window; `start.bat --desktop` does the same on Windows.
- **Seven platform packages** — Windows and Linux on amd64, arm64, armv7 (Linux only) and 386, plus a source archive. Every runtime package bundles the complete `vscweb/` front end and runs straight after extraction.

## Architecture

```
VS Code Web Terminal panel
              ↕
       xterm.js terminal
              ↕
       WebSocket /ws/pty           (Rust, default 127.0.0.1:8765; loopback/LAN/public)
              ↕
          Rust backend
              ↕
   loopback WebSocket ws://127.0.0.1:8766/pty   (plain forwarding, no decoding)
              ↕
        Go PTY service
              ↕
      local shell and child processes
```

## Repository layout

```
RustCode-Server/
├── build/          build, packaging and start scripts
├── config/         rustcode.json (single source of configuration)
├── docs/           project website (GitHub Pages)
├── instscript/     install.sh helper
├── lib/            toolchain placement notes (see lib/README.md)
├── logs/           go.log, rustcode-server.log
├── src-go/         Go: PTY sessions, WebSocket service, Rust backend supervisor, VCS backend
├── src-rs/         Rust: static server, /ws/pty forwarding, token checks, file API
├── tools/          build helpers (unwind-stub / winstub for Windows cross-linking)
└── vscweb/         VS Code Web (stock build + RustCode patches + brand icons)
```

## Download

Prebuilt archives are published on the [Releases page](https://github.com/RustCode-Server/RustCode-Server/releases):

| Asset | Platform |
| --- | --- |
| `RustCode-Server-windows-amd64.zip` | Windows x64 |
| `RustCode-Server-windows-arm64.zip` | Windows ARM64 |
| `RustCode-Server-windows-386.zip` | Windows x86 |
| `RustCode-Server-linux-amd64.zip` | Linux x64 |
| `RustCode-Server-linux-arm64.zip` | Linux ARM64 (also Termux) |
| `RustCode-Server-linux-armv7.zip` | Linux ARMv7 |
| `RustCode-Server-linux-386.zip` | Linux x86 |
| `RustCode-Server-src.zip` | Source archive |

Every runtime archive contains the full `vscweb/` front end, the config, binaries and a start script. Extract it and run:

```bash
./start.sh              # Linux
start.bat               # Windows
```

## Build from source

Run from the project root:

```bash
./build/build.sh
```

This does five things:

1. Checks `lib/`, `vscweb/`, `config/` and the toolchains (prefers `lib/toolchain/`, otherwise falls back to system tools with a warning);
2. Builds `src-go/` → `dist/rustcode-go` (plus the helper binaries);
3. Builds `src-rs/` → `dist/rustcode-server` (`cargo build --release --offline`, zero third-party crates);
4. Runs `dist/rustcode-patch` (Go tool) to inline the pty bridge into the VS Code Web bundle (idempotent);
5. Runs `dist/rustcode-icons` (Go tool) to generate favicons and PWA icons from the master icon.

The multi-platform matrix build is:

```bash
./build/build-matrix.sh <linux|windows> <amd64|arm64|armv7|386>
./build/package-matrix.sh                       # package every built platform
./build/package-matrix.sh linux amd64           # or just one
```

| Target | Rust target | Notes |
| --- | --- | --- |
| linux/amd64 | `x86_64-unknown-linux-musl` | fully static (musl, `rust-lld`, `CGO_ENABLED=0`) |
| linux/arm64 | `aarch64-unknown-linux-musl` | fully static |
| linux/armv7 | `armv7-unknown-linux-musleabihf` | fully static |
| linux/386 | `i686-unknown-linux-musl` | fully static |
| windows/amd64 | `x86_64-pc-windows-gnullvm` | `panic=abort` + `tools/unwind-stub` + `tools/winstub` |
| windows/arm64 | `aarch64-pc-windows-gnullvm` | same |
| windows/386 | `i686-pc-windows-gnullvm` | same |

Prerequisites:

```bash
rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl \
  armv7-unknown-linux-musleabihf i686-unknown-linux-musl \
  x86_64-pc-windows-gnullvm aarch64-pc-windows-gnullvm i686-pc-windows-gnullvm
```

Windows targets also need MSYS2 mingw import libraries (`libkernel32.a`, etc.). Point the build at them with `RUSTCODE_MINGW_ROOT=<root>` (the script picks the per-architecture `lib` directory) or set `RUSTCODE_MINGW_LIB=<...>/lib` for a single architecture.

Older single-target helpers are still present: `./build/build-arm64.sh`, `./build/build-windows.sh` and `./build/package.sh`.

## Running

From the source tree:

```bash
./build/start.sh
```

or from an extracted package:

```bash
./start.sh
```

On startup the terminal prints access URLs containing the token (when bound to `0.0.0.0`, both the LAN address and the loopback address are printed), for example:

```
RustCode-Server 2.3.0 listening on 0.0.0.0:8765
Access URL: http://192.168.1.23:8765/?token=xxxxxxxx
Access URL: http://127.0.0.1:8765/?token=xxxxxxxx
```

Open one of these URLs in a browser. **The `?token=` parameter is required** on first access; otherwise the server returns 403. A successful visit sets the `rustcode_token` HttpOnly cookie, which subsequent static requests and `/ws/pty` use.

### Desktop mode (`--desktop`)

```bash
./start.sh --desktop        # extracted package; use ./build/start.sh --desktop in the source tree
```

With `--desktop`, the home page `/` becomes a desktop panel (`vscweb/desktop.html`) and the IDE is served at `/ide.html`, opened as a window inside the desktop:

- bottom panel: start menu (search apps / full screen / reload), task bar, clock and date
- windows: drag the title bar to move, double-click to maximize/restore, drag the bottom-right corner to resize, minimize to the task bar
- built-in apps: RustCode-Server IDE (`/ide.html` in a same-origin iframe), Terminal (xterm.js + server `/ws/pty`), About
- without `--desktop`, the home page is the IDE as before

Windows: `start.bat --desktop`.

## Network access (LAN / public)

Controlled by `network.mode` in `config/rustcode.json` and validated by Rust at startup:

| mode | Allowed `rust.host` | Behaviour |
| --- | --- | --- |
| `loopback` (safest, original behaviour) | `127.0.0.1` / `::1` | local machine only |
| `lan` (default) | `0.0.0.0` / `::` / any interface IP | other devices on the same LAN can reach it via this machine's IP |
| `any` | same as above | same as `lan`, semantically "may be exposed to the public internet" |

```jsonc
{
  "rust":    { "host": "0.0.0.0", "port": 8765 },
  "go":      { "host": "127.0.0.1", "port": 8766 },
  "network": { "mode": "lan" },
  "security":{ "token": true }
}
```

Key points:

1. **Go's `/pty` only ever listens on loopback.** External traffic reaches Rust only; Rust forwards it, so the PTY is never exposed directly.
2. In any non-`loopback` mode, Rust **requires** `security.token=true` and refuses to start otherwise — no bare remote shell.
3. The token is the only credential: anyone on the LAN with the `?token=` URL gets a shell, equivalent to handing over a local shell. **Never post that URL publicly.**
4. There is no TLS. Plain WebSocket traffic on the public internet can be sniffed (including the token). Put it behind a reverse proxy (Caddy/Nginx) with HTTPS/`wss`, or use an SSH tunnel.
5. On startup Go forwards every URL printed by Rust into `logs/go.log` so it is easy to copy to another device on the network.

## Tokens and login-free mode

Default `security.token = true`: a 32-hex-character token is generated on every start. You must either open a `?token=` URL first, or rely on the `rustcode_token` HttpOnly cookie that the server sets after a successful token visit; otherwise the response is 403.

With `network.mode` set to `lan` or `any`, the token is mandatory — this is the guard against exposing the IDE *and a shell* to the network. There are three legitimate ways to change it:

| Goal | Configuration | Effect |
| --- | --- | --- |
| No token, local only | `"network": {"mode": "loopback"}` + `"security": {"token": false}` | only 127.0.0.1 can connect, no auth |
| Bookmarkable URL | `"security": {"token": true, "fixed_token": "your-secret"}` | token stays fixed across restarts; LAN still works |
| Tokenless LAN | `"security": {"token": false, "allow_insecure_lan": true}` | anyone on the same network can open it (warning is logged at startup) |

The third option requires writing `allow_insecure_lan: true` explicitly; otherwise the server refuses to start and tells you which setting is missing.

## Local verification

```bash
# 1) protocol level: pty.create / input / resize / close
./dist/rustcode-verify pty <token>

# 2) browser level: start Chromium with a debugging port first
chromium --headless=new --no-sandbox --disable-gpu \
         --remote-debugging-port=9222 --user-data-dir=/tmp/chr-profile about:blank &
./dist/rustcode-verify browser "http://127.0.0.1:8765/?token=<token>" 9222
```

`rustcode-verify browser` waits for the workbench to load, presses `Ctrl+`` to open the panel, waits for `.xterm`, types `echo hello`, and asserts that `hello` appears on screen.

## Brand icons

The Code-OSS community icons under `vscweb/` are replaced in place by this project's logo (same filenames, same references):

| File | Purpose |
| --- | --- |
| `vscweb/favicon.ico` | browser tab icon, sizes 16/32/48/64/128/256 |
| `vscweb/code-192.png` | PWA 192×192, also used as `apple-touch-icon` in `index.html` |
| `vscweb/code-512.png` | PWA 512×512 |
| `vscweb/rustcode/brand/logo-master.png` | 938×938 master image |

`manifest.json` uses `RustCode-Server` / `RustCode` for `name` / `short_name`. To change the logo, replace `vscweb/rustcode/brand/logo-master.png` and regenerate:

```bash
./dist/rustcode-icons
```

## Android / Termux

All five binaries produced by the matrix build for `linux-arm64` are **fully static**:

- `rustcode-server`: `aarch64-unknown-linux-musl`, statically linked against musl libc;
- `rustcode-go` and the helper tools: `CGO_ENABLED=0`, not linked against libc.

Verify (there should be no `NEEDED` entries and no interpreter):

```bash
readelf -d dist-linux-arm64/rustcode-server | grep NEEDED        # no output
readelf -l dist-linux-arm64/rustcode-server | grep interpreter   # no output
```

### Where to put it (important)

Android's `/sdcard` is mounted `noexec` with SELinux restrictions, so binaries placed there **will not run**. Put them under:

- Termux home: `/data/data/com.termux/files/home/RustCode-Server`
- or via adb shell: `/data/local/tmp/RustCode-Server`

```bash
chmod +x rustcode-go rustcode-server rustcode-patch rustcode-icons rustcode-verify start.sh
./start.sh
```

Listening on 8765 (>1024) needs no root on Android. Use `127.0.0.1` to open it on the phone browser, or the printed LAN URL to reach it from a computer on the same Wi-Fi.

### Shell fallback

Android has no `/bin/bash`. `resolveShell()` in `src-go/session.go` tries, in order:

1. the shell requested by the front end;
2. `terminal.linux_shell`;
3. `$SHELL`;
4. the `terminal.shell_candidates` list;
5. `$PREFIX/bin/bash`, `$PREFIX/bin/sh` (Termux prefix can be relocated);
6. `/data/data/com.termux/files/usr/bin/bash`, `.../sh`;
7. `/system/bin/sh`, `/bin/bash`, `/usr/bin/bash`, `/bin/sh`, `/usr/bin/sh`.

When none exists, the error lists every attempted path instead of failing silently.

### Known Android limitations

1. **PTY needs `/dev/ptmx` and `/dev/pts/N`.** Most ROMs allow regular apps to use them; a few SELinux policies deny it, and starting a terminal then reports `failed to open /dev/ptmx: ...`, which can only be fixed by a permissive ROM or root.
2. **Not verified on a physical device.** The build machine is x86_64; only compilation and `file`/`readelf` output (fully static) were verified.
3. Android 10+ background limits may kill the Go process; for long sessions use Termux's `termux-wake-lock`.

## Windows

`./build/build-matrix.sh windows amd64` (or the legacy `./build/build-windows.sh`) produces a package that extracts to:

```
bin\rustcode-server.exe   Rust static server + /ws/pty forwarding
bin\rustcode-go.exe       Go session service; uses ConPTY on Windows
bin\rustcode-patch.exe    patches vscweb (idempotent)
bin\rustcode-icons.exe    generates brand icons
bin\rustcode-verify.exe   verification tool
config\rustcode.json      backend.binary points to bin\rustcode-server.exe
start.bat                 double-click to start (supports --desktop)
```

The terminal implementation uses ConPTY (`CreatePseudoConsole` + `ResizePseudoConsole`) because Windows has no `/dev/ptmx`:

- `src-go/pty_windows.go`: ConPTY create/read/write/resize/close; `CreateProcess` passes the pseudo console via `PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE`;
- the child process is placed in a Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, so the whole tree ends when the session closes;
- `src-go/proc_unix.go` (`!windows`) and `pty_windows.go` each implement the `process` interface; `session.go` no longer calls `syscall` directly;
- token entropy: Unix reads `/dev/urandom`; Windows calls `advapi32!SystemFunction036` (RtlGenRandom).

See `build/windows/README-Windows.md` for Windows notes: the Windows binaries are cross-compiled on Linux and **have not been run on a real Windows machine**.

## Scoped features

Implemented: PTY service, static server, `/ws/pty` forwarding, stock Terminal panel integration, built-in file manager and server-side file API, built-in Git/SVN backend, in-editor run and preview, themes, in-place interface language switching, desktop mode, build/start/verify scripts, default configuration, seven-platform packaging.

Not implemented (planned for later): extension host, extension marketplace localization, LSP management, auto-update, cloud sync, public deployment tooling, deeper performance tuning.

## Known issues

1. **Go PTY implementations exist for Linux and Windows only**: Linux uses `/dev/ptmx`, Windows uses ConPTY; other platforms report an explicit error from `src-go/pty_unsupported.go` instead of silently degrading.
2. **Sessions cannot be reattached.** `attachToProcess` / `reviveTerminalProcesses` return `undefined`, so terminals are not reattached after a browser refresh (old ptys are reclaimed when the connection closes).
3. **Shell integration is limited.** Command decorations and navigation rely on remote-injected scripts, which this implementation does not inject; related UI may not appear.
4. **No flow control.** Terminal output is forwarded directly and relies on TCP backpressure; very large output (such as `yes`) can slow the page.
5. **No TLS and no account system for external access.** `network.mode=lan/any` relies on a single shared token; there are no usernames/passwords, per-user revocation or login rate limiting, and plain `ws://` can be sniffed on the public internet. Public exposure needs your own HTTPS reverse proxy or SSH tunnel.
6. **LAN address detection uses the outbound interface address** (UDP connect to 1.1.1.1 to read `local_addr`); with multiple interfaces or no internet it may print `169.254.x.x` — replace it with the real LAN IP.
7. **Build depends on system Go/Rust.** Toolchains are not bundled under `lib/toolchain/` yet; `lib/README.md` documents the versions and expected paths.
8. **Closing a terminal reports exit code 129** (SIGHUP), which is normal when the master device is closed, not an error.
9. **Windows binaries are not verified on real hardware.** PE32+ executables cross-compile, but ConPTY logic is only compile-checked, and no multi-terminal stress test has been done.
10. **Windows ARM64/386 packages are new in v2.3** and have only been verified by the release build (successful archive creation); they have not been launched on corresponding devices.
