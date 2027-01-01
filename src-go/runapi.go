// RustCode-Server :: runapi.go
// 编辑器里的「运行」按钮后端：按文件类型自动挑编译器/解释器，编译并运行，
// 输出按偏移量增量取回；图形程序在 Xvfb 里跑，按帧抓 PNG 回前端显示。
//
// 和 vcsapi.go 共用同一个回环 API 端口（go.port+1），鉴权由 Rust 侧完成，
// 注册点见 vcsapi.go 的 init()。
package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	runMaxOutBytes  = 4 << 20 // 单次运行保留的输出上限
	runMaxRunTime   = 10 * time.Minute
	runMaxBuildTime = 3 * time.Minute
	guiW            = 1280
	guiH            = 800
)

// tt 三语文案：zh 简体、hant 繁体，其余一律英文。
func tt(lang, en, zh, hant string) string {
	switch lang {
	case "zh", "zh-Hans":
		return zh
	case "hant", "zh-Hant":
		return hant
	}
	return en
}

// runLangOf 取前端传来的界面语言（en / zh / hant）。
func runLangOf(r *http.Request) string {
	switch q(r, "lang") {
	case "zh", "zh-Hans":
		return "zh"
	case "hant", "zh-Hant":
		return "hant"
	}
	return "en"
}

// rm 在 handler 里直接取三语文案。
func rm(r *http.Request, en, zh, hant string) string {
	return tt(runLangOf(r), en, zh, hant)
}

/* ------------------------------ 语言表 ------------------------------ */

type langDef struct {
	Name  string
	Exts  []string
	Build []string // 编译命令模板，按顺序执行
	Run   []string // 运行命令模板
	Need  []string // 需要存在的可执行文件（任一命中即可）
}

// 命令模板占位符：{file} 源文件绝对路径，{dir} 源文件目录，{base} 文件名去扩展名，
// {bin} 本次运行专属的可执行文件路径，{tmpl} 本次运行的临时目录。
var runLangs = []langDef{
	{Name: "C", Exts: []string{".c"}, Build: []string{"cc -O0 -g -o {bin} {file} -lm"}, Run: []string{"{bin}"}, Need: []string{"cc", "gcc", "clang"}},
	{Name: "C++", Exts: []string{".cpp", ".cc", ".cxx", ".c++", ".hpp"}, Build: []string{"c++ -O0 -g -o {bin} {file} -lm"}, Run: []string{"{bin}"}, Need: []string{"c++", "g++", "clang++"}},
	{Name: "Go", Exts: []string{".go"}, Build: []string{"go build -o {bin} {file}"}, Run: []string{"{bin}"}, Need: []string{"go"}},
	{Name: "Rust", Exts: []string{".rs"}, Build: []string{"rustc -O -o {bin} {file}"}, Run: []string{"{bin}"}, Need: []string{"rustc"}},
	{Name: "Python", Exts: []string{".py", ".pyw"}, Run: []string{"python3 -u {file}"}, Need: []string{"python3", "python"}},
	{Name: "JavaScript", Exts: []string{".js", ".mjs", ".cjs"}, Run: []string{"node {file}"}, Need: []string{"node"}},
	{Name: "TypeScript", Exts: []string{".ts"}, Run: []string{"node --experimental-strip-types {file}"}, Need: []string{"node"}},
	{Name: "Java", Exts: []string{".java"}, Run: []string{"java {file}"}, Need: []string{"java"}},
	{Name: "Kotlin", Exts: []string{".kt", ".kts"}, Run: []string{"kotlin {file}"}, Need: []string{"kotlin"}},
	{Name: "Ruby", Exts: []string{".rb"}, Run: []string{"ruby {file}"}, Need: []string{"ruby"}},
	{Name: "PHP", Exts: []string{".php"}, Run: []string{"php {file}"}, Need: []string{"php"}},
	{Name: "Lua", Exts: []string{".lua"}, Run: []string{"lua {file}"}, Need: []string{"lua", "lua5.4", "lua5.3"}},
	{Name: "Shell", Exts: []string{".sh", ".bash"}, Run: []string{"sh {file}"}, Need: []string{"sh"}},
	{Name: "Perl", Exts: []string{".pl"}, Run: []string{"perl {file}"}, Need: []string{"perl"}},
	{Name: "Swift", Exts: []string{".swift"}, Run: []string{"swift {file}"}, Need: []string{"swift"}},
	{Name: "Dart", Exts: []string{".dart"}, Run: []string{"dart run {file}"}, Need: []string{"dart"}},
	{Name: "R", Exts: []string{".R", ".r"}, Run: []string{"Rscript {file}"}, Need: []string{"Rscript"}},
	{Name: "Zig", Exts: []string{".zig"}, Run: []string{"zig run {file}"}, Need: []string{"zig"}},
	{Name: "Julia", Exts: []string{".jl"}, Run: []string{"julia {file}"}, Need: []string{"julia"}},
	{Name: "PowerShell", Exts: []string{".ps1"}, Run: []string{"pwsh -File {file}"}, Need: []string{"pwsh", "powershell"}},
}

