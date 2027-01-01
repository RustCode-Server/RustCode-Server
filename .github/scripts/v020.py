import pathlib
import sys

OK = []


def load(path):
    return pathlib.Path(path).read_text(encoding="utf-8")


def save(path, s):
    pathlib.Path(path).write_text(s, encoding="utf-8")


def rep_all(s, pairs):
    for old, new, cnt in pairs:
        n = s.count(old)
        if n == 0:
            sys.exit("NOT FOUND in patch >>>\n" + old[:300])
        if cnt is not None and n != cnt:
            sys.exit("COUNT %d != %d >>>\n%s" % (n, cnt, old[:200]))
        s = s.replace(old, new)
    return s


# ==================== 后端：提示文案三语 ====================
p = "src-go/runapi.go"
s = load(p)

s = rep_all(s, [
    (
        "/* ------------------------------ 语言表 ------------------------------ */",
        '''// tt 三语文案：zh 简体、hant 繁体，其余一律英文。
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

/* ------------------------------ 语言表 ------------------------------ */''',
        1,
    ),
    (
        'func absUnder(root, p string) (string, error) {\n\tif p == "" {\n\t\treturn "", fmt.Errorf("缺少文件参数")\n\t}',
        'func absUnder(root, p, lang string) (string, error) {\n\tif p == "" {\n\t\treturn "", errors.New(tt(lang, "No file given", "缺少文件参数", "缺少檔案參數"))\n\t}',
        1,
    ),
    (
        '\t\t\treturn "", fmt.Errorf("路径不在工作区内：%s", p)',
        '\t\t\treturn "", errors.New(tt(lang, "Path is outside the workspace: ", "路径不在工作区内：", "路徑不在工作區內：") + p)',
        1,
    ),
    (
        "func startXvfb(width, height int) (string, *exec.Cmd, error) {",
        "func startXvfb(width, height int, lang string) (string, *exec.Cmd, error) {",
        1,
    ),
    (
        '\t\treturn "", nil, fmt.Errorf("没有找到 Xvfb，图形程序需要先装上 Xvfb")',
        '\t\treturn "", nil, errors.New(tt(lang, "Xvfb not found — GUI programs need Xvfb installed", "没有找到 Xvfb，图形程序需要先装上 Xvfb", "沒找到 Xvfb，圖形程式需要先裝上 Xvfb"))',
        1,
    ),
    (
        '\t\treturn "", nil, fmt.Errorf("启动 Xvfb 失败: %v", err)',
        '\t\treturn "", nil, fmt.Errorf("%s", tt(lang, "Failed to start Xvfb: ", "启动 Xvfb 失败：", "啟動 Xvfb 失敗：")+err.Error())',
        1,
    ),
    (
        '\treturn "", nil, fmt.Errorf("Xvfb 没能起来%s", strings.TrimSpace(errb.String()))',
        '\treturn "", nil, fmt.Errorf("%s", tt(lang, "Xvfb did not come up ", "Xvfb 没能起来 ", "Xvfb 沒能起來 ")+strings.TrimSpace(errb.String()))',
        1,
    ),
    ("\tMode    string // term | gui",
     "\tMode    string // term | gui\n\tUI      string // 界面语言：en / zh / hant", 1),
    ("func startRun(file, mode string) (*runSession, error) {",
     "func startRun(file, mode, ui string) (*runSession, error) {", 1),
    ("\tabs, err := absUnder(root, file)", "\tabs, err := absUnder(root, file, ui)", 1),
    (
        '\t\treturn nil, fmt.Errorf("文件不存在：%s", abs)',
        '\t\treturn nil, errors.New(tt(ui, "File not found: ", "文件不存在：", "檔案不存在：") + abs)',
        1,
    ),
    (
        '\t\treturn nil, fmt.Errorf("这是一个目录，不能运行")',
        '\t\treturn nil, errors.New(tt(ui, "That is a directory, not a file", "这是一个目录，不能运行", "這是一個目錄，不能執行"))',
        1,
    ),
    (
        '\t\treturn nil, fmt.Errorf("认不出这种文件类型（%s）", filepath.Ext(abs))',
        '\t\treturn nil, errors.New(tt(ui, "Unknown file type (", "认不出这种文件类型（", "認不出這種檔案類型（")+filepath.Ext(abs)+"）")',
        1,
    ),
    (
        '\t\treturn nil, fmt.Errorf("%s 需要的工具不在本机：%s", lang.Name, strings.Join(lang.Need, " / "))',
        '\t\treturn nil, errors.New(tt(ui, lang.Name+" needs a tool that is not installed here: ", lang.Name+" 需要的工具不在本机：", lang.Name+" 需要的工具不在本機：")+strings.Join(lang.Need, " / "))',
        1,
    ),
    (
        '\t\treturn nil, fmt.Errorf("图形运行需要本机装 Xvfb")',
        '\t\treturn nil, errors.New(tt(ui, "GUI mode needs Xvfb installed", "图形运行需要本机装 Xvfb", "圖形執行需要本機裝 Xvfb"))',
        1,
    ),
    (
        's := &runSession{ID: id, File: abs, Lang: lang.Name, Mode: mode, Phase: "building", stop: make(chan struct{})}',
        's := &runSession{ID: id, File: abs, Lang: lang.Name, Mode: mode, UI: ui, Phase: "building", stop: make(chan struct{})}',
        1,
    ),
    (
        '\t\t\t\ts.writeOut([]byte(fmt.Sprintf("\\r\\n[运行器异常] %v\\r\\n", r)))',
        '\t\t\t\ts.writeOut([]byte("\\r\\n" + tt(s.UI, "[runner crashed] ", "[运行器异常] ", "[執行器異常] ") + fmt.Sprint(r) + "\\r\\n"))',
        1,
    ),
    ("\t\t\tdisp, xcmd, err := startXvfb(guiW, guiH)",
     "\t\t\tdisp, xcmd, err := startXvfb(guiW, guiH, s.UI)", 1),
    (
        '\t\t\t\t\ts.writeOut([]byte(fmt.Sprintf("\\r\\n[编译失败，退出码 %d]\\r\\n", code)))',
        '\t\t\t\t\ts.writeOut([]byte(fmt.Sprintf("\\r\\n%s%d]\\r\\n", tt(s.UI, "[build failed, exit code ", "[编译失败，退出码 ", "[編譯失敗，退出碼 "), code)))',
        1,
    ),
    (
        '\t\t\ts.writeOut([]byte("[编译通过]\\r\\n"))',
        '\t\t\ts.writeOut([]byte(tt(s.UI, "[build ok]\\r\\n", "[编译通过]\\r\\n", "[編譯通過]\\r\\n")))',
        1,
    ),
    (
        '\t\t\ts.writeOut([]byte("打开伪终端失败：" + err.Error() + "\\r\\n"))',
        '\t\t\ts.writeOut([]byte(tt(s.UI, "Failed to open a pty: ", "打开伪终端失败：", "開啟偽終端失敗：") + err.Error() + "\\r\\n"))',
        1,
    ),
    (
        '\t\t\ts.writeOut([]byte("启动失败：" + err.Error() + "\\r\\n"))',
        '\t\t\ts.writeOut([]byte(tt(s.UI, "Failed to start: ", "启动失败：", "啟動失敗：") + err.Error() + "\\r\\n"))',
        1,
    ),
    (
        '\t\ts.writeOut([]byte(fmt.Sprintf("\\r\\n[进程结束，退出码 %d]\\r\\n", code)))',
        '\t\ts.writeOut([]byte(fmt.Sprintf("\\r\\n%s%d]\\r\\n", tt(s.UI, "[process exited, code ", "[进程结束，退出码 ", "[行程結束，退出碼 "), code)))',
        1,
    ),
    (
        '\t\twriteJSON(w, 404, map[string]any{"ok": false, "message": "未知的接口：" + sub})',
        '\t\twriteJSON(w, 404, map[string]any{"ok": false, "message": rm(r, "Unknown endpoint: ", "未知的接口：", "未知的介面：") + sub})',
        1,
    ),
    (
        '\t\twriteJSON(w, 400, map[string]any{"ok": false, "message": "缺少 name"})',
        '\t\twriteJSON(w, 400, map[string]any{"ok": false, "message": rm(r, "Missing name", "缺少 name", "缺少 name")})',
        1,
    ),
    ("\tabs, err := absUnder(root, dir)", "\tabs, err := absUnder(root, dir, runLangOf(r))", 1),
    ('\tabs, err := absUnder(root, q(r, "file"))',
     '\tabs, err := absUnder(root, q(r, "file"), runLangOf(r))', 2),
    (
        '\t\t\t"message": "认不出这种文件类型：" + filepath.Ext(abs)})',
        '\t\t\t"message": rm(r, "Unknown file type: ", "认不出这种文件类型：", "認不出這種檔案類型：") + filepath.Ext(abs)})',
        1,
    ),
    ('\ts, err := startRun(q(r, "file"), mode)',
     '\ts, err := startRun(q(r, "file"), mode, runLangOf(r))', 1),
    ('"message": "这个运行已经结束了"',
     '"message": rm(r, "This run has ended", "这个运行已经结束了", "這個執行已經結束了")', 5),
    ('"message": "不是图形运行"', '"message": rm(r, "Not a GUI run", "不是图形运行", "不是圖形執行")', 1),
    ('"message": "本机没有 ImageMagick 的 import，抓不了画面"',
     '"message": rm(r, "ImageMagick import is not installed — cannot grab frames", "本机没有 ImageMagick 的 import，抓不了画面", "本機沒有 ImageMagick 的 import，抓不了畫面")', 1),
    ('\t\tmsg = "抓帧失败"', '\t\tmsg = rm(r, "Frame grab failed", "抓帧失败", "抓幀失敗")', 1),
    ('"message": "xdotool 失败：" + err.Error()',
     '"message": rm(r, "xdotool failed: ", "xdotool 失败：", "xdotool 失敗：") + err.Error()', 1),
])

