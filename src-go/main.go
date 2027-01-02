// RustCode-Server :: main.go
// 职责：加载配置、检查依赖、启动并托管 Rust 后端、在回环地址上提供 pty WebSocket 服务、
// 在进程退出时释放全部 pty。
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
)

const version = "2.3.0"

var runtimeGOOS = runtime.GOOS

// rustStdinWriter 保持 Rust 子进程的 stdin 管道打开；关闭它即可让 Rust 退出。
var rustStdinWriter *os.File

// readyInfo 是 Rust 后端在监听成功后输出的一行 JSON。
type readyInfo struct {
	URL   string   `json:"url"`
	URLs  []string `json:"urls"`
	Token string   `json:"token"`
	Addr  string   `json:"addr"`
}

func main() {
	configPath := flag.String("config", filepath.Join("config", "rustcode.json"), "path to the config file (relative to the project root)")
	desktopMode := flag.Bool("desktop", false, "desktop mode: the home page becomes a desktop panel (start menu / taskbar / windowed IDE)")
	flag.Parse()

	cfg, err := LoadConfig(*configPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[rustcode-go] %v\n", err)
		os.Exit(2)
	}

	logger, closeLog, err := newLogger(cfg)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[rustcode-go] failed to initialize logging: %v\n", err)
		os.Exit(2)
	}
	defer closeLog()

	logger.Printf("RustCode-Server Go side starting, version %s, platform %s", version, runtimeGOOS)
	if *desktopMode {
		logger.Printf("desktop mode (--desktop) enabled: home page is the desktop panel, IDE opens in a window")
	}
	if IsAndroid() {
		logger.Printf("Android environment detected: shell will be resolved from the fallback chain (Termux / $SHELL / /system/bin/sh)")
	}

	root, err := os.Getwd()
	if err != nil {
		logger.Fatalf("cannot get current working directory: %v", err)
	}
	if err := checkEnvironment(cfg, root, logger); err != nil {
		logger.Fatalf("environment check failed: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	rustCmd, ready, err := startRustBackend(ctx, cfg, root, *configPath, *desktopMode, logger)
	if err != nil {
		logger.Fatalf("failed to start Rust backend: %v", err)
	}
	logger.Printf("Rust backend is ready (pid=%d)", rustCmd.Process.Pid)
	if len(ready.URLs) == 0 {
		ready.URLs = []string{ready.URL}
	}
	for _, u := range ready.URLs {
		logger.Printf("Access URL: %s", u)
	}

	if err := serveWS(cfg, logger); err != nil {
		logger.Printf("WebSocket service exited unexpectedly: %v", err)
	}

	shutdownEverything(cfg)
	if rustStdinWriter != nil {
		_ = rustStdinWriter.Close()
	}
	if rustCmd.Process != nil {
		_ = rustCmd.Process.Signal(syscall.SIGTERM)
		_, _ = rustCmd.Process.Wait()
	}
	logger.Printf("RustCode-Server exited")
}

func newLogger(cfg Config) (*log.Logger, func(), error) {
	dir := cfg.Log.Dir
	if dir == "" {
		dir = "logs"
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, nil, err
	}
	f, err := os.OpenFile(filepath.Join(dir, "go.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return nil, nil, err
	}
	w := io.MultiWriter(os.Stdout, f)
	logger := log.New(w, "[rustcode-go] ", log.LstdFlags|log.Lmicroseconds)
	return logger, func() { _ = f.Close() }, nil
}

// checkEnvironment 检查必需的运行时与依赖，全部基于项目根目录。
// 明确失败原因，绝不静默跳过。
func checkEnvironment(cfg Config, root string, logger *log.Logger) error {
	must := []string{
		filepath.Join(root, "vscweb", "index.html"),
		filepath.Join(root, "vscweb", "out", "vs", "workbench", "workbench.web.main.internal.js"),
		filepath.Join(root, cfg.Backend.Binary),
		filepath.Join(root, "config", "rustcode.json"),
	}
	for _, p := range must {
		if _, err := os.Stat(p); err != nil {
			return fmt.Errorf("missing required file %s: %w", p, err)
		}
	}

	// lib/ 只用于记录工具链来源，分发包里可以没有，缺了只告警不阻止启动。
	libDir := filepath.Join(root, "lib")
	if st, err := os.Stat(libDir); err != nil || !st.IsDir() {
		logger.Printf("note: lib/ directory not found (only needed in the source tree, not in release packages)")
	} else if _, err := os.Stat(filepath.Join(libDir, "README.md")); err != nil {
		logger.Printf("warning: lib/README.md not found; dependency provenance is not recorded")
	} else {
		logger.Printf("lib/ check passed (%s)", libDir)
	}

	if cfg.Terminal.LinuxShell != "" {
		if _, err := os.Stat(cfg.Terminal.LinuxShell); err != nil {
			logger.Printf("warning: configured shell %s does not exist: %v", cfg.Terminal.LinuxShell, err)
		}
	}
	return nil
}

// startRustBackend 启动 Rust 静态服务并等待它就绪。
func startRustBackend(ctx context.Context, cfg Config, root, configPath string, desktop bool, logger *log.Logger) (*exec.Cmd, readyInfo, error) {
	var ready readyInfo

	bin := filepath.Join(root, cfg.Backend.Binary)
	if st, err := os.Stat(bin); err != nil || st.Mode()&0o111 == 0 {
		return nil, ready, fmt.Errorf("%s does not exist or is not executable", bin)
	}

	args := append([]string{}, cfg.Backend.Args...)
	args = append(args, "-config", configPath)
	if desktop {
		args = append(args, "-desktop")
	}

	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Dir = root

	// 用一个管道作为 Rust 的 stdin：Go 退出/关闭写端时，Rust 读到 EOF 会自动退出，
	// 从而保证不留下孤儿服务进程。
	pr, pw, err := os.Pipe()
	if err != nil {
		return nil, ready, err
	}
	cmd.Stdin = pr
	rustStdinWriter = pw

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		pr.Close()
		pw.Close()
		return nil, ready, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		pr.Close()
		pw.Close()
		return nil, ready, err
	}
	if err := cmd.Start(); err != nil {
		pr.Close()
		pw.Close()
		return nil, ready, err
	}
	// 父进程不再需要读端。
	pr.Close()

	var wg sync.WaitGroup
	readyCh := make(chan readyInfo, 1)
	errCh := make(chan error, 1)

	wg.Add(1)
	go func() {
		defer wg.Done()
		scanner := bufio.NewScanner(stdout)
		scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
		for scanner.Scan() {
			line := scanner.Text()
			if strings.HasPrefix(line, "RUSTCODE_READY ") {
				payload := strings.TrimPrefix(line, "RUSTCODE_READY ")
				var info readyInfo
				if err := json.Unmarshal([]byte(payload), &info); err == nil {
					select {
					case readyCh <- info:
					default:
					}
					continue
				}
				logger.Printf("cannot parse Rust readiness line: %s", payload)
				continue
			}
			logger.Printf("[rust] %s", line)
		}
	}()

	wg.Add(1)
	go func() {
		defer wg.Done()
		scanner := bufio.NewScanner(stderr)
		for scanner.Scan() {
			logger.Printf("[rust:err] %s", scanner.Text())
		}
	}()

	go func() {
		err := cmd.Wait()
		errCh <- err
	}()

	select {
	case info := <-readyCh:
		return cmd, info, nil
	case err := <-errCh:
		return nil, ready, fmt.Errorf("Rust backend exited early: %v", err)
	case <-time.After(20 * time.Second):
		_ = cmd.Process.Kill()
		return nil, ready, fmt.Errorf("timed out waiting for Rust backend to become ready (20s)")
	}
}

// serveWS 在回环地址上监听并升级 WebSocket 连接。
func serveWS(cfg Config, logger *log.Logger) error {
	if !isLoopback(cfg.Go.Host) {
		return fmt.Errorf("go.host must be a loopback address (127.0.0.1 or ::1), got %q", cfg.Go.Host)
	}
	addr := net.JoinHostPort(cfg.Go.Host, fmt.Sprintf("%d", cfg.Go.Port))
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return fmt.Errorf("failed to listen on %s: %w", addr, err)
	}
	logger.Printf("pty WebSocket listening on ws://%s/pty", addr)

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		s := <-sigCh
		logger.Printf("received signal %v, shutting down", s)
		_ = ln.Close()
		shutdownEverything(cfg)
		os.Exit(0)
	}()

	for {
		conn, err := ln.Accept()
		if err != nil {
			if errorsIsClosed(err) {
				return nil
			}
			logger.Printf("accept failed: %v", err)
			continue
		}
		go func(nc net.Conn) {
			defer nc.Close()
			ws, err := Upgrade(nc)
			if err != nil {
				logger.Printf("WebSocket upgrade failed: %v", err)
				return
			}
			client := newClient(ws, cfg, logger)
			client.Serve()
		}(conn)
	}
}

func errorsIsClosed(err error) bool {
	return err != nil && strings.Contains(err.Error(), "use of closed network connection")
}

func isLoopback(host string) bool {
	switch strings.ToLower(strings.TrimSpace(host)) {
	case "127.0.0.1", "::1", "localhost":
		return true
	}
	return false
}
