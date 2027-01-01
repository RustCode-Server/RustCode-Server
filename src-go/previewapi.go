// RustCode-Server :: previewapi.go
// 编辑器里的「网页预览」后端：把 HTML / XHTML / MHTML / MHT 读出来交给前端渲染，
// 页面里相对引用的样式、脚本、图片由 /api/run/asset 原样送出。
//
// 和 runapi.go、vcsapi.go 共用同一个回环 API 端口（go.port+1），鉴权由 Rust 侧完成。
package main

import (
	"bytes"
	"encoding/base64"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"mime/quotedprintable"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

const (
	previewMaxFile  = 8 << 20  // 单个待预览文件上限
	previewMaxPart  = 8 << 20  // MHTML 里单个 part 上限
	previewMaxAll   = 24 << 20 // MHTML 总上限
	previewMaxAsset = 24 << 20 // 单个资源上限
)

var previewExts = map[string]bool{
	".html": true, ".htm": true, ".xhtml": true, ".xht": true, ".mhtml": true, ".mht": true,
}

// 属性里的引用：src / href / poster / data-src
var assetRefRe = regexp.MustCompile(`(?i)(\s(?:src|href|poster|data-src)\s*=\s*)(["'])([^"']*)(["'])`)

// 不用改写的引用：协议、协议相对、锚点、查询
var skipRefRe = regexp.MustCompile(`(?i)^(?:[a-z][a-z0-9+.-]*:|//|#|\?)`)

var mhtmlBoundaryRe = regexp.MustCompile(`(?i)boundary\s*=\s*"?([^";\r\n]+)"?`)

func handleRunPreview(w http.ResponseWriter, r *http.Request) {
	lang := runLangOf(r)
	abs, err := absUnder(runRoot(), q(r, "file"), lang)
	if err != nil {
		writeJSON(w, 400, map[string]any{"ok": false, "message": err.Error()})
		return
	}
	ext := strings.ToLower(filepath.Ext(abs))
	if !previewExts[ext] {
		writeJSON(w, 400, map[string]any{"ok": false,
			"message": tt(lang, "This file type cannot be previewed: ", "这种类型不能预览：", "這種類型不能預覽：") + ext})
		return
	}
	st, err := os.Stat(abs)
	if err != nil {
		writeJSON(w, 400, map[string]any{"ok": false, "message": err.Error()})
		return
	}
	if st.IsDir() {
		writeJSON(w, 400, map[string]any{"ok": false,
			"message": tt(lang, "That is a directory", "这是一个目录", "這是一個目錄")})
		return
	}
	if st.Size() > previewMaxFile {
		writeJSON(w, 400, map[string]any{"ok": false,
			"message": tt(lang, "File is too large to preview (8 MB limit)", "文件太大，预览只支持 8MB 以内", "檔案太大，預覽只支援 8MB 以內")})
		return
	}

	kind := "html"
	inline := 0
	var html []byte
	if ext == ".mhtml" || ext == ".mht" {
		kind = "mhtml"
		html, inline, err = parseMHTMLFile(abs, lang)
	} else {
		html, err = os.ReadFile(abs)
		if err == nil {
			html = rewriteAssetRefs(html, filepath.Dir(abs))
		}
	}
	if err != nil {
		writeJSON(w, 400, map[string]any{"ok": false, "message": err.Error()})
		return
	}

	writeJSON(w, 200, map[string]any{
		"ok": true, "file": abs, "kind": kind, "mime": "text/html",
		"size": len(html), "inline": inline,
		"html": base64.StdEncoding.EncodeToString(html),
	})
}

// 把 HTML 里的相对引用换成 rcsasset:<编码后的绝对路径>，由前端补上真实地址与 token。
func rewriteAssetRefs(data []byte, dir string) []byte {
	return assetRefRe.ReplaceAllFunc(data, func(m []byte) []byte {
		sub := assetRefRe.FindSubmatch(m)
		if len(sub) < 5 {
			return m
		}
		raw := string(sub[3])
		if raw == "" || skipRefRe.MatchString(raw) {
			return m
		}
		clean := raw
		if i := strings.IndexAny(clean, "#?"); i >= 0 {
			clean = clean[:i]
		}
		if clean == "" {
			return m
		}
		target := clean
		if u, err := url.PathUnescape(clean); err == nil {
			target = u
		}
		p := target
		if !filepath.IsAbs(p) {
			p = filepath.Join(dir, filepath.FromSlash(p))
		}
		info, err := os.Stat(p)
		if err != nil || info.IsDir() {
			return m
		}
		out := make([]byte, 0, len(m)+32)
		out = append(out, sub[1]...)
		out = append(out, sub[2]...)
		out = append(out, "rcsasset:"...)
		out = append(out, url.QueryEscape(p)...)
		out = append(out, sub[2]...)
		return out
	})
}

func decodeCTE(enc string, body []byte) []byte {
	switch enc {
	case "base64":
		var sb strings.Builder
		for _, b := range body {
			if b == '\n' || b == '\r' || b == ' ' || b == '\t' {
				continue
			}
			sb.WriteByte(b)
		}
		if out, err := base64.StdEncoding.DecodeString(sb.String()); err == nil {
			return out
		}
		return body
	case "quoted-printable":
		out, err := io.ReadAll(quotedprintable.NewReader(bytes.NewReader(body)))
		if err == nil {
			return out
		}
		return body
	}
	return body
}

// 一个 MHTML 的 part 可能被几种写法引用：完整 Content-Location、只取路径、只取文件名。
func mhtmlKeys(loc string) []string {
	loc = strings.TrimSpace(loc)
	if loc == "" {
		return nil
	}
	keys := []string{loc}
	base := loc
	if u, err := url.Parse(loc); err == nil && u.Path != "" {
		base = u.Path
		keys = append(keys, u.Path)
		if u.RawQuery != "" {
			keys = append(keys, u.Path+"?"+u.RawQuery)
		}
	}
	if b := filepath.Base(base); b != "" && b != "/" && b != "." {
		keys = append(keys, b)
	}
	seen := map[string]bool{}
	out := keys[:0]
	for _, k := range keys {
		if k == "" || seen[k] {
			continue
		}
		seen[k] = true
		out = append(out, k)
	}
	return out
}

func parseMHTMLFile(path, lang string) ([]byte, int, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, 0, err
	}
	if len(raw) > previewMaxAll {
		return nil, 0, errors.New(tt(lang, "MHTML file is too large (24 MB limit)", "MHTML 文件太大，超过 24MB 上限", "MHTML 檔案太大，超過 24MB 上限"))
	}
	head := string(raw)
	if len(head) > 65536 {
		head = head[:65536]
	}
	m := mhtmlBoundaryRe.FindStringSubmatch(head)
	if len(m) < 2 {
		return nil, 0, errors.New(tt(lang, "Not a multipart MHTML file (no boundary found)", "这不是多部分的 MHTML（找不到 boundary）", "這不是多部分的 MHTML（找不到 boundary）"))
	}
	boundary := m[1]

	mr := multipart.NewReader(bytes.NewReader(raw), boundary)
	var main []byte
	type part struct {
		ctype string
		loc   string
		data  []byte
	}
	var parts []part
	for {
		p, perr := mr.NextPart()
		if perr == io.EOF {
			break
		}
		if perr != nil {
			return nil, 0, errors.New(tt(lang, "Cannot parse MHTML parts: ", "解析 MHTML 分段失败：", "解析 MHTML 分段失敗：") + perr.Error())
		}
		body, rerr := io.ReadAll(io.LimitReader(p, previewMaxPart))
		if rerr != nil {
			return nil, 0, rerr
		}
		body = decodeCTE(strings.ToLower(strings.TrimSpace(p.Header.Get("Content-Transfer-Encoding"))), body)
		ctype := strings.ToLower(strings.TrimSpace(p.Header.Get("Content-Type")))
		if ctype == "" {
			ctype = "application/octet-stream"
		}
		loc := strings.TrimSpace(p.Header.Get("Content-Location"))
		if main == nil && strings.HasPrefix(ctype, "text/html") {
			main = body
			continue
		}
		parts = append(parts, part{ctype: ctype, loc: loc, data: body})
	}
	if main == nil {
		return nil, 0, errors.New(tt(lang, "No text/html part inside this MHTML", "这个 MHTML 里没有 text/html 部分", "這個 MHTML 裡沒有 text/html 部分"))
	}

	inline := 0
	for _, pt := range parts {
		if len(pt.data) == 0 {
			continue
		}
		uri := "data:" + pt.ctype + ";base64," + base64.StdEncoding.EncodeToString(pt.data)
		for _, k := range mhtmlKeys(pt.loc) {
			for _, pat := range []string{"\"%s\"", "'%s'", "url(%s)", "url('%s')", "url(\"%s\")"} {
				needle := strings.Replace(pat, "%s", k, 1)
				if !bytes.Contains(main, []byte(needle)) {
					continue
				}
				repl := strings.Replace(pat, "%s", uri, 1)
				main = []byte(strings.ReplaceAll(string(main), needle, repl))
				inline++
				break
			}
		}
	}
	main = rewriteAssetRefs(main, filepath.Dir(path))
	return main, inline, nil
}

