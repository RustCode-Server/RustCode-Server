# RustCode-Server · Linux package

For Linux (amd64, arm64, armv7, 386) and Android / Termux (arm64). The binaries are fully static: no glibc/musl runtime dependency, no Python/Node.

**The whole package is self-contained**: all five binaries are statically linked, and the complete `vscweb/` front end (stock VS Code Web + RustCode terminal bridge patch + brand icons) is included. Extract and run; no source checkout or network fetch is needed.

```
RustCode-Server-linux-<arch>/
  rustcode-server      Rust: static file server + /ws/pty forwarding
  rustcode-go          Go: session and PTY management
  rustcode-patch       re-apply the front-end patch (idempotent, rarely needed)
  rustcode-icons       regenerate brand icons (rarely needed)
  rustcode-verify      verification tool (protocol-level self test)
  config/rustcode.json configuration
  vscweb/              front end (already patched)
  start.sh             start script
  logs/                runtime logs (created automatically)
```

## 1. First check that it runs

```sh
./rustcode-server
```

A static binary starts (or reports a missing config / port error). It will not print `cannot execute binary file` or `No such file or directory` for a missing dynamic loader.

## 2. Where to put it (Android especially)

- **Do not use `/sdcard`**: it is a FUSE mount with `noexec` + SELinux restrictions, so binaries cannot execute there.
- Recommended: in Termux, `cp -r RustCode-Server-linux-arm64 ~/` and run from `~/RustCode-Server-linux-arm64`.
- `/data/local/tmp/` also works (push via adb, then `chmod 755`).

## 3. Start

```sh
cd RustCode-Server-linux-<arch>
./start.sh
# if /bin/sh is unavailable on Android:
sh ./start.sh
```

Add `--desktop` to boot into the desktop panel instead of the IDE directly:

```sh
./start.sh --desktop
```

The console prints the access URLs with a token, for example:

```
RustCode-Server 2.3.0 listening on 0.0.0.0:8765
Access URL: http://192.168.x.x:8765/?token=...
Access URL: http://127.0.0.1:8765/?token=...
```

Open a URL with the token in a browser. The LAN URL (second line) works for phones and computers on the same Wi-Fi (`network.mode` defaults to `lan` in `config/rustcode.json`).

## 4. Shell used by the terminal

Resolution order: requested shell → `linux_shell` → `$SHELL` → `shell_candidates` → `$PREFIX/bin/{bash,sh}` → `/data/data/com.termux/files/usr/bin/{bash,sh}` → `/system/bin/sh` → `/bin/bash` → `/bin/sh`. If none exists, the error lists every attempted path.

To pin bash: set `"linux_shell"` in `config/rustcode.json` to `/data/data/com.termux/files/usr/bin/bash`.

## 5. Known limitations

1. **The arm64 build has not been run on physical arm64 hardware.** The build machine is x86_64; only compilation and `readelf` output (fully static, no NEEDED, no INTERP) were verified. Real-device results depend on your test.
2. Android 10+ background limits may kill the process; for long sessions use `termux-wake-lock`.
3. Some ROM SELinux policies deny `/dev/ptmx`; the terminal then reports `failed to open /dev/ptmx: permission denied`.
4. No TLS and no multi-user support externally — only one shared token; use your own reverse proxy for public exposure.
5. The token changes on every start; after a restart use the new URL from the console.
6. Runtime logs are written in English to `logs/go.log` and `logs/rustcode-server.log`.

## 6. Re-patch / replace the front end

After replacing `vscweb` with a stock VS Code Web build, run once:

```sh
./rustcode-patch
./rustcode-icons
```

`rustcode-patch` is idempotent; repeated runs do not inject twice.