func findLang(file string) *langDef {
	ext := strings.ToLower(filepath.Ext(file))
	for i := range runLangs {
		for _, e := range runLangs[i].Exts {
			if strings.ToLower(e) == ext {
				return &runLangs[i]
			}
		}
	}
	// 无扩展名的可执行文件也能跑
	if st, err := os.Stat(file); err == nil && st.Mode().Perm()&0o111 != 0 {
		return &langDef{Name: "Executable", Run: []string{"{file}"}}
	}
	return nil
}

func whichTool(cands []string) string {
	for _, c := range cands {
		if p, err := exec.LookPath(c); err == nil {
			return p
		}
	}
	return ""
}

/* ------------------------------ 会话 ------------------------------ */

type guiInfo struct {
	Display string `json:"display"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
	Xvfb    bool   `json:"xvfb"`
	Frames  bool   `json:"frames"` // 能否抓帧（需要 ImageMagick import）
}

type runSession struct {
	mu      sync.Mutex
	ID      string
	File    string
	Lang    string
	Mode    string // term | gui
	UI      string // 界面语言：en / zh / hant
	Phase   string // building | running | done | failed | stopped
	Code    int
	Dropped bool

	out        bytes.Buffer
	off        int64 // 已丢弃的字节数
	proc       process
	pty        *PTY
	gui        *guiInfo
	xvfb       *exec.Cmd
	stop       chan struct{}
	once       sync.Once
	seq        int64
	finishedAt time.Time
}

var (
	runsMu   sync.Mutex
	runs     = map[string]*runSession{}
	runSeq   int64
	runSeqMu sync.Mutex
)

func newRunID() string {
	runSeqMu.Lock()
	runSeq++
	n := runSeq
	runSeqMu.Unlock()
	return fmt.Sprintf("r%d%04x", time.Now().UnixNano()/1e6, n)
}

func (s *runSession) writeOut(b []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.out.Len()+len(b) > runMaxOutBytes {
		keep := runMaxOutBytes - len(b)
		if keep < 0 {
			keep = 0
		}
		data := s.out.Bytes()
		if keep > 0 && len(data) > keep {
			s.off += int64(len(data) - keep)
			nb := make([]byte, keep)
			copy(nb, data[len(data)-keep:])
			s.out.Reset()
			s.out.Write(nb)
			s.Dropped = true
		} else if keep == 0 {
			s.off += int64(s.out.Len())
			s.out.Reset()
			s.Dropped = true
		}
	}
	s.out.Write(b)
}

// readFrom 返回 from 之后的新输出；返回值已按 UTF-8 边界对齐，尾部不完整字节留在下次。
func (s *runSession) readFrom(from int64) (string, int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if from < s.off {
		from = s.off
	}
	rel := from - s.off
	data := s.out.Bytes()
	if rel > int64(len(data)) {
		rel = int64(len(data))
	}
	chunk := data[rel:]
	cut := len(chunk)
	for cut > 0 && !utf8.Valid(chunk[:cut]) && cut > len(chunk)-utf8.UTFMax*4 {
		// 从尾部往前退到完整字符边界
		cut--
		for cut > 0 && !utf8.RuneStart(chunk[cut]) {
			cut--
		}
		if utf8.Valid(chunk[:cut]) {
			break
		}
	}
	if cut < 0 {
		cut = 0
	}
	return string(chunk[:cut]), s.off + rel + int64(cut)
}

func (s *runSession) setPhase(p string, code int) {
	s.mu.Lock()
	s.Phase = p
	if p == "done" || p == "failed" || p == "stopped" {
		s.Code = code
		s.finishedAt = time.Now()
	}
	s.mu.Unlock()
}

func (s *runSession) isFinished() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.Phase == "done" || s.Phase == "failed" || s.Phase == "stopped"
}

/* ------------------------------ 目录与文件 ------------------------------ */

func runRoot() string {
	// 工作区根：优先环境变量，其次进程 cwd
	if v := os.Getenv("RUSTCODE_WORKSPACE"); v != "" {
		return v
	}
	wd, err := os.Getwd()
	if err != nil {
		return "/"
	}
	return wd
}

func absUnder(root, p, lang string) (string, error) {
	if p == "" {
		return "", errors.New(tt(lang, "No file given", "缺少文件参数", "缺少檔案參數"))
	}
	if !filepath.IsAbs(p) {
		p = filepath.Join(root, p)
	}
	p = filepath.Clean(p)
	root = filepath.Clean(root)
	if p != root && !strings.HasPrefix(p, root+string(os.PathSeparator)) {
		// 允许 /tmp 下的临时文件
		if !strings.HasPrefix(p, "/tmp/") {
			return "", errors.New(tt(lang, "Path is outside the workspace: ", "路径不在工作区内：", "路徑不在工作區內：") + p)
		}
	}
	return p, nil
}

type fileEntry struct {
	Name  string `json:"name"`
	Path  string `json:"path"`
	Dir   bool   `json:"dir"`
	Size  int64  `json:"size,omitempty"`
	MTime int64  `json:"mtime,omitempty"`
	Lang  string `json:"lang,omitempty"`
}

func listDir(dir string) ([]fileEntry, error) {
	ents, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	out := make([]fileEntry, 0, len(ents))
	for _, e := range ents {
		name := e.Name()
		if strings.HasPrefix(name, ".") && name != ".env" {
			continue
		}
		if name == "node_modules" {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		fp := filepath.Join(dir, name)
		ent := fileEntry{Name: name, Path: fp, Dir: e.IsDir()}
		if !e.IsDir() {
			ent.Size = info.Size()
			ent.MTime = info.ModTime().Unix()
			if l := findLang(fp); l != nil {
				ent.Lang = l.Name
			}
		}
		out = append(out, ent)
	}
	// 目录在前，再按名字
	for i := 1; i < len(out); i++ {
		for j := i; j > 0; j-- {
			a, b := out[j-1], out[j]
			swap := false
			if a.Dir != b.Dir {
				swap = !a.Dir && b.Dir
			} else {
				swap = strings.ToLower(a.Name) > strings.ToLower(b.Name)
			}
			if !swap {
				break
			}
			out[j-1], out[j] = out[j], out[j-1]
		}
	}
	return out, nil
}

// resolveByName 在工作区里找同名文件（编辑器 tab 只给文件名），返回按路径深度排序的候选。
func resolveByName(root, name string) []fileEntry {
	name = filepath.Base(name)
	var found []fileEntry
	skip := map[string]bool{".git": true, "node_modules": true, "dist": true, "target": true, ".venv": true, "out": true}
	var walk func(dir string, depth int)
	walk = func(dir string, depth int) {
		if depth > 6 || len(found) > 40 {
			return
		}
		ents, err := os.ReadDir(dir)
		if err != nil {
			return
		}
		for _, e := range ents {
			if len(found) > 40 {
				return
			}
			n := e.Name()
			if e.IsDir() {
				if skip[n] || strings.HasPrefix(n, ".") {
					continue
				}
				walk(filepath.Join(dir, n), depth+1)
				continue
			}
			if n == name {
				fp := filepath.Join(dir, n)
				info, err := e.Info()
				ent := fileEntry{Name: n, Path: fp}
				if err == nil {
					ent.Size = info.Size()
					ent.MTime = info.ModTime().Unix()
				}
				if l := findLang(fp); l != nil {
					ent.Lang = l.Name
				}
				found = append(found, ent)
			}
		}
	}
	walk(root, 0)
	// 路径浅的排前面，其次新的排前面
	for i := 1; i < len(found); i++ {
		for j := i; j > 0; j-- {
			a, b := found[j-1], found[j]
			da := strings.Count(a.Path, string(os.PathSeparator))
			db := strings.Count(b.Path, string(os.PathSeparator))
			swap := da > db || (da == db && a.MTime < b.MTime)
			if !swap {
				break
			}
			found[j-1], found[j] = found[j], found[j-1]
		}
	}
	return found
}

/* ------------------------------ 图形环境 ------------------------------ */

var (
	xvfbMu    sync.Mutex
	xvfbTaken = map[string]bool{}
)

func pickDisplay() string {
	xvfbMu.Lock()
	defer xvfbMu.Unlock()
	for n := 99; n < 130; n++ {
		d := fmt.Sprintf(":%d", n)
		if xvfbTaken[d] {
			continue
		}
		if _, err := os.Stat(fmt.Sprintf("/tmp/.X11-unix/X%d", n)); err == nil {
			continue
		}
		xvfbTaken[d] = true
		return d
	}
	return ":99"
}

func releaseDisplay(d string) {
	xvfbMu.Lock()
	delete(xvfbTaken, d)
	xvfbMu.Unlock()
}

// startXvfb 起一个虚拟屏幕，返回 display 名。
func startXvfb(width, height int, lang string) (string, *exec.Cmd, error) {
	bin := whichTool([]string{"Xvfb", "Xvfb-run"})
	if bin == "" || filepath.Base(bin) != "Xvfb" {
		return "", nil, errors.New(tt(lang, "Xvfb not found — GUI programs need Xvfb installed", "没有找到 Xvfb，图形程序需要先装上 Xvfb", "沒找到 Xvfb，圖形程式需要先裝上 Xvfb"))
	}
	disp := pickDisplay()
	cmd := exec.Command(bin, disp, "-screen", "0", fmt.Sprintf("%dx%dx24", width, height), "-nolisten", "tcp", "-terminate")
	var errb bytes.Buffer
	cmd.Stderr = &errb
	if err := startDetached(cmd); err != nil {
		releaseDisplay(disp)
		return "", nil, fmt.Errorf("%s", tt(lang, "Failed to start Xvfb: ", "启动 Xvfb 失败：", "啟動 Xvfb 失敗：")+err.Error())
	}
	// 等 socket 出现
	sock := fmt.Sprintf("/tmp/.X11-unix/X%s", strings.TrimPrefix(disp, ":"))
	for i := 0; i < 60; i++ {
		if _, err := os.Stat(sock); err == nil {
			return disp, cmd, nil
		}
		time.Sleep(50 * time.Millisecond)
	}
	_ = cmd.Process.Kill()
	releaseDisplay(disp)
	return "", nil, fmt.Errorf("%s", tt(lang, "Xvfb did not come up ", "Xvfb 没能起来 ", "Xvfb 沒能起來 ")+strings.TrimSpace(errb.String()))
}

func stopXvfb(cmd *exec.Cmd, disp string) {
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
		_, _ = cmd.Process.Wait()
	}
	releaseDisplay(disp)
}

func haveFrames() bool { return whichTool([]string{"import", "magick"}) != "" }

/* ------------------------------ 启动 ------------------------------ */

func tmplFill(t string, s *runSession, bin, tmpDir, dir, base string) string {
	r := strings.NewReplacer(
		"{file}", s.File,
		"{dir}", dir,
		"{base}", base,
		"{bin}", bin,
		"{tmpl}", tmpDir,
	)
	return r.Replace(t)
}

func joinCmds(list []string, s *runSession, bin, tmpDir, dir, base string) string {
	filled := make([]string, 0, len(list))
	for _, c := range list {
		filled = append(filled, tmplFill(c, s, bin, tmpDir, dir, base))
	}
	if len(filled) == 0 {
		return ""
	}
	return strings.Join(filled, " && ")
}

func startRun(file, mode, ui string) (*runSession, error) {
	root := runRoot()
	abs, err := absUnder(root, file, ui)
	if err != nil {
		return nil, err
	}
	st, err := os.Stat(abs)
	if err != nil {
		return nil, errors.New(tt(ui, "File not found: ", "文件不存在：", "檔案不存在：") + abs)
	}
	if st.IsDir() {
		return nil, errors.New(tt(ui, "That is a directory, not a file", "这是一个目录，不能运行", "這是一個目錄，不能執行"))
	}
	lang := findLang(abs)
	if lang == nil {
		return nil, errors.New(tt(ui, "Unknown file type (", "认不出这种文件类型（", "認不出這種檔案類型（")+filepath.Ext(abs)+"）")
	}
	if len(lang.Need) > 0 && whichTool(lang.Need) == "" {
		return nil, errors.New(tt(ui, lang.Name+" needs a tool that is not installed here: ", lang.Name+" 需要的工具不在本机：", lang.Name+" 需要的工具不在本機：")+strings.Join(lang.Need, " / "))
	}
	if mode == "gui" && whichTool([]string{"Xvfb"}) == "" {
		return nil, errors.New(tt(ui, "GUI mode needs Xvfb installed", "图形运行需要本机装 Xvfb", "圖形執行需要本機裝 Xvfb"))
	}

	id := newRunID()
	tmpDir := filepath.Join(os.TempDir(), "rcsrun-"+id)
	if err := os.MkdirAll(tmpDir, 0o755); err != nil {
		return nil, err
	}
	base := strings.TrimSuffix(filepath.Base(abs), filepath.Ext(abs))
	bin := filepath.Join(tmpDir, base)
	dir := filepath.Dir(abs)

	s := &runSession{ID: id, File: abs, Lang: lang.Name, Mode: mode, UI: ui, Phase: "building", stop: make(chan struct{})}
	runsMu.Lock()
	runs[id] = s
	runsMu.Unlock()

	go func() {
		defer func() {
			if r := recover(); r != nil {
				s.writeOut([]byte("\r\n" + tt(s.UI, "[runner crashed] ", "[运行器异常] ", "[執行器異常] ") + fmt.Sprint(r) + "\r\n"))
				s.setPhase("failed", -1)
			}
		}()

		env := os.Environ()
		env = append(env, "TERM=xterm-256color", "RCS_RUN=1")

		// 图形模式：先起虚拟屏
		if mode == "gui" {
			disp, xcmd, err := startXvfb(guiW, guiH, s.UI)
			if err != nil {
				s.writeOut([]byte("\r\n" + err.Error() + "\r\n"))
				s.setPhase("failed", -1)
				return
			}
			s.mu.Lock()
			s.gui = &guiInfo{Display: disp, Width: guiW, Height: guiH, Xvfb: true, Frames: haveFrames()}
			s.xvfb = xcmd
			s.mu.Unlock()
			env = append(env, "DISPLAY="+disp, "GDK_BACKEND=x11", "QT_QPA_PLATFORM=xcb")
			defer stopXvfb(xcmd, disp)
		}

		// 编译阶段
		if len(lang.Build) > 0 {
			cmdline := joinCmds(lang.Build, s, bin, tmpDir, dir, base)
			s.writeOut([]byte("$ " + cmdline + "\r\n"))
			if code, ok := runShellOnce(cmdline, dir, env, s, runMaxBuildTime); !ok || code != 0 {
				if code != 0 {
					s.writeOut([]byte(fmt.Sprintf("\r\n%s%d]\r\n", tt(s.UI, "[build failed, exit code ", "[编译失败，退出码 ", "[編譯失敗，退出碼 "), code)))
					s.setPhase("failed", code)
				}
				return
			}
			s.writeOut([]byte(tt(s.UI, "[build ok]\r\n", "[编译通过]\r\n", "[編譯通過]\r\n")))
		}

		// 运行阶段
		cmdline := joinCmds(lang.Run, s, bin, tmpDir, dir, base)
		if cmdline == "" {
			s.setPhase("done", 0)
			return
		}
		s.writeOut([]byte("$ " + cmdline + "\r\n"))
		pty, err := OpenPTY()
		if err != nil {
			s.writeOut([]byte(tt(s.UI, "Failed to open a pty: ", "打开伪终端失败：", "開啟偽終端失敗：") + err.Error() + "\r\n"))
			s.setPhase("failed", -1)
			return
		}
		_ = pty.SetSize(120, 36)
		proc, err := newProcess(runShellForRun, runShellArgs(cmdline), dir, env, pty)
		if err != nil {
			s.writeOut([]byte(tt(s.UI, "Failed to start: ", "启动失败：", "啟動失敗：") + err.Error() + "\r\n"))
			s.setPhase("failed", -1)
			return
		}
		s.mu.Lock()
		s.proc = proc
		s.pty = pty
		if s.Phase == "building" {
			s.Phase = "running"
		}
		s.mu.Unlock()

		// 读输出
		doneOut := make(chan struct{})
		go func() {
			buf := make([]byte, 8192)
			for {
				n, err := pty.Read(buf)
				if n > 0 {
					s.writeOut(buf[:n])
				}
				if err != nil {
					close(doneOut)
					return
				}
			}
		}()

		// 超时保护
		timer := time.AfterFunc(runMaxRunTime, func() {
			_ = proc.killTree()
		})
		werr := proc.wait()
		timer.Stop()
		select {
		case <-doneOut:
		case <-time.After(300 * time.Millisecond):
		}
		code, _ := proc.exitStatus(werr)
		s.mu.Lock()
		select {
		case <-s.stop:
			s.Phase = "stopped"
			s.Code = code
			s.finishedAt = time.Now()
		default:
			if s.Phase != "failed" {
				s.Phase = "done"
				s.Code = code
				s.finishedAt = time.Now()
			}
		}
		s.mu.Unlock()
		s.writeOut([]byte(fmt.Sprintf("\r\n%s%d]\r\n", tt(s.UI, "[process exited, code ", "[进程结束，退出码 ", "[行程結束，退出碼 "), code)))
		_ = os.RemoveAll(tmpDir)
	}()

	return s, nil
}

func runShellOnce(cmdline, dir string, env []string, s *runSession, timeout time.Duration) (int, bool) {
	pty, err := OpenPTY()
	if err != nil {
		return -1, false
	}
	_ = pty.SetSize(120, 60)
	proc, err := newProcess(runShellForRun, runShellArgs(cmdline), dir, env, pty)
	if err != nil {
		return -1, false
	}
	doneOut := make(chan struct{})
	go func() {
		buf := make([]byte, 8192)
		for {
			n, err := pty.Read(buf)
			if n > 0 {
				s.writeOut(buf[:n])
			}
			if err != nil {
				close(doneOut)
				return
			}
		}
	}()
	timer := time.AfterFunc(timeout, func() { _ = proc.killTree() })
	werr := proc.wait()
	timer.Stop()
	select {
	case <-doneOut:
	case <-time.After(200 * time.Millisecond):
	}
	code, _ := proc.exitStatus(werr)
	return code, true
}

/* ------------------------------ HTTP ------------------------------ */

func handleRun(w http.ResponseWriter, r *http.Request) {
	sub := strings.TrimPrefix(r.URL.Path, "/api/run/")
	switch sub {
	case "ping":
		writeJSON(w, 200, map[string]any{"ok": true, "version": "run-1"})
	case "tools":
		handleRunTools(w)
	case "list":
		handleRunList(w, r)
	case "resolve":
		handleRunResolve(w, r)
	case "read":
		handleRunRead(w, r)
	case "lang":
		handleRunLang(w, r)
	case "start":
		handleRunStart(w, r)
	case "poll":
		handleRunPoll(w, r)
	case "stop":
		handleRunStop(w, r)
	case "input":
		handleRunInput(w, r)
	case "resize":
		handleRunResize(w, r)
	case "frame":
		handleRunFrame(w, r)
	case "preview":
		handleRunPreview(w, r)
	case "asset":
		handleRunAsset(w, r)
	default:
		writeJSON(w, 404, map[string]any{"ok": false, "message": rm(r, "Unknown endpoint: ", "未知的接口：", "未知的介面：") + sub})
	}
}

func handleRunTools(w http.ResponseWriter) {
	tools := map[string]string{}
	for _, c := range []string{"cc", "gcc", "clang", "c++", "g++", "go", "rustc", "python3", "python", "node", "java", "kotlin", "ruby", "php", "lua", "sh", "perl", "swift", "dart", "Rscript", "zig", "julia", "pwsh", "Xvfb", "import", "magick", "xdotool"} {
		if p, err := exec.LookPath(c); err == nil {
			tools[c] = p
		}
	}
	langs := make([]map[string]any, 0, len(runLangs))
	for _, l := range runLangs {
		ok := len(l.Need) == 0 || whichTool(l.Need) != ""
		langs = append(langs, map[string]any{"name": l.Name, "exts": l.Exts, "ready": ok, "need": l.Need})
	}
	writeJSON(w, 200, map[string]any{"ok": true, "tools": tools, "langs": langs, "root": runRoot(),
		"gui": map[string]any{"xvfb": whichTool([]string{"Xvfb"}) != "", "frames": haveFrames(), "input": whichTool([]string{"xdotool"}) != ""}})
}

func handleRunList(w http.ResponseWriter, r *http.Request) {
	root := runRoot()
	dir := q(r, "dir")
	if dir == "" {
		dir = root
	}
	abs, err := absUnder(root, dir, runLangOf(r))
	if err != nil {
		writeJSON(w, 400, map[string]any{"ok": false, "message": err.Error()})
		return
	}
	ents, err := listDir(abs)
	if err != nil {
		writeJSON(w, 400, map[string]any{"ok": false, "message": err.Error()})
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "dir": abs, "root": root, "parent": filepath.Dir(abs), "entries": ents})
}

func handleRunResolve(w http.ResponseWriter, r *http.Request) {
	root := runRoot()
	name := q(r, "name")
	if name == "" {
		writeJSON(w, 400, map[string]any{"ok": false, "message": rm(r, "Missing name", "缺少 name", "缺少 name")})
		return
	}
	cands := resolveByName(root, name)
	writeJSON(w, 200, map[string]any{"ok": true, "root": root, "name": filepath.Base(name), "candidates": cands})
}

func handleRunRead(w http.ResponseWriter, r *http.Request) {
	root := runRoot()
	abs, err := absUnder(root, q(r, "file"), runLangOf(r))
	if err != nil {
		writeJSON(w, 400, map[string]any{"ok": false, "message": err.Error()})
		return
	}
	max := int64(200 << 10)
	if v := q(r, "max"); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil && n > 0 && n <= 2<<20 {
			max = n
		}
	}
	f, err := os.Open(abs)
	if err != nil {
		writeJSON(w, 400, map[string]any{"ok": false, "message": err.Error()})
		return
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, max))
	if err != nil {
		writeJSON(w, 400, map[string]any{"ok": false, "message": err.Error()})
		return
	}
	truncated := int64(len(data)) >= max
	if !utf8.Valid(data) {
		// 二进制文件只给个提示
		writeJSON(w, 200, map[string]any{"ok": true, "file": abs, "binary": true, "content": ""})
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "file": abs, "content": string(data), "truncated": truncated})
}

func handleRunLang(w http.ResponseWriter, r *http.Request) {
	root := runRoot()
	abs, err := absUnder(root, q(r, "file"), runLangOf(r))
	if err != nil {
		writeJSON(w, 400, map[string]any{"ok": false, "message": err.Error()})
		return
	}
	lang := findLang(abs)
	if lang == nil {
		writeJSON(w, 200, map[string]any{"ok": true, "file": abs, "lang": "", "supported": false,
			"message": rm(r, "Unknown file type: ", "认不出这种文件类型：", "認不出這種檔案類型：") + filepath.Ext(abs)})
		return
	}
	tool := whichTool(lang.Need)
	build := ""
	run := ""
	base := strings.TrimSuffix(filepath.Base(abs), filepath.Ext(abs))
	dir := filepath.Dir(abs)
	bin := filepath.Join(os.TempDir(), "rcsrun-"+base, base)
	s := &runSession{File: abs}
	if len(lang.Build) > 0 {
		build = joinCmds(lang.Build, s, bin, os.TempDir(), dir, base)
	}
	if len(lang.Run) > 0 {
		run = joinCmds(lang.Run, s, bin, os.TempDir(), dir, base)
	}
	writeJSON(w, 200, map[string]any{"ok": true, "file": abs, "lang": lang.Name, "supported": true,
		"ready": len(lang.Need) == 0 || tool != "", "tool": tool, "need": lang.Need,
		"build": build, "run": run})
}

func handleRunStart(w http.ResponseWriter, r *http.Request) {
	mode := q(r, "mode")
	if mode == "" {
		mode = "term"
	}
	s, err := startRun(q(r, "file"), mode, runLangOf(r))
	if err != nil {
		writeJSON(w, 400, map[string]any{"ok": false, "message": err.Error()})
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "id": s.ID, "file": s.File, "lang": s.Lang, "mode": s.Mode})
}

func (s *runSession) snapshot(from int64) map[string]any {
	out, next := s.readFrom(from)
	s.mu.Lock()
	phase := s.Phase
	code := s.Code
	dropped := s.Dropped
	gui := s.gui
	s.mu.Unlock()
	res := map[string]any{
		"ok": true, "id": s.ID, "file": s.File, "lang": s.Lang, "mode": s.Mode,
		"phase": phase, "code": code, "out": out, "off": next, "dropped": dropped,
		"alive": phase == "building" || phase == "running",
	}
	if gui != nil {
		res["gui"] = gui
	}
	return res
}

func handleRunPoll(w http.ResponseWriter, r *http.Request) {
	runsMu.Lock()
	s := runs[q(r, "id")]
	runsMu.Unlock()
	if s == nil {
		writeJSON(w, 404, map[string]any{"ok": false, "message": rm(r, "This run has ended", "这个运行已经结束了", "這個執行已經結束了")})
		return
	}
	from, _ := strconv.ParseInt(q(r, "off"), 10, 64)
	writeJSON(w, 200, s.snapshot(from))
}

func handleRunStop(w http.ResponseWriter, r *http.Request) {
	runsMu.Lock()
	s := runs[q(r, "id")]
	runsMu.Unlock()
	if s == nil {
		writeJSON(w, 404, map[string]any{"ok": false, "message": rm(r, "This run has ended", "这个运行已经结束了", "這個執行已經結束了")})
		return
	}
	s.once.Do(func() { close(s.stop) })
	s.mu.Lock()
	proc := s.proc
	s.mu.Unlock()
	if proc != nil {
		_ = proc.killTree()
	} else {
		s.setPhase("stopped", -1)
	}
	writeJSON(w, 200, map[string]any{"ok": true})
}

func handleRunResize(w http.ResponseWriter, r *http.Request) {
	runsMu.Lock()
	s := runs[q(r, "id")]
	runsMu.Unlock()
	if s == nil {
		writeJSON(w, 404, map[string]any{"ok": false, "message": rm(r, "This run has ended", "这个运行已经结束了", "這個執行已經結束了")})
		return
	}
	cols, _ := strconv.Atoi(q(r, "cols"))
	rows, _ := strconv.Atoi(q(r, "rows"))
	if cols <= 0 {
		cols = 120
	}
	if rows <= 0 {
		rows = 36
	}
	s.mu.Lock()
	pty := s.pty
	s.mu.Unlock()
	if pty != nil {
		_ = pty.SetSize(uint16(cols), uint16(rows))
	}
	writeJSON(w, 200, map[string]any{"ok": true})
}

func handleRunInput(w http.ResponseWriter, r *http.Request) {
	runsMu.Lock()
	s := runs[q(r, "id")]
	runsMu.Unlock()
	if s == nil {
		writeJSON(w, 404, map[string]any{"ok": false, "message": rm(r, "This run has ended", "这个运行已经结束了", "這個執行已經結束了")})
		return
	}
	kind := q(r, "type")
	s.mu.Lock()
	disp := ""
	if s.gui != nil {
		disp = s.gui.Display
	}
	pty := s.pty
	s.mu.Unlock()

	// 图形模式优先把事件送给窗口系统
	if disp != "" && whichTool([]string{"xdotool"}) != "" {
		env := append(os.Environ(), "DISPLAY="+disp)
		var args []string
		switch kind {
		case "move":
			args = []string{"mousemove", q(r, "x"), q(r, "y")}
		case "down":
			args = []string{"mousemove", q(r, "x"), q(r, "y"), "mousedown", strconv.Itoa(btn(r))}
		case "up":
			args = []string{"mouseup", strconv.Itoa(btn(r))}
		case "click":
			args = []string{"mousemove", q(r, "x"), q(r, "y"), "click", strconv.Itoa(btn(r))}
		case "wheel":
			args = []string{"click", "--repeat", strconv.Itoa(wheelCount(r)), strconv.Itoa(wheelBtn(r))}
		case "key":
			focusUnderPointer(env)
			args = []string{"key", "--clearmodifiers", q(r, "key")}
		case "text":
			focusUnderPointer(env)
			args = []string{"type", "--clearmodifiers", "--delay", "12", q(r, "text")}
		}
		if len(args) > 0 {
			cmd := exec.Command("xdotool", args...)
			cmd.Env = env
			if err := cmd.Run(); err != nil {
				writeJSON(w, 500, map[string]any{"ok": false, "message": rm(r, "xdotool failed: ", "xdotool 失败：", "xdotool 失敗：") + err.Error()})
				return
			}
			writeJSON(w, 200, map[string]any{"ok": true})
			return
		}
	}

	// 终端模式：写进 pty，当作键盘输入
	if pty != nil {
		var data []byte
		switch kind {
		case "text":
			data = []byte(q(r, "text"))
		case "key":
			data = keyToBytes(q(r, "key"))
		}
		if len(data) > 0 {
			if _, err := pty.Write(data); err != nil {
				writeJSON(w, 500, map[string]any{"ok": false, "message": err.Error()})
				return
			}
		}
	}
	writeJSON(w, 200, map[string]any{"ok": true})
}

// focusUnderPointer 把焦点交给鼠标所在的窗口。Xvfb 里没有窗口管理器，
// 焦点不会自动跟随指针，键盘事件会丢。
func focusUnderPointer(env []string) {
	cmd := exec.Command("xdotool", "getmouselocation", "--shell")
	cmd.Env = env
	out, err := cmd.Output()
	if err != nil {
		return
	}
	wid := ""
	for _, line := range strings.Split(string(out), "\n") {
		if strings.HasPrefix(line, "WINDOW=") {
			wid = strings.TrimPrefix(line, "WINDOW=")
		}
	}
	if wid == "" || wid == "0" {
		return
	}
	f := exec.Command("xdotool", "windowfocus", wid)
	f.Env = env
	_ = f.Run()
}

func btn(r *http.Request) int {
	n, _ := strconv.Atoi(q(r, "button"))
	if n <= 0 {
		n = 1
	}
	return n
}

func wheelCount(r *http.Request) int {
	n, _ := strconv.Atoi(q(r, "n"))
	if n <= 0 {
		n = 1
	}
	if n > 20 {
		n = 20
	}
	return n
}

func wheelBtn(r *http.Request) int {
	if q(r, "dir") == "up" {
		return 4
	}
	return 5
}

func keyToBytes(k string) []byte {
	switch k {
	case "Enter":
		return []byte{'\r'}
	case "Tab":
		return []byte{'\t'}
	case "Backspace":
		return []byte{0x7f}
	case "Escape":
		return []byte{0x1b}
	case "Up":
		return []byte("\x1b[A")
	case "Down":
		return []byte("\x1b[B")
	case "Left":
		return []byte("\x1b[D")
	case "Right":
		return []byte("\x1b[C")
	case "CtrlC":
		return []byte{0x03}
	case "CtrlD":
		return []byte{0x04}
	case "Space":
		return []byte{' '}
	}
	return []byte(k)
}

func handleRunFrame(w http.ResponseWriter, r *http.Request) {
	runsMu.Lock()
	s := runs[q(r, "id")]
	runsMu.Unlock()
	if s == nil {
		writeJSON(w, 404, map[string]any{"ok": false, "message": rm(r, "This run has ended", "这个运行已经结束了", "這個執行已經結束了")})
		return
	}
	s.mu.Lock()
	gui := s.gui
	s.mu.Unlock()
	if gui == nil {
		writeJSON(w, 400, map[string]any{"ok": false, "message": rm(r, "Not a GUI run", "不是图形运行", "不是圖形執行")})
		return
	}
	if !gui.Frames {
		writeJSON(w, 400, map[string]any{"ok": false, "message": rm(r, "ImageMagick import is not installed — cannot grab frames", "本机没有 ImageMagick 的 import，抓不了画面", "本機沒有 ImageMagick 的 import，抓不了畫面")})
		return
	}
	bin := whichTool([]string{"import", "magick"})
	args := []string{"-display", gui.Display, "-window", "root", "png:-"}
	if filepath.Base(bin) == "magick" {
		args = append([]string{"import"}, args...)
	}
	cmd := exec.Command(bin, args...)
	var out bytes.Buffer
	cmd.Stdout = &out
	var errb bytes.Buffer
	cmd.Stderr = &errb
	if err := cmd.Run(); err != nil || out.Len() == 0 {
		msg := strings.TrimSpace(errb.String())
		if msg == "" {
			msg = rm(r, "Frame grab failed", "抓帧失败", "抓幀失敗")
		}
		writeJSON(w, 500, map[string]any{"ok": false, "message": msg})
		return
	}
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(out.Bytes())
}

// 会话记录留 10 分钟方便前端反复轮询，之后回收。
func init() {
	go func() {
		for {
			time.Sleep(time.Minute)
			now := time.Now()
			runsMu.Lock()
			for id, s := range runs {
				if !s.isFinished() {
					continue
				}
				s.mu.Lock()
				idle := now.Sub(s.finishedAt)
				s.mu.Unlock()
				if idle > 10*time.Minute {
					delete(runs, id)
				}
			}
			runsMu.Unlock()
		}
	}()
}