var previewMime = map[string]string{
	".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
	".webp": "image/webp", ".avif": "image/avif", ".svg": "image/svg+xml", ".ico": "image/x-icon",
	".bmp": "image/bmp",
	".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8", ".json": "application/json; charset=utf-8",
	".map": "application/json; charset=utf-8", ".txt": "text/plain; charset=utf-8",
	".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
	".eot": "application/vnd.ms-fontobject",
	".mp4": "video/mp4", ".webm": "video/webm", ".mp3": "audio/mpeg", ".wav": "audio/wav",
	".ogg": "audio/ogg", ".pdf": "application/pdf", ".wasm": "application/wasm",
}

// 预览页面里引用到的本地资源：原样吐字节，类型按扩展名给。
func handleRunAsset(w http.ResponseWriter, r *http.Request) {
	lang := runLangOf(r)
	abs, err := absUnder(runRoot(), q(r, "file"), lang)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	st, err := os.Stat(abs)
	if err != nil || st.IsDir() {
		http.Error(w, tt(lang, "Not found", "找不到文件", "找不到檔案"), http.StatusNotFound)
		return
	}
	if st.Size() > previewMaxAsset {
		http.Error(w, tt(lang, "Asset is too large", "资源太大", "資源太大"), http.StatusRequestEntityTooLarge)
		return
	}
	f, err := os.Open(abs)
	if err != nil {
		http.Error(w, err.Error(), http.StatusNotFound)
		return
	}
	defer f.Close()
	ext := strings.ToLower(filepath.Ext(abs))
	ct := previewMime[ext]
	if ct == "" {
		if guess := mime.TypeByExtension(ext); guess != "" {
			ct = guess
		} else {
			ct = "application/octet-stream"
		}
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Content-Length", strconv.FormatInt(st.Size(), 10))
	w.Header().Set("Cache-Control", "private, max-age=10")
	_, _ = io.Copy(w, f)
}
