// RustCode-Server :: vcsapi.go
// 内置的版本控制后端：Git 用纯 Go 的 go-git 实现，SVN 用 HTTP(DAV) 自行检出。
// 目的：克隆远端仓库不再依赖本机装没装 git / svn，远端地址填上就能用。
//
// 这个 HTTP 服务不自己挑端口，固定监听 go.port+1（Rust 侧把 /api/vcs/* 反代过来），
// 只绑回环地址，鉴权由 Rust 侧完成。
package main

import (
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"sort"
	"sync"
	"strings"
	"time"

	git "github.com/go-git/go-git/v5"
	"github.com/go-git/go-git/v5/plumbing"
	"github.com/go-git/go-git/v5/plumbing/object"
	"github.com/go-git/go-git/v5/plumbing/transport"
	githttp "github.com/go-git/go-git/v5/plumbing/transport/http"
)

// vcsAPIPortOffset：API 端口相对 go.port 的偏移，Rust 侧用同一个约定。
const vcsAPIPortOffset = 1

func init() {
	cfgPath := "config/rustcode.json"
	args := os.Args
	for i := 1; i < len(args); i++ {
		if (args[i] == "-config" || args[i] == "--config") && i+1 < len(args) {
			cfgPath = args[i+1]
			i++
		}
	}
	cfg, err := LoadConfig(cfgPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[vcsapi] failed to read config; built-in VCS backend not started: %v\n", err)
		return
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/api/vcs/", handleVCS)
	mux.HandleFunc("/api/run/", handleRun)
	addr := fmt.Sprintf("127.0.0.1:%d", cfg.Go.Port+vcsAPIPortOffset)
	srv := &http.Server{Addr: addr, Handler: mux, ReadHeaderTimeout: 15 * time.Second}
	go func() {
		if e := srv.ListenAndServe(); e != nil {
			fmt.Fprintf(os.Stderr, "[vcsapi] built-in VCS backend failed to listen on %s: %v\n", addr, e)
		}
	}()
}

/* ------------------------------ 通用 ------------------------------ */

type vcsResult struct {
	OK      bool     `json:"ok"`
	Message string   `json:"message,omitempty"`
	Dir     string   `json:"dir,omitempty"`
	Branch  string   `json:"branch,omitempty"`
	Head    string   `json:"head,omitempty"`
	Remote  string   `json:"remote,omitempty"`
	Files   int      `json:"files,omitempty"`
	Tags    []string `json:"tags,omitempty"`
	Changes []change `json:"changes,omitempty"`
	Kind    string   `json:"kind,omitempty"`
}

type change struct {
	Status string `json:"s"`
	Path   string `json:"p"`
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	body, err := json.Marshal(v)
	if err != nil {
		http.Error(w, err.Error(), 500)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Length", fmt.Sprintf("%d", len(body)))
	w.WriteHeader(code)
	_, _ = w.Write(body)
}

func writeErr(w http.ResponseWriter, code int, err error) {
	writeJSON(w, code, vcsResult{OK: false, Message: err.Error()})
}

func q(r *http.Request, name string) string {
	return strings.TrimSpace(r.URL.Query().Get(name))
}

func handleVCS(w http.ResponseWriter, r *http.Request) {
	defer func() {
		if rec := recover(); rec != nil {
			writeErr(w, 500, fmt.Errorf("后端内部错误: %v", rec))
		}
	}()

	switch r.URL.Path {
	case "/api/vcs/ping":
		writeJSON(w, 200, map[string]any{"ok": true, "engine": "go-git", "svn": "http-dav"})
	case "/api/vcs/git/clone":
		v := gitClone(r)
		respond(w, v)
	case "/api/vcs/git/status":
		v := gitStatus(r)
		respond(w, v)
	case "/api/vcs/git/commit":
		v := gitCommit(r)
		respond(w, v)
	case "/api/vcs/git/push":
		v := gitPush(r)
		respond(w, v)
	case "/api/vcs/git/tag":
		v := gitTag(r)
		respond(w, v)
	case "/api/vcs/git/init":
		v := gitInit(r)
		respond(w, v)
	case "/api/vcs/svn/checkout":
		v := svnCheckout(r)
		respond(w, v)
	default:
		writeErr(w, 404, errors.New("未知的 VCS 接口: "+r.URL.Path))
	}
}

type vcsOut struct {
	res vcsResult
	err error
}

func respond(w http.ResponseWriter, out vcsOut) {
	if out.err != nil {
		writeErr(w, 400, out.err)
		return
	}
	out.res.OK = true
	writeJSON(w, 200, out.res)
}

/// pickDir：目标目录为空时按远端地址推一个仓库名，相对路径落到当前工作目录。
func pickDir(dir, rawURL string) string {
	dir = strings.TrimSpace(dir)
	u := strings.TrimSuffix(strings.TrimSuffix(rawURL, "/"), ".git")
	if i := strings.LastIndexAny(u, "/\\:"); i >= 0 {
		u = u[i+1:]
	}
	if dir == "" {
		dir = u
	}
	if dir == "" {
		dir = "repo"
	}
	return filepath.Clean(dir)
}

func gitAuth(user, pass string) (transport.AuthMethod, error) {
	if user == "" && pass == "" {
		return nil, nil
	}
	return &githttp.BasicAuth{Username: user, Password: pass}, nil
}

/* ------------------------------ Git ------------------------------ */

func gitClone(r *http.Request) vcsOut {
	rawURL := q(r, "url")
	if rawURL == "" {
		return vcsOut{err: errors.New("缺少 url")}
	}
	dir := pickDir(q(r, "dir"), rawURL)
	if _, err := os.Stat(dir); err == nil {
		if entries, e := os.ReadDir(dir); e == nil && len(entries) > 0 {
			return vcsOut{err: fmt.Errorf("目标目录 %s 已存在且非空", dir)}
		}
	}
	auth, err := gitAuth(q(r, "user"), q(r, "pass"))
	if err != nil {
		return vcsOut{err: err}
	}
	depth := 0
	if q(r, "depth") == "1" {
		depth = 1
	}
	opts := &git.CloneOptions{URL: rawURL, Depth: depth, Auth: auth}
	if br := q(r, "branch"); br != "" {
		opts.ReferenceName = plumbing.NewBranchReferenceName(br)
		opts.SingleBranch = true
	}
	repo, err := git.PlainClone(dir, false, opts)
	if err != nil && !errors.Is(err, git.ErrRepositoryAlreadyExists) {
		return vcsOut{err: fmt.Errorf("克隆失败: %w", err)}
	}
	out := vcsResult{Dir: dir, Kind: "git"}
	if repo != nil {
		if head, e := repo.Head(); e == nil {
			out.Head = head.Hash().String()[:7]
			out.Branch = head.Name().Short()
		}
		if rem, e := repo.Remote("origin"); e == nil {
			if cfg := rem.Config(); len(cfg.URLs) > 0 {
				out.Remote = cfg.URLs[0]
			}
		}
	}
	out.Message = "已克隆到 " + dir
	out.Files = countFiles(dir)
	return vcsOut{res: out}
}

func gitStatus(r *http.Request) vcsOut {
	dir := strings.TrimSpace(q(r, "dir"))
	if dir == "" {
		dir = "."
	}
	repo, err := git.PlainOpen(dir)
	if err != nil {
		return vcsOut{err: fmt.Errorf("不是 git 仓库: %w", err)}
	}
	out := vcsResult{Dir: dir, Kind: "git"}
	if head, e := repo.Head(); e == nil {
		out.Head = head.Hash().String()[:7]
		out.Branch = head.Name().Short()
	}
	if rem, e := repo.Remote("origin"); e == nil {
		if cfg := rem.Config(); len(cfg.URLs) > 0 {
			out.Remote = cfg.URLs[0]
		}
	}
	if w, e := repo.Worktree(); e == nil {
		if st, e2 := w.Status(); e2 == nil {
			for file, s := range st {
				out.Changes = append(out.Changes, change{Status: string(s.Staging) + string(s.Worktree), Path: filepath.ToSlash(file)})
			}
		}
	}
	sort.Slice(out.Changes, func(i, j int) bool { return out.Changes[i].Path < out.Changes[j].Path })
	if tags, e := repo.Tags(); e == nil {
		tags.ForEach(func(ref *plumbing.Reference) error {
			out.Tags = append(out.Tags, ref.Name().Short())
			return nil
		})
		sort.Strings(out.Tags)
		if len(out.Tags) > 12 {
			out.Tags = out.Tags[len(out.Tags)-12:]
		}
	}
	return vcsOut{res: out}
}

func gitCommit(r *http.Request) vcsOut {
	dir := strings.TrimSpace(q(r, "dir"))
	if dir == "" {
		dir = "."
	}
	msg := q(r, "message")
	if msg == "" {
		return vcsOut{err: errors.New("提交说明不能为空")}
	}
	repo, err := git.PlainOpen(dir)
	if err != nil {
		return vcsOut{err: fmt.Errorf("不是 git 仓库: %w", err)}
	}
	w, err := repo.Worktree()
	if err != nil {
		return vcsOut{err: err}
	}
	if err := w.AddWithOptions(&git.AddOptions{All: true}); err != nil {
		return vcsOut{err: fmt.Errorf("暂存失败: %w", err)}
	}
	name := q(r, "name")
	mail := q(r, "email")
	if name == "" {
		name = "RustCode"
	}
	if mail == "" {
		mail = "rustcode@localhost"
	}
	hash, err := w.Commit(msg, &git.CommitOptions{
		Author: &object.Signature{Name: name, Email: mail, When: time.Now()},
	})
	if err != nil {
		return vcsOut{err: fmt.Errorf("提交失败: %w", err)}
	}
	return vcsOut{res: vcsResult{Dir: dir, Kind: "git", Head: hash.String()[:7], Message: "已提交 " + hash.String()[:7]}}
}

func gitPush(r *http.Request) vcsOut {
	dir := strings.TrimSpace(q(r, "dir"))
	if dir == "" {
		dir = "."
	}
	repo, err := git.PlainOpen(dir)
	if err != nil {
		return vcsOut{err: fmt.Errorf("不是 git 仓库: %w", err)}
	}
	auth, err := gitAuth(q(r, "user"), q(r, "pass"))
	if err != nil {
		return vcsOut{err: err}
	}
	err = repo.Push(&git.PushOptions{Auth: auth, RemoteName: "origin"})
	if err != nil && !errors.Is(err, git.NoErrAlreadyUpToDate) {
		return vcsOut{err: fmt.Errorf("推送失败: %w", err)}
	}
	msg := "已推送到 origin"
	if err != nil {
		msg = "远端已是最新，无需推送"
	}
	return vcsOut{res: vcsResult{Dir: dir, Kind: "git", Message: msg}}
}

func gitTag(r *http.Request) vcsOut {
	dir := strings.TrimSpace(q(r, "dir"))
	if dir == "" {
		dir = "."
	}
	name := q(r, "name")
	if name == "" {
		return vcsOut{err: errors.New("标签名不能为空")}
	}
	repo, err := git.PlainOpen(dir)
	if err != nil {
		return vcsOut{err: fmt.Errorf("不是 git 仓库: %w", err)}
	}
	head, err := repo.Head()
	if err != nil {
		return vcsOut{err: fmt.Errorf("仓库还没有提交: %w", err)}
	}
	tagger := &object.Signature{Name: q(r, "name_owner"), Email: "rustcode@localhost", When: time.Now()}
	if tagger.Name == "" {
		tagger.Name = "RustCode"
	}
	_, err = repo.CreateTag(name, head.Hash(), &git.CreateTagOptions{Tagger: tagger, Message: q(r, "message")})
	if err != nil {
		return vcsOut{err: fmt.Errorf("打标签失败: %w", err)}
	}
	return vcsOut{res: vcsResult{Dir: dir, Kind: "git", Message: "已打标签 " + name}}
}

func gitInit(r *http.Request) vcsOut {
	dir := pickDir(q(r, "dir"), "")
	repo, err := git.PlainInit(dir, false)
	if err != nil && !errors.Is(err, git.ErrRepositoryAlreadyExists) {
		return vcsOut{err: fmt.Errorf("初始化失败: %w", err)}
	}
	out := vcsResult{Dir: dir, Kind: "git", Message: "已初始化空仓库 " + dir}
	if repo != nil {
		_ = repo
	}
	return vcsOut{res: out}
}

func countFiles(dir string) int {
	n := 0
	_ = filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return nil
		}
		if info.IsDir() && info.Name() == ".git" {
			return filepath.SkipDir
		}
		if !info.IsDir() {
			n++
		}
		return nil
	})
	return n
}

