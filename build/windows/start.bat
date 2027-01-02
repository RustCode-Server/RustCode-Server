@echo off
rem RustCode-Server Windows 启动脚本
rem 用法：双击，或在 cmd/终端里执行  start.bat
rem       start.bat --desktop   以桌面模式启动（首页是桌面面板，IDE 以窗口形式打开）
rem 监听地址由 config\rustcode.json 的 network.mode 决定（默认 lan：内网可访问）。
setlocal
cd /d "%~dp0"

if not exist "bin\rustcode-go.exe" (
  echo [start][error] bin\rustcode-go.exe is missing
  pause
  exit /b 1
)
if not exist "vscweb\index.html" (
  echo [start][warn] vscweb\index.html not found
  echo              Place the vscweb directory built from VS Code Web in this folder,
  echo              or change "static" in config\rustcode.json to its absolute path.
)
if not exist "logs" mkdir "logs"

bin\rustcode-go.exe -config "config\rustcode.json" %*
pause