if '"errors"' not in s:
    s = rep_all(s, [('import (\n\t"bytes"', 'import (\n\t"bytes"\n\t"errors"', 1)])

save(p, s)
OK.append(p)

# ==================== 前端：只留图标 + lang 参数 ====================
p = "vscweb/rustcode/rustcode-run.js"
s = load(p)
s = rep_all(s, [
    (
        "\tfunction txt() {",
        '''// 后端提示文案也按界面语言出，所以每个请求都带上 lang
function uiLang() {
	var L = window.RCSLang;
	if (L && L.hant) return 'hant';
	if (L && L.zh) return 'zh';
	return 'en';
}

// 老年程序员模式：默认只显示图标，打开后才显示文字
function isSenior() {
	try { return localStorage.getItem('rcs.senior') === '1'; } catch (e) { return false; }
}

function txt() {''',
        1,
    ),
    (
        "\tfunction api(kind, params) {\n\t\tvar parts = [];",
        "\tfunction api(kind, params) {\n\t\tparams = Object.assign({ lang: uiLang() }, params || {});\n\t\tvar parts = [];",
        1,
    ),
    (
        "\t\tupdateModeUi();\n\t\tlayoutPanel();\n\t\treturn wrap;",
        "\t\twrap.classList.toggle('rcs-senior', isSenior());\n\t\tupdateModeUi();\n\t\tlayoutPanel();\n\t\treturn wrap;",
        1,
    ),
    (
        "\t\t\t'.rcs-run-titletext{font-weight:600;white-space:nowrap}',",
        "\t\t\t'.rcs-run-titletext,.rcs-run-btn-t{display:none}',\n"
        "\t\t\t'#rcs-run.rcs-senior .rcs-run-titletext,#rcs-run.rcs-senior .rcs-run-btn-t{display:inline}',\n"
        "\t\t\t'.rcs-run-titletext{font-weight:600;white-space:nowrap}',",
        1,
    ),
    ("\t\t\t'.rcs-run-btn-t{display:none}',\n", "", 1),
    (
        "\t\twindow.addEventListener('resize', layoutPanel);",
        "\t\twindow.addEventListener('resize', layoutPanel);\n\t\twindow.addEventListener('rcs:senior', function () {\n\t\t\tif (rootEl) rootEl.classList.toggle('rcs-senior', isSenior());\n\t\t});",
        1,
    ),
])
save(p, s)
OK.append(p)