/* ------------------------------ SVN ------------------------------ */

// svnCheckout 用 HTTP(DAV) 把远端 SVN 目录树拉下来。
// 只做检出（不写 .svn 元数据），因此得到的是一份可直接编辑的只读来源副本。
// 目录用 PROPFIND 逐层列，文件下载走 8 并发，避免一个个排队把一个大目录拖到几分钟。
func svnCheckout(r *http.Request) vcsOut {
	rawURL := q(r, "url")
	if rawURL == "" {
		return vcsOut{err: errors.New("缺少 url")}
	}
	if !strings.HasPrefix(rawURL, "http://") && !strings.HasPrefix(rawURL, "https://") {
		return vcsOut{err: errors.New("SVN 需要 http/https 地址（本机没装 svn，svn:// 协议无法使用）")}
	}
	base, err := url.Parse(strings.TrimSuffix(rawURL, "/"))
	if err != nil {
		return vcsOut{err: fmt.Errorf("地址不合法: %w", err)}
	}
	dir := pickDir(q(r, "dir"), base.Path)
	user, pass := q(r, "user"), q(r, "pass")
	client := &http.Client{Timeout: 180 * time.Second}

	rootTrim := strings.TrimSuffix(base.Path, "/")
	if rootTrim == "" {
		rootTrim = "/"
	}

	listDir := func(href, depth string) ([]davEntry, error) {
		u := *base
		u.Path = href
		u.RawQuery = ""
		req, e := http.NewRequest("PROPFIND", u.String(), strings.NewReader(
			`<?xml version="1.0" encoding="utf-8"?><propfind xmlns="DAV:"><prop><resourcetype/><getcontentlength/></prop></propfind>`))
		if e != nil {
			return nil, e
		}
		req.Header.Set("Depth", depth)
		req.Header.Set("Content-Type", "text/xml; charset=utf-8")
		req.Header.Set("User-Agent", "RustCode-Server")
		if user != "" || pass != "" {
			req.SetBasicAuth(user, pass)
		}
		resp, e := client.Do(req)
		if e != nil {
			return nil, e
		}
		defer resp.Body.Close()
		if resp.StatusCode == 401 {
			return nil, errors.New("SVN 需要账号密码，或者账号密码不对")
		}
		if resp.StatusCode != 207 && resp.StatusCode != 200 {
			return nil, fmt.Errorf("SVN 返回 %s", resp.Status)
		}
		body, e := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
		if e != nil {
			return nil, e
		}
		var ms davMultistatus
		if e := xml.Unmarshal(body, &ms); e != nil {
			return nil, fmt.Errorf("解析 SVN 目录列表失败: %w", e)
		}
		out := make([]davEntry, 0, len(ms.Responses))
		for _, resp := range ms.Responses {
			hp := resp.Href
			if dec, e := url.PathUnescape(hp); e == nil {
				hp = dec
			}
			hp = strings.TrimSuffix(hp, "/")
			if hp == "" || hp == rootTrim {
				continue
			}
			it := davEntry{href: hp}
			for _, ps := range resp.Propstat {
				if ps.Prop.Resourcetype.Collection != nil {
					it.isDir = true
				}
			}
			out = append(out, it)
		}
		return out, nil
	}

	if err := os.MkdirAll(dir, 0o755); err != nil {
		return vcsOut{err: fmt.Errorf("创建目录失败: %w", err)}
	}

	type fileJob struct {
		href, rel, local string
	}
	jobs := make(chan fileJob, 256)
	var wg sync.WaitGroup
	var mu sync.Mutex
	var firstErr error
	var fileCount int
	var totalBytes int64

	const maxFiles = 20000
	const maxBytes = int64(2 << 30)

	download := func(j fileJob) error {
		u := *base
		u.Path = j.href
		u.RawQuery = ""
		req, e := http.NewRequest("GET", u.String(), nil)
		if e != nil {
			return e
		}
		req.Header.Set("User-Agent", "RustCode-Server")
		if user != "" || pass != "" {
			req.SetBasicAuth(user, pass)
		}
		resp, e := client.Do(req)
		if e != nil {
			return fmt.Errorf("下载 %s 失败: %w", j.rel, e)
		}
		defer resp.Body.Close()
		if resp.StatusCode != 200 {
			return fmt.Errorf("下载 %s 失败: %s", j.rel, resp.Status)
		}
		if e := os.MkdirAll(filepath.Dir(j.local), 0o755); e != nil {
			return e
		}
		f, e := os.Create(j.local)
		if e != nil {
			return e
		}
		n, e := io.Copy(f, resp.Body)
		cerr := f.Close()
		if e != nil {
			return fmt.Errorf("写入 %s 失败: %w", j.rel, e)
		}
		if cerr != nil {
			return cerr
		}
		mu.Lock()
		fileCount++
		totalBytes += n
		over := totalBytes > maxBytes
		mu.Unlock()
		if over {
			return errors.New("检出内容超过 2GB，已停止")
		}
		return nil
	}

	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := range jobs {
				if e := download(j); e != nil {
					mu.Lock()
					if firstErr == nil || strings.Contains(firstErr.Error(), "超过 2GB") {
						firstErr = e
					}
					mu.Unlock()
				}
			}
		}()
	}

	queue := []string{rootTrim}
	visited := map[string]bool{}
	var walkErr error
	queued := 0
	for len(queue) > 0 && walkErr == nil {
		cur := queue[0]
		queue = queue[1:]
		if visited[cur] {
			continue
		}
		visited[cur] = true
		list, e := listDir(cur, "1")
		if e != nil {
			walkErr = fmt.Errorf("列目录失败(%s): %w", cur, e)
			break
		}
		for _, it := range list {
			rel := strings.TrimPrefix(it.href, rootTrim)
			rel = strings.TrimPrefix(rel, "/")
			if rel == "" || strings.HasPrefix(rel, "!svn") || strings.Contains(rel, "/!svn") {
				continue
			}
			local := filepath.Join(dir, filepath.FromSlash(rel))
			if it.isDir {
				_ = os.MkdirAll(local, 0o755)
				queue = append(queue, it.href)
				continue
			}
			queued++
			if queued > maxFiles {
				walkErr = fmt.Errorf("文件超过 %d 个，已停止（可改用部分目录地址再试）", maxFiles)
				break
			}
			jobs <- fileJob{href: it.href, rel: rel, local: local}
		}
	}
	close(jobs)
	wg.Wait()

	if walkErr != nil {
		return vcsOut{err: walkErr}
	}
	if firstErr != nil {
		return vcsOut{err: firstErr}
	}
	return vcsOut{res: vcsResult{
		Dir:     dir,
		Kind:    "svn",
		Files:   fileCount,
		Message: fmt.Sprintf("已检出 %d 个文件到 %s（不含 .svn 元数据）", fileCount, dir),
	}}
}

type davEntry struct {
	href  string
	isDir bool
}

type davMultistatus struct {
	XMLName   xml.Name      `xml:"multistatus"`
	Responses []davResponse `xml:"response"`
}

type davResponse struct {
	Href     string        `xml:"href"`
	Propstat []davPropstat `xml:"propstat"`
}

type davPropstat struct {
	Prop   davProp `xml:"prop"`
	Status string  `xml:"status"`
}

type davProp struct {
	ContentLength string         `xml:"getcontentlength"`
	Resourcetype  davResourcetype `xml:"resourcetype"`
}

type davResourcetype struct {
	Collection *struct{} `xml:"collection"`
}

func parseInt64(s string) (int64, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0, errors.New("空数字")
	}
	var n int64
	var err error
	_, err = fmt.Sscanf(s, "%d", &n)
	return n, err
}

var _ = path.Clean
