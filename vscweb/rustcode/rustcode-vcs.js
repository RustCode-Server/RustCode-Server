/*
 * RustCode-Server :: rustcode-vcs.js
 * 把「仓库 · 版本」接进 VS Code Web 原生的「源代码管理」视图（左侧活动栏的分支图标），
 * 同时在欢迎页的「Start」列表里加两条克隆入口。
 *
 *   - 顶部：当前仓库（分支 / 提交 / 远端），提交说明框 + 提交按钮，与原版 SCM 视图同一位置；
 *   - 中间：更改列表（git status / svn status 的真实结果）；
 *   - 下面：克隆（git clone / svn checkout）、打标签、推送、初始化；
 *   - 全部命令走页面已有的 /ws/pty，在本机工作目录里真实执行，使用本机 git / svn 的配置。
 *
 * 不启动扩展宿主，也不改后端：只是接管空着的 SCM 视图容器。
 */
(function () {
	"use strict";

	if (window.__rustcodeVcsInstalled) return;
	window.__rustcodeVcsInstalled = true;

	var SO = "\u0001";             // 标记字节，输出里出现它就是我们的界桩
	var PTY_ID = "rustcode-vcs";   // 隐藏会话 id
	var ROOT_ID = "rcs-root";

	var ws = null;
	var ptyReady = null;
	var seq = 0;
	var pend = null;               // 当前等待中的命令
	var chain = Promise.resolve(); // 串行队列
	var cwd = "";                  // 终端起始目录（本机工作目录）
	var repoDir = "";              // 当前操作的仓库目录，默认就是 cwd
	var state = { kind: "none", branch: "", head: "", remote: "", tags: [], changes: [], cands: [] };
	var ansi = /\u001b\[[0-9;?]*[ -\/]*[@-~]|\u001b\][^\u0007]*(\u0007|\u001b\\)|\u001b[()][A-Za-z0-9]|\u001b[@-Z\\-_]/g;

	/* ---------------- 工具 ---------------- */

	function enc(str) {
		var bytes = new TextEncoder().encode(str);
		var bin = "";
		for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
		return btoa(bin);
	}

	function dec(b64) {
		var bin = atob(b64);
		var bytes = new Uint8Array(bin.length);
		for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
		return new TextDecoder("utf-8").decode(bytes);
	}

	function clean(text) {
		return text
			.replace(ansi, "")
			.replace(/\r/g, "")
			.replace(/[^\n]\u0008/g, "")
			.replace(/\u0008/g, "")
			.replace(/\u0001/g, "")
			.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
			.trim();
	}

	// 单引号包裹，内部单引号转义成 '\''，命令里只走这一条路，不做字符串拼接
	function q(value) {
		return "'" + String(value).replace(/'/g, "'\\''") + "'";
	}

	function safe(value) {
		var v = String(value == null ? "" : value);
		if (/[\n\r\u0000]/.test(v)) throw new Error("内容里不能有换行");
		return v.trim();
	}

	function el(tag, cls, text) {
		var node = document.createElement(tag);
		if (cls) node.className = cls;
		if (text != null) node.textContent = text;
		return node;
	}

	/* ---------------- pty 通道 ---------------- */

	function ensure() {
		if (ptyReady) return ptyReady;
		ptyReady = new Promise(function (resolve, reject) {
			var proto = location.protocol === "https:" ? "wss:" : "ws:";
			ws = new WebSocket(proto + "//" + location.host + "/ws/pty");
			var opened = false;

			var timer = setTimeout(function () {
				reject(new Error("连接 /ws/pty 超时"));
			}, 15000);

			ws.onopen = function () {
				opened = true;
			};
			ws.onerror = function () {
				clearTimeout(timer);
				reject(new Error("无法连接 /ws/pty"));
			};
			ws.onclose = function () {
				clearTimeout(timer);
				if (!opened) reject(new Error("pty 通道已关闭"));
			};
			ws.onmessage = function (ev) {
				var msg;
				try {
					msg = JSON.parse(ev.data);
				} catch (e) {
					return;
				}
				if (msg.type === "hello") {
					ws.send(JSON.stringify({ type: "pty.create", id: PTY_ID, cols: 120, rows: 32, term: "dumb" }));
					return;
				}
				if (msg.type === "pty.created" && msg.id === PTY_ID) {
					clearTimeout(timer);
					resolve();
					return;
				}
				if (msg.type === "pty.output" && msg.id === PTY_ID) {
					if (pend) pend.push(dec(msg.data || ""));
					return;
				}
				if (msg.type === "pty.error" && msg.id === PTY_ID) {
					clearTimeout(timer);
					reject(new Error(msg.message || "pty 报错"));
					return;
				}
				if (msg.type === "pty.exit" && msg.id === PTY_ID) {
					ptyReady = null;
					ws = null;
					if (pend) {
						pend.fail(new Error("pty 会话已退出"));
						pend = null;
					}
				}
			};
		});
		return ptyReady;
	}

	function exec(cmd, timeoutMs) {
		var wait = chain.then(function () {
			return ensure();
		});
		var job = wait.then(function () {
			return new Promise(function (resolve, reject) {
				var id = String(++seq);
				var begin = SO + "B" + id + SO;
				var endTag = SO + "E" + id;
				var data = "";
				var finished = false;
				var timer = setTimeout(function () {
					if (finished) return;
					finished = true;
					pend = null;
					reject(new Error("命令超时（" + Math.round((timeoutMs || 180000) / 1000) + " 秒）"));
				}, timeoutMs || 180000);

				function finish(code, out) {
					if (finished) return;
					finished = true;
					clearTimeout(timer);
					pend = null;
					resolve({ code: code, out: out });
				}

				pend = {
					push: function (chunk) {
						data += chunk;
						var b = data.indexOf(begin);
						if (b < 0) return;
						var rest = data.slice(b + begin.length);
						var e = rest.indexOf(endTag);
						if (e < 0) return;
						var tail = rest.slice(e + endTag.length).split(SO)[0];
						finish(parseInt(tail, 10) || 0, clean(rest.slice(0, e)));
					},
					fail: function (err) {
						if (finished) return;
						finished = true;
						clearTimeout(timer);
						reject(err);
					}
				};

				var script =
					'printf "\\001B' + id + '\\001"; ( ' + cmd + ' ) 2>&1; printf "\\001E' + id + '%s\\001" "$?"; echo\n';
				ws.send(JSON.stringify({ type: "pty.input", id: PTY_ID, data: enc(script) }));
			});
		});
		chain = job.then(
			function () {},
			function () {}
		);
		return job;
	}

	/* ---------------- 本机命令 ---------------- */

	// 读当前工作目录与 git 身份（本机配置，没配就留空）
	function probe() {
		return exec("stty -echo 2>/dev/null; PS1=; PS2=; pwd; printf 'user=%s\\n' \"$(git config user.name 2>/dev/null)\"; printf 'mail=%s\\n' \"$(git config user.email 2>/dev/null)\"", 20000).then(
			function (r) {
				var lines = r.out.split("\n").filter(function (l) {
					return l.trim() !== "";
				});
				var dir = "";
				for (var i = 0; i < lines.length; i++) {
					if (lines[i].indexOf("user=") === 0 || lines[i].indexOf("mail=") === 0) continue;
					dir = lines[i].trim();
				}
				if (dir && !cwd) cwd = dir;
				if (!repoDir) repoDir = cwd;
				return repoDir;
			}
		);
	}

	function repoPath() {
		return repoDir || cwd || ".";
	}

	// 一次拿全：种类、分支、提交、远端、标签、更改列表
	function readState() {
		var d = q(repoPath());
		var script = [
			'cd ' + d + ' 2>/dev/null || { echo "@kind=missing"; exit 0; }',
			'if [ -d .git ]; then',
			'  echo "@kind=git"',
			'  echo "@branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null)"',
			'  echo "@head=$(git rev-parse --short HEAD 2>/dev/null)"',
			'  echo "@remote=$(git remote get-url origin 2>/dev/null || git remote 2>/dev/null | head -n 1)"',
			'  echo "@tags=$(git tag --list 2>/dev/null | sort -V | tail -n 12 | tr "\\n" " ")"',
			'  git status --porcelain=v1 -uall 2>/dev/null | sed "s/^/@ch=/";',
			'elif [ -d .svn ]; then',
			'  echo "@kind=svn"',
			'  echo "@branch=$(svn info --show-item relative-url 2>/dev/null | sed "s|^\\^/||")"',
			'  echo "@head=$(svn info --show-item last-changed-revision 2>/dev/null)"',
			'  echo "@remote=$(svn info 2>/dev/null | sed -n \'s/^URL: //p\')"',
			'  svn status 2>/dev/null | sed "s/^/@ch=/";',
			'else echo "@kind=none"; fi',
			'( cd ' + q(cwd || ".") + ' 2>/dev/null && for d in */ ; do',
			'  if [ -d "$d/.git" ] || [ -d "$d/.svn" ]; then echo "@cand=${d%/}"; fi',
			'done ) 2>/dev/null',
		].join("\n");
		return exec(script, 30000).then(parseState);
	}

	function parseState(r) {
		var next = { kind: "none", branch: "", head: "", remote: "", tags: [], changes: [], cands: [] };
		r.out.split("\n").forEach(function (line) {
			if (line.indexOf("@kind=") === 0) next.kind = line.slice(6).trim();
			else if (line.indexOf("@branch=") === 0) next.branch = line.slice(8).trim();
			else if (line.indexOf("@head=") === 0) next.head = line.slice(6).trim();
			else if (line.indexOf("@remote=") === 0) next.remote = line.slice(8).trim();
			else if (line.indexOf("@tags=") === 0) next.tags = line.slice(6).trim().split(/\s+/).filter(Boolean);
			else if (line.indexOf("@cand=") === 0) next.cands.push(line.slice(6).trim());
			else if (line.indexOf("@ch=") === 0) {
				var raw = line.slice(4);
				var code = raw.slice(0, 2);
				var path = raw.slice(2).trim();
				if (path) next.changes.push({ code: code.trim() || "?", path: path, stage: code.charAt(0) !== " " && code.charAt(0) !== "" });
			}
		});
		if (next.kind === "svn") {
			var rel = String(next.branch || "").replace(/^\^\//, "").replace(/\/+$/, "");
			if (!rel) {
				var segs = String(next.remote || "").split("/").filter(Boolean);
				rel = segs.length ? segs[segs.length - 1] : "svn";
			}
			next.branch = rel;
		}
		return next;
	}

	/* ---------------- 原生外观 ---------------- */

	var CSS = [
		"#rcs-root{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;overflow:hidden;",
		"background:var(--vscode-sideBar-background);color:var(--vscode-sideBar-foreground,var(--vscode-foreground));",
		"font-family:var(--vscode-font-family);font-size:var(--vscode-font-size);}",
		"#rcs-root *{box-sizing:border-box;}",
		"#rcs-root .rcs-scroll{flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden;}",
		"#rcs-root .rcs-sec{border-top:1px solid var(--vscode-sideBarSectionHeader-border,transparent);}",

		/* 仓库行：和原版 SCM 视图仓库行同高、同缩进 */
		"#rcs-root .rcs-repo{padding:4px 8px 6px;display:flex;flex-direction:column;gap:2px;}",
		"#rcs-root .rcs-repo-line{display:flex;align-items:center;gap:6px;height:22px;",
		"color:var(--vscode-sideBarSectionHeader-foreground,var(--vscode-foreground));}",
		"#rcs-root .rcs-repo-line .codicon{font-size:14px;flex:none;opacity:.9;}",
		"#rcs-root .rcs-branch{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
		"#rcs-root .rcs-head{font-family:var(--vscode-editor-font-family,monospace);font-size:11px;",
		"color:var(--vscode-descriptionForeground);flex:none;}",
		"#rcs-root .rcs-spacer{flex:1 1 auto;}",
		"#rcs-root .rcs-sub{font-size:11px;color:var(--vscode-descriptionForeground);overflow:hidden;",
		"text-overflow:ellipsis;white-space:nowrap;padding-left:20px;}",

		/* 图标按钮：无边框，hover 才出底色，跟原版标题栏按钮一致 */
		"#rcs-root .rcs-ibtn{flex:none;display:inline-flex;align-items:center;justify-content:center;",
		"width:20px;height:20px;border:0;border-radius:5px;background:transparent;cursor:pointer;padding:0;",
		"color:var(--vscode-icon-foreground,var(--vscode-foreground));font-size:13px;line-height:1;opacity:.85;}",
		"#rcs-root .rcs-ibtn:hover{background:var(--vscode-toolbar-hoverBackground,rgba(128,128,128,.2));opacity:1;}",
		"#rcs-root .rcs-ibtn:disabled{opacity:.35;cursor:default;background:transparent;}",

		/* 提交输入区 */
		"#rcs-root .rcs-compose{padding:2px 8px 8px;display:flex;flex-direction:column;gap:6px;}",
		"#rcs-root textarea.rcs-msg{width:100%;min-height:58px;max-height:120px;resize:vertical;padding:4px 6px;",
		"border:1px solid var(--vscode-input-border,var(--vscode-input-background));border-radius:2px;",
		"background:var(--vscode-input-background);color:var(--vscode-input-foreground);",
		"font-family:var(--vscode-font-family);font-size:var(--vscode-font-size);line-height:1.5;outline:none;}",
		"#rcs-root textarea.rcs-msg::placeholder,input.rcs-input::placeholder{color:var(--vscode-input-placeholderForeground);}",
		"#rcs-root textarea.rcs-msg:focus{border-color:var(--vscode-focusBorder);}",
		"#rcs-root input.rcs-input{width:100%;padding:3px 6px;height:24px;",
		"border:1px solid var(--vscode-input-border,var(--vscode-input-background));border-radius:2px;",
		"background:var(--vscode-input-background);color:var(--vscode-input-foreground);",
		"font-family:var(--vscode-font-family);font-size:var(--vscode-font-size);outline:none;}",
		"#rcs-root input.rcs-input:focus{border-color:var(--vscode-focusBorder);}",
		"#rcs-root .rcs-row{display:flex;align-items:center;gap:6px;}",
		"#rcs-root .rcs-row .rcs-btn{flex:none;}",

		/* 按钮：原版 --vscode-button-* 变量，主按钮为实心 */
		"#rcs-root .rcs-btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;",
		"height:26px;padding:0 10px;border:1px solid transparent;border-radius:2px;cursor:pointer;",
		"font-family:var(--vscode-font-family);font-size:var(--vscode-font-size);",
		"background:var(--vscode-button-secondaryBackground,#3a3d41);",
		"color:var(--vscode-button-secondaryForeground,#ccc);}",
		"#rcs-root .rcs-btn:hover{background:var(--vscode-button-secondaryHoverBackground,#45494e);}",
		"#rcs-root .rcs-btn.primary{background:var(--vscode-button-background);color:var(--vscode-button-foreground);}",
		"#rcs-root .rcs-btn.primary:hover{background:var(--vscode-button-hoverBackground);}",
		"#rcs-root .rcs-btn:disabled{opacity:.5;cursor:default;}",
		"#rcs-root select.rcs-kind{flex:none;width:74px;height:24px;border-radius:2px;padding:0 4px;",
		"border:1px solid var(--vscode-dropdown-border,var(--vscode-dropdown-background));",
		"background:var(--vscode-dropdown-background);color:var(--vscode-dropdown-foreground);",
		"font-family:var(--vscode-font-family);font-size:var(--vscode-font-size);outline:none;}",

		/* 分组标题：照原版 pane-header 的样子 */
		"#rcs-root .rcs-head-row{display:flex;align-items:center;gap:6px;padding:0 8px;height:22px;",
		"color:var(--vscode-sideBarSectionHeader-foreground,var(--vscode-foreground));",
		"background:var(--vscode-sideBarSectionHeader-background,transparent);",
		"border-top:1px solid var(--vscode-sideBarSectionHeader-border,transparent);",
		"text-transform:uppercase;font-size:11px;letter-spacing:.04em;user-select:none;}",
		"#rcs-root .rcs-head-row .rcs-title{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
		"#rcs-root .rcs-count{flex:none;min-width:16px;height:16px;padding:0 5px;border-radius:8px;",
		"background:var(--vscode-badge-background);color:var(--vscode-badge-foreground);",
		"font-size:11px;line-height:16px;text-align:center;text-transform:none;}",
		"#rcs-root .rcs-caret{width:16px;text-align:center;opacity:.7;cursor:pointer;flex:none;font-size:11px;}",

		/* 更改列表 */
		"#rcs-root .rcs-list{padding-bottom:2px;}",
		"#rcs-root .rcs-item{display:flex;align-items:center;gap:6px;height:22px;padding:0 8px 0 22px;",
		"cursor:pointer;color:var(--vscode-foreground);white-space:nowrap;overflow:hidden;}",
		"#rcs-root .rcs-item:hover{background:var(--vscode-list-hoverBackground);}",
		"#rcs-root .rcs-item .rcs-file{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;}",
		"#rcs-root .rcs-item .rcs-dir{color:var(--vscode-descriptionForeground);}",
		"#rcs-root .rcs-item .rcs-code{flex:none;width:14px;text-align:center;font-size:11px;font-weight:600;",
		"font-family:var(--vscode-editor-font-family,monospace);}",
		"#rcs-root .rcs-item .rcs-code.M{color:var(--vscode-gitDecoration-modifiedResourceForeground,#e2c08d);}",
		"#rcs-root .rcs-item .rcs-code.A{color:var(--vscode-gitDecoration-addedResourceForeground,#81b88b);}",
		"#rcs-root .rcs-item .rcs-code.D{color:var(--vscode-gitDecoration-deletedResourceForeground,#c74e39);}",
		"#rcs-root .rcs-item .rcs-code.U,#rcs-root .rcs-item .rcs-code\\?{color:var(--vscode-gitDecoration-untrackedResourceForeground,#73c991);}",
		"#rcs-root .rcs-empty{padding:4px 8px 6px 22px;color:var(--vscode-descriptionForeground);font-size:12px;}",
		"#rcs-root .rcs-actions-line{display:flex;justify-content:flex-end;gap:4px;padding:2px 6px 4px;}",

		/* 底部输出 */
		"#rcs-root pre.rcs-log{margin:0;padding:4px 8px 8px;font-family:var(--vscode-editor-font-family,monospace);",
		"font-size:11px;line-height:1.45;color:var(--vscode-descriptionForeground);white-space:pre-wrap;",
		"word-break:break-word;max-height:120px;overflow:auto;}",
		"#rcs-root pre.rcs-log.bad{color:var(--vscode-errorForeground,#f48771);}",
		"#rcs-root .rcs-hint{font-size:11px;color:var(--vscode-descriptionForeground);padding:0 8px 6px;}",
	].join("");

	/* ---------------- 界面 ---------------- */

	var root = null;
	var busyFlag = false;

	function say(text, bad) {
		if (!root) return;
		var log = root.querySelector(".rcs-log");
		if (!log) return;
		log.textContent = text || "（没有输出）";
		log.className = "rcs-log" + (bad ? " bad" : "");
	}

	function setBusy(on) {
		busyFlag = !!on;
		if (!root) return;
		root.querySelectorAll(".rcs-btn,.rcs-ibtn,.rcs-kind,.rcs-input,.rcs-msg").forEach(function (b) {
			if (on) {
				b.setAttribute("data-was", b.disabled ? "1" : "0");
				b.disabled = true;
			} else {
				b.disabled = b.getAttribute("data-was") === "1";
			}
		});
	}

	function shortPath(p) {
		var i = p.lastIndexOf("/");
		return i < 0 ? { dir: "", name: p } : { dir: p.slice(0, i + 1), name: p.slice(i + 1) };
	}

	function render() {
		if (!root) return;
		var branch = root.querySelector(".rcs-branch");
		var head = root.querySelector(".rcs-head");
		var sub = root.querySelector(".rcs-sub");
		var list = root.querySelector(".rcs-list");
		var count = root.querySelector(".rcs-count");
		var tagsEl = root.querySelector(".rcs-tags");

		if (state.kind === "missing") {
			branch.textContent = "工作目录不存在";
			head.textContent = "";
			sub.textContent = repoPath();
			list.innerHTML = "";
			count.textContent = "0";
			return;
		}
		if (state.kind === "none") {
			branch.textContent = "没有版本库";
			head.textContent = "";
			sub.textContent = repoPath() + " · 可初始化或克隆";
			count.textContent = "0";
			tagsEl.textContent = "—";
			list.innerHTML = "";
			var cands = state.cands || [];
			if (cands.length) {
				list.appendChild(el("div", "rcs-empty", "这个目录下有 " + cands.length + " 个仓库，点一个切过去："));
				cands.forEach(function (name) {
					var row = el("div", "rcs-item");
					row.style.paddingLeft = "8px";
					row.appendChild(el("span", "rcs-file", name));
					row.addEventListener("click", function () {
						repoDir = (cwd || ".").replace(/\/+$/, "") + "/" + name;
						refresh().then(function () {
							say("已切到 " + repoDir);
						});
					});
					list.appendChild(row);
				});
			} else {
				list.appendChild(el("div", "rcs-empty", "这个目录还不是版本库。点「初始化」，或从下面克隆一个。"));
			}
			var pb = root.querySelector('[data-act="push"]');
			if (pb) pb.textContent = "推送";
			return;
		}

		branch.textContent = state.branch || "HEAD";
		head.textContent = state.kind === "svn" && state.head ? "r" + state.head : state.head || "";
		sub.textContent = repoPath() + (state.remote ? " · " + state.remote : " · 未配置远端");

		count.textContent = String(state.changes.length);
		list.innerHTML = "";
		if (!state.changes.length) {
			list.appendChild(el("div", "rcs-empty", "没有未提交的改动。"));
		} else {
			state.changes.slice(0, 400).forEach(function (c) {
				var row = el("div", "rcs-item");
				row.title = c.code + "  " + c.path;
				var name = shortPath(c.path);
				var file = el("span", "rcs-file");
				if (name.dir) file.appendChild(el("span", "rcs-dir", name.dir));
				file.appendChild(el("span", null, name.name));
				row.appendChild(file);
				row.appendChild(el("span", "rcs-code " + c.code.charAt(0), c.code.charAt(0) === "?" ? "U" : c.code.charAt(0)));
				// 点一下把路径放进口袋：写进提交说明框上方不可行，这里就复制到剪贴板，跟原版点文件名给路径一致
				row.addEventListener("click", function () {
					try {
						navigator.clipboard.writeText(c.path);
						say("已复制路径：" + c.path);
					} catch (e) {
						say(c.path);
					}
				});
				list.appendChild(row);
			});
		}

		tagsEl.textContent = state.tags.length ? "最近的版本：" + state.tags.join("  ") : "还没有版本标签";

		var pushBtn = root.querySelector('[data-act="push"]');
		if (pushBtn) pushBtn.textContent = state.kind === "svn" ? "更新" : "推送";
		var commitBtn = root.querySelector('[data-act="commit"]');
		if (commitBtn) commitBtn.disabled = state.kind !== "git" && state.kind !== "svn";
	}

	function refresh() {
		return probe()
			.then(readState)
			.then(function (next) {
				state = next;
				render();
				updateBadge();
			});
	}

	// 活动栏分支图标上的角标：有改动就显示数字，跟原版一样
	function updateBadge() {
		try {
			var ab = document.getElementById("workbench.parts.activitybar");
			if (!ab) return;
			var items = ab.querySelectorAll("li.action-item");
			for (var i = 0; i < items.length; i++) {
				var a = items[i].querySelector("a.action-label");
				if (!a) continue;
				var label = a.getAttribute("aria-label") || "";
				if (label.indexOf("Source Control") < 0) continue;
				var badge = items[i].querySelector(".badge");
				var content = items[i].querySelector(".badge-content");
				if (!badge || !content) return;
				var n = state.kind === "git" || state.kind === "svn" ? state.changes.length : 0;
				if (n > 0) {
					content.textContent = String(n);
					badge.style.display = "";
				} else {
					badge.style.display = "none";
				}
				return;
			}
		} catch (e) {
			/* 角标只是锦上添花，出错不影响主流程 */
		}
	}

	function build() {
		root = el("div", null);
		root.id = ROOT_ID;
		root.innerHTML =
			'<div class="rcs-repo">' +
			'  <div class="rcs-repo-line">' +
			'    <span class="codicon codicon-source-control"></span>' +
			'    <span class="rcs-branch">连接中…</span>' +
			'    <span class="rcs-head"></span>' +
			'    <span class="rcs-spacer"></span>' +
			'    <button class="rcs-ibtn" data-act="switch" title="切换工作目录下的其他仓库">' +
			'      <span class="codicon codicon-repo"></span></button>' +
			'    <button class="rcs-ibtn" data-act="refresh" title="刷新仓库状态">' +
			'      <span class="codicon codicon-sync"></span></button>' +
			'  </div>' +
			'  <div class="rcs-sub">读取本机工作目录…</div>' +
			'</div>' +
			'<div class="rcs-compose">' +
			'  <textarea class="rcs-msg" placeholder="提交说明（Ctrl+Enter 提交）" spellcheck="false"></textarea>' +
			'  <div class="rcs-row">' +
			'    <button class="rcs-btn primary" data-act="commit">提交</button>' +
			'    <button class="rcs-btn" data-act="toggle-clone">克隆仓库</button>' +
			'  </div>' +
			'</div>' +
			'<div class="rcs-scroll">' +
			'  <div class="rcs-sec" data-box="clone" hidden>' +
			'    <div class="rcs-head-row"><span class="rcs-title">克隆到工作目录</span></div>' +
			'    <div style="padding:6px 8px;display:flex;flex-direction:column;gap:6px;">' +
			'      <div class="rcs-row">' +
			'        <select class="rcs-kind"><option value="git">Git</option><option value="svn">SVN</option></select>' +
			'        <input class="rcs-input" data-field="url" placeholder="https://github.com/user/repo.git" spellcheck="false">' +
			'      </div>' +
			'      <div class="rcs-row">' +
			'        <input class="rcs-input" data-field="dir" placeholder="目标目录（留空取仓库名）" spellcheck="false">' +
			'        <button class="rcs-btn primary" data-act="clone">克隆</button>' +
			'      </div>' +
			'      <div class="rcs-hint">在本机执行 git clone / svn checkout，落到上面的工作目录。</div>' +
			'    </div>' +
			'  </div>' +
			'  <div class="rcs-sec">' +
			'    <div class="rcs-head-row">' +
			'      <span class="rcs-caret codicon codicon-chevron-down" data-act="fold" data-target="list"></span>' +
			'      <span class="rcs-title">更改</span>' +
			'      <span class="rcs-count">0</span>' +
			'      <button class="rcs-ibtn" data-act="stageall" title="全部暂存">' +
			'        <span class="codicon codicon-check-all"></span></button>' +
			'    </div>' +
			'    <div class="rcs-list"></div>' +
			'  </div>' +
			'  <div class="rcs-sec">' +
			'    <div class="rcs-head-row">' +
			'      <span class="rcs-caret codicon codicon-chevron-down" data-act="fold" data-target="tags"></span>' +
			'      <span class="rcs-title">版本</span>' +
			'    </div>' +
			'    <div style="padding:6px 8px;display:flex;flex-direction:column;gap:6px;">' +
			'      <div class="rcs-row">' +
			'        <input class="rcs-input" data-field="tag" placeholder="标签名，例如 v0.11" spellcheck="false">' +
			'        <button class="rcs-btn" data-act="tag">打标签</button>' +
			'      </div>' +
			'      <div class="rcs-row">' +
			'        <button class="rcs-btn" data-act="push">推送</button>' +
			'        <button class="rcs-btn" data-act="init">初始化</button>' +
			'        <button class="rcs-btn" data-act="reload">重载页面</button>' +
			'      </div>' +
			'      <div class="rcs-hint rcs-tags">—</div>' +
			'    </div>' +
			'  </div>' +
			'  <div class="rcs-sec">' +
			'    <div class="rcs-head-row"><span class="rcs-caret codicon codicon-chevron-down" data-act="fold" data-target="log"></span>' +
			'    <span class="rcs-title">输出</span></div>' +
			'    <pre class="rcs-log">就绪。这里的命令都在本机工作目录里真实执行，终端里可以直接 cd 进去。</pre>' +
			'  </div>' +
			'</div>';

		root.addEventListener("click", onClick);
		var msg = root.querySelector(".rcs-msg");
		msg.addEventListener("keydown", function (e) {
			if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
				e.preventDefault();
				doCommit();
			}
		});
		return root;
	}

	function onClick(e) {
		var target = e.target.closest("[data-act]");
		if (!target || busyFlag) return;
		var act = target.getAttribute("data-act");
		if (act === "fold") {
			var box = target.closest(".rcs-sec").querySelector(".rcs-list,.rcs-hint.rcs-tags,.rcs-log");
			if (!box) return;
			var open = box.style.display !== "none";
			box.style.display = open ? "none" : "";
			target.className = "rcs-caret codicon " + (open ? "codicon-chevron-right" : "codicon-chevron-down");
			return;
		}
		if (act !== "reload" && act !== "toggle-clone") setBusy(true);
		var p;
		switch (act) {
			case "refresh":
				p = refresh().then(function () {
					say("状态已更新。");
				});
				break;
			case "toggle-clone":
				var boxEl = root.querySelector('[data-box="clone"]');
				boxEl.hidden = !boxEl.hidden;
				if (!boxEl.hidden) {
					var u = root.querySelector('[data-field="url"]');
					if (u) setTimeout(function () {
						u.focus();
					}, 0);
					revealScm();
				}
				return;
			case "commit":
				p = doCommit();
				break;
			case "clone":
				p = doClone();
				break;
			case "tag":
				p = doTag();
				break;
			case "push":
				p = doPush();
				break;
			case "init":
				p = doInit();
				break;
			case "stageall":
				p = exec("cd " + q(repoPath()) + " && git add -A && git status --porcelain | wc -l", 60000).then(function (r) {
					if (r.code !== 0) {
						say("暂存失败：\n" + r.out, true);
						return;
					}
					say("已暂存全部改动，共 " + r.out.trim() + " 处待提交。");
					return refresh();
				});
				break;
			case "switch":
				repoDir = cwd || ".";
				p = refresh().then(function () {
					say("已回到工作目录 " + repoDir);
				});
				break;
			case "reload":
				location.reload();
				return;
			default:
				p = Promise.resolve();
		}
		if (p && p.then) p.then(function () { setBusy(false); }, function () { setBusy(false); });
	}

	/* ---------------- 动作 ---------------- */

	function doCommit() {
		var box = root.querySelector(".rcs-msg");
		var msg;
		try {
			msg = safe(box.value);
		} catch (err) {
			say(err.message, true);
			setBusy(false);
			return Promise.resolve();
		}
		if (!msg) {
			say("先写一句提交说明。", true);
			setBusy(false);
			box.focus();
			return Promise.resolve();
		}
		var who =
			'git -c user.name="$(git config user.name || echo RustCode)" ' +
			'-c user.email="$(git config user.email || echo rustcode@localhost)" ';
		var cmd =
			state.kind === "svn"
				? "cd " + q(repoPath()) + " && svn add --force . >/dev/null 2>&1; svn commit -m " + q(msg) + " && svn info --show-item last-changed-revision"
				: "cd " + q(repoPath()) + " && git add -A && " + who + "commit -m " + q(msg) + " && git log --oneline -1";
		return exec(cmd, 60000).then(function (r) {
			if (r.code !== 0) {
				if (/nothing to commit|nothing added|no changes added/i.test(r.out)) {
					say("没有需要提交的改动。");
				} else {
					say("提交失败：\n" + r.out, true);
				}
				return;
			}
			box.value = "";
			say("已提交：\n" + r.out);
			return refresh();
		});
	}

	function doTag() {
		var input = root.querySelector('[data-field="tag"]');
		var name;
		try {
			name = safe(input.value);
		} catch (err) {
			say(err.message, true);
			setBusy(false);
			return Promise.resolve();
		}
		if (!name) {
			say("先填标签名，例如 v0.11。", true);
			setBusy(false);
			return Promise.resolve();
		}
		if (/\s/.test(name)) {
			say("标签名里不能有空格。", true);
			setBusy(false);
			return Promise.resolve();
		}
		var who =
			'git -c user.name="$(git config user.name || echo RustCode)" ' +
			'-c user.email="$(git config user.email || echo rustcode@localhost)" ';
		var cmd;
		if (state.kind === "svn") {
			var base = (state.remote || "").replace(/\/+$/, "");
			if (!base) {
				say("SVN 没有本地标签，需要一个远端地址才能建 tags 目录。", true);
				setBusy(false);
				return Promise.resolve();
			}
			cmd = "svn copy -m " + q("tag " + name) + " " + q(base) + " " + q(base + "/tags/" + name);
		} else {
			cmd = "cd " + q(repoPath()) + " && " + who + "tag -a " + q(name) + " -m " + q(name) + " && git tag --list | sort -V | tail -n 5";
		}
		return exec(cmd, 30000).then(function (r) {
			if (r.code !== 0) {
				say("打标签失败：\n" + r.out, true);
				return;
			}
			input.value = "";
			say("版本已创建：\n" + r.out);
			return refresh();
		});
	}

	function doInit() {
		var cmd =
			"mkdir -p " + q(repoPath()) + " && cd " + q(repoPath()) + " && git init -q && git rev-parse --is-inside-work-tree && git branch --show-current";
		return exec(cmd, 30000).then(function (r) {
			if (r.code !== 0) {
				say("初始化失败：\n" + r.out, true);
				return;
			}
			say("仓库已初始化：\n" + r.out);
			return refresh();
		});
	}

	function doPush() {
		if (state.kind === "svn") {
			say("正在从远端更新…");
			return exec("cd " + q(repoPath()) + " && svn update 2>&1 | tail -n 20", 120000).then(function (r) {
				say(r.code === 0 ? "已更新：\n" + r.out : "更新失败：\n" + r.out, r.code !== 0);
				return refresh();
			});
		}
		say("正在推送…远端要凭据时会停在这里，直到超时。");
		var cmd = "cd " + q(repoPath()) + " && git push --tags 2>&1 | tail -n 20";
		return exec(cmd, 120000).then(function (r) {
			say(r.code === 0 ? "推送完成：\n" + r.out : "推送失败：\n" + r.out, r.code !== 0);
			return refresh();
		});
	}

	function doClone() {
		var kind = root.querySelector(".rcs-kind").value;
		var url, dir;
		try {
			url = safe(root.querySelector('[data-field="url"]').value);
			dir = safe(root.querySelector('[data-field="dir"]').value);
		} catch (err) {
			say(err.message, true);
			setBusy(false);
			return Promise.resolve();
		}
		if (!url) {
			say("先填仓库地址。", true);
			setBusy(false);
			return Promise.resolve();
		}
		if (/\s|[;|&$`]/.test(url)) {
			say("地址里不要带空格或 shell 符号。", true);
			setBusy(false);
			return Promise.resolve();
		}
		if (!dir) dir = url.replace(/\/+$/, "").split("/").pop().replace(/\.git$/, "") || "repo";

		var client = kind === "svn" ? "svn" : "git";
		say("正在" + (kind === "svn" ? "检出" : "克隆") + "：" + url + " → " + dir);

		return exec("command -v " + client + " >/dev/null 2>&1 && echo OK || echo MISSING", 15000).then(function (probe) {
			if (probe.out.indexOf("OK") < 0) {
				say(
					client === "svn"
						? "本机没有 svn 客户端。Termux：~/pkg-fix inst svn；Debian/Ubuntu：apt install subversion。装完再点一次。"
						: "本机没有 git 客户端，先装 git。",
					true
				);
				return;
			}
			var cmd =
				kind === "svn"
					? "cd " + q(cwd || ".") + " && svn checkout " + q(url) + " " + q(dir) + " && cd " + q(dir) + " && svn info --show-item last-changed-revision"
					: "cd " + q(cwd || ".") + " && git clone --progress " + q(url) + " " + q(dir) + " && cd " + q(dir) + " && git log --oneline -1";
			return exec(cmd, 600000).then(function (r) {
				if (r.code !== 0) {
					say("失败：\n" + r.out, true);
					return;
				}
				root.querySelector('[data-field="dir"]').value = "";
				root.querySelector('[data-field="url"]').value = "";
				root.querySelector('[data-box="clone"]').hidden = true;
				// 克隆完把工作目录切到新仓库，之后的提交/打标签都作用在它身上
				repoDir = (cwd || ".").replace(/\/+$/, "") + "/" + dir;
				say("完成：\n" + r.out + "\n\n已切到 " + repoDir);
				return refresh();
			});
		});
	}

	/* ---------------- 挂载 ---------------- */

	// 点活动栏的分支图标：把侧栏切到 SCM 视图
	function revealScm() {
		try {
			var ab = document.getElementById("workbench.parts.activitybar");
			if (!ab) return;
			var items = ab.querySelectorAll("li.action-item");
			for (var i = 0; i < items.length; i++) {
				var a = items[i].querySelector("a.action-label");
				if (a && (a.getAttribute("aria-label") || "").indexOf("Source Control") >= 0) {
					if (items[i].getAttribute("aria-selected") !== "true") items[i].click();
					return;
				}
			}
		} catch (e) {
			/* 点不到就算了，视图本身还在 */
		}
	}

	function mount() {
		var viewlet = document.getElementById("workbench.view.scm");
		if (!viewlet) return false;
		if (viewlet.querySelector("#" + ROOT_ID)) return true;

		if (!root) {
			var style = document.createElement("style");
			style.textContent = CSS;
			document.head.appendChild(style);
			build();
		}

		// 原生 pane（无 provider 时的空 Changes）先藏起来，整个视图交给我们的内容，
		// 这样不会出现「Drag a view here」之类的空提示
		var paneView = viewlet.querySelector(".monaco-pane-view");
		if (paneView) paneView.style.display = "none";
		var empty = viewlet.querySelector(".empty-pane-message-area");
		if (empty) empty.style.display = "none";

		viewlet.appendChild(root);
		refresh().catch(function (e) {
			say("pty 通道不可用：" + e.message, true);
		});
		return true;
	}

	/* ---------------- 欢迎页入口 ---------------- */

	function welcome() {
		var containers = document.querySelectorAll(".gettingStartedContainer .start-container ul");
		if (!containers.length) return;
		for (var i = 0; i < containers.length; i++) {
			var ul = containers[i];
			if (ul.querySelector(".rcs-welcome-clone")) continue;
			ul.appendChild(welcomeRow("git", "Clone Git Repository...", "把 Git 仓库克隆到本机工作目录"));
			ul.appendChild(welcomeRow("svn", "Clone SVN Repository...", "把 SVN 仓库检出到本机工作目录"));
		}
	}

	function welcomeRow(kind, label, title) {
		var li = document.createElement("li");
		var btn = document.createElement("button");
		btn.className = "button-link rcs-welcome-clone";
		btn.title = title;
		btn.setAttribute("data-kind", kind);
		var icon = document.createElement("div");
		icon.className = "codicon " + (kind === "svn" ? "codicon-server" : "codicon-cloud-download") + " icon-widget";
		var span = document.createElement("span");
		span.textContent = label;
		btn.appendChild(icon);
		btn.appendChild(span);
		btn.addEventListener("click", function () {
			revealScm();
			var tries = 0;
			var timer = setInterval(function () {
				if (!root) mount();
				if (root) {
					var box = root.querySelector('[data-box="clone"]');
					box.hidden = false;
					root.querySelector(".rcs-kind").value = kind;
					var u = root.querySelector('[data-field="url"]');
					if (u) u.focus();
					clearInterval(timer);
				} else if (++tries > 40) {
					clearInterval(timer);
				}
			}, 150);
		});
		li.appendChild(btn);
		return li;
	}

	/* ---------------- 启动 ---------------- */

	function boot() {
		// 视图和欢迎页都是 VS Code 自己渲染的，切换/重绘时会把我们的节点带走，所以守着重新挂
		var obs = new MutationObserver(function () {
			mount();
			welcome();
		});
		obs.observe(document.body, { childList: true, subtree: true });

		var tries = 0;
		var timer = setInterval(function () {
			var done = mount();
			welcome();
			if (done && document.querySelector(".rcs-welcome-clone")) clearInterval(timer);
			else if (++tries > 120) clearInterval(timer);
		}, 400);
	}

	if (document.readyState === "loading") {
		document.addEventListener("DOMContentLoaded", boot);
	} else {
		boot();
	}
})();