# ==================== 设置页：老年程序员模式开关 ====================
p = "vscweb/rustcode/rustcode-i18n.js"
s = load(p)
s = rep_all(s, [
    (
        "\t\t'.rcs-lang-select:focus{border-color:var(--vscode-focusBorder);}',\n\t].join('\\n');",
        "\t\t'.rcs-lang-select:focus{border-color:var(--vscode-focusBorder);}',\n"
        "\t\t'.rcs-senior-row{display:flex;align-items:center;gap:8px;margin-top:4px;font-size:12px;'\n"
        "\t\t+ 'cursor:pointer;color:var(--vscode-foreground);}',\n"
        "\t].join('\\n');",
        1,
    ),
    (
        "\tfunction injectSettings() {",
        '''function seniorText() {
	if (isZhS) return '老年程序员模式：显示按钮和状态文字，默认只显示图标。';
	if (isZhT) return '高齡程式員模式：顯示按鈕和狀態文字，預設只顯示圖示。';
	return 'Senior Programmer Mode: show button and status text. Off = icons only.';
}

function seniorOn() {
	try { return localStorage.getItem('rcs.senior') === '1'; } catch (e) { return false; }
}

function injectSettings() {''',
        1,
    ),
    (
        '\t\t\t\'  <select class="rcs-lang-select" aria-label="\' + title + \'"></select>\' +\n\t\t\t\'</div>\';',
        '\t\t\t\'  <select class="rcs-lang-select" aria-label="\' + title + \'"></select>\' +\n'
        '\t\t\t\'  <label class="rcs-senior-row"><input type="checkbox" class="rcs-senior-box"\' +\n'
        "\t\t\t(seniorOn() ? ' checked' : '') + '><span>' + seniorText() + '</span></label>' +\n"
        "\t\t\t'</div>';",
        1,
    ),
    (
        "\t\tsel.addEventListener('change', function () {",
        "\t\tbox.querySelector('.rcs-senior-box').addEventListener('change', function (ev) {\n"
        "\t\t\ttry { localStorage.setItem('rcs.senior', ev.target.checked ? '1' : '0'); } catch (e) { /* 隐私模式 */ }\n"
        "\t\t\ttry { window.dispatchEvent(new CustomEvent('rcs:senior')); } catch (e) { /* 旧内核 */ }\n"
        "\t\t});\n"
        "\t\tsel.addEventListener('change', function () {",
        1,
    ),
])
save(p, s)
OK.append(p)

