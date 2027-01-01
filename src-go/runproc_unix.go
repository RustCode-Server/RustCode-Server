// RustCode-Server :: runproc_unix.go
// 「运行」功能在 Unix（Linux/Android/macOS）上的进程细节：用 /bin/sh -lc 执行命令行，
// 图形程序另起会话，避免跟着服务一起被 Ctrl+C 打死。
//go:build !windows

package main

import (
	"os/exec"
	"syscall"
)

const runShellForRun = "/bin/sh"

func runShellArgs(line string) []string { return []string{"-lc", line} }

// detachAttr 让子进程独立成会话（Setsid），服务退出不会连坐。
func detachAttr() *syscall.SysProcAttr { return &syscall.SysProcAttr{Setsid: true} }

func startDetached(cmd *exec.Cmd) error {
	cmd.SysProcAttr = detachAttr()
	return cmd.Start()
}
