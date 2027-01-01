// RustCode-Server :: runproc_windows.go
// 「运行」功能在 Windows 上的进程细节：用 cmd /C 执行命令行。
//go:build windows

package main

import (
	"os/exec"
	"syscall"
)

const runShellForRun = "cmd"

func runShellArgs(line string) []string { return []string{"/C", line} }

func detachAttr() *syscall.SysProcAttr { return nil }

func startDetached(cmd *exec.Cmd) error {
	cmd.SysProcAttr = detachAttr()
	return cmd.Start()
}