# ==================== release.yml 升到 v0.20 ====================
p = ".github/workflows/release.yml"
s = load(p)
if "v0.20" not in s:
    keep = "          ### v0.19：编辑器里直接运行"
    notes = (
        "          ### v0.20：按钮只留图标，老年程序员模式开字\n\n"
        "          - 运行面板头部默认只显示图标：再跑、停止、图形/终端切换、清空、关闭都只有图标，状态词也收起，界面干干净净。\n"
        "          - 设置页语言开关下面多了「老年程序员模式 / Senior Programmer Mode」：勾上才放出按钮文字和状态词（Run Again / Finished …），不勾一直是图标；手机窄屏同样认这个开关。\n"
        "          - 运行面板的文案跟着界面语言走到底：之前后端给的提示是写死的中文，现在编译结果（`[build ok]` / `[编译通过]`）、退出码（`[process exited, code 0]`）、各类报错（文件不存在、类型认不出、工具缺失、Xvfb 没装、会话已结束……）全按 英 / 简 / 繁 三种语言出。\n"
        "          - 语言列表仍是 185 项、没有日语；老年模式开关的说明也跟着当前语言变。\n\n"
    )
    if s.count(keep) != 1:
        sys.exit("release.yml notes anchor not found")
    s = s.replace(keep, "@@KEEP_V019@@")
    s = s.replace("v0.19", "v0.20")
    s = s.replace("@@KEEP_V019@@", notes + keep)
save(p, s)
OK.append(p)

print("patched:", ", ".join(OK))
