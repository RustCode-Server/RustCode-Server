// RustCode-Server :: pty_unsupported.go
// 本阶段只实现 Linux。其它平台必须显式报错，不能静默降级，也不能假装支持。
//go:build !linux && !windows

package main

import (
	"errors"
	"os"
)

// PTY 在非 Linux 平台上保持与 Linux 版本一致的字段形状，但 OpenPTY 永远返回错误。
type PTY struct {
	Master *os.File
	Slave  *os.File
	Name   string
}

var errUnsupported = errors.New("RustCode-Server's pty implementation supports Linux and Windows only (see src-go/pty_linux.go and src-go/pty_windows.go)")

func OpenPTY() (*PTY, error) { return nil, errUnsupported }

func (p *PTY) SetSize(cols, rows uint16) error { return errUnsupported }

func (p *PTY) Read(b []byte) (int, error)  { return 0, errUnsupported }
func (p *PTY) Write(b []byte) (int, error) { return 0, errUnsupported }

func (p *PTY) CloseSlaveInParent() error { return errUnsupported }

func (p *PTY) Close() error { return errUnsupported }
