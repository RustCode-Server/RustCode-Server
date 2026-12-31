/*
 * RustCode-Server :: rustcode-vcs.js
 * 在 IDE 页面里挂一个「仓库与版本」面板：
 *   1) 克隆：git clone / svn checkout，直接落到工作目录；
 *   2) 当仓库用：读状态、提交生成 commit、打 tag 生成版本、推送远端、初始化仓库。
 *
 * 实现方式：复用页面已有的 /ws/pty（与终端同一条链路），开一个隐藏 shell 会话执行命令，
 * 因此后端不需要任何新接口，命令是真实执行的，不是模拟。
 */
(function () {
	"use strict";

	if (window.__rustcodeVcsInstalled) return;
	window.__rustcodeVcsInstalled = true;

	var SO = "\u0001";             // 标记字节，输出里出现它就是我们的界桩
	var PTY_ID = "rustcode-vcs";   // 隐藏会话 id
	var NS = "rcsvcs";

	var ws = null;
	var ptyReady = null;
	var seq = 0;
	var pend = null;               // 当前等待中的命令
	var chain = Promise.resolve(); // 串行队列
	var pwd = "";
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

	/* ---------------- 命令封装 ---------------- */

	function gitStatus(dir) {
		var d = q(dir);
		var script = [
			'cd ' + d + ' 2>/dev/null || { echo "kind=missing"; exit 0; }',
			'if [ -d .git ]; then',
			'  echo "kind=git"',
			'  echo "branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null)"',
			'  echo "head=$(git rev-parse --short HEAD 2>/dev/null)"',
			'  echo "dirty=$(git status --porcelain 2>/dev/null | wc -l | tr -d \' \')"',
			'  echo "tags=$(git tag 2>/dev/null | wc -l | tr -d \' \')"',
			'  echo "remote=$(git remote 2>/dev/null | head -n 1)"',
			'elif [ -d .svn ]; then',
			'  echo "kind=svn"',
			'  echo "head=$(svn info 2>/dev/null | sed -n \'s/^Revision: //p\')"',
			'  echo "remote=$(svn info 2>/dev/null | sed -n \'s/^URL: //p\')"',
			'else echo "kind=none"; fi',
		].join("\n");
		return exec(script, 30000);
	}

	function parseKV(out) {
		var map = {};
		out.split("\n").forEach(function (line) {
			var i = line.indexOf("=");
			if (i > 0) map[line.slice(0, i).trim()] = line.slice(i + 1).trim();
		});
		return map;
	}

	/* ---------------- 界面 ---------------- */

	var CSS = [
		"#rcsvcs-launch{position:fixed;right:16px;bottom:36px;z-index:99999;display:flex;align-items:center;gap:7px;",
		"padding:8px 13px;border-radius:999px;background:#252526;border:1px solid #3a3a3a;color:#d4d4d4;",
		"font:12.5px/1 ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif;letter-spacing:.02em;",
		"box-shadow:0 6px 22px rgba(0,0,0,.45);cursor:pointer;user-select:none;transition:border-color .18s,color .18s,transform .18s}",
		"#rcsvcs-launch:hover{border-color:#ff8d55;color:#fff;transform:translateY(-1px)}",
		"#rcsvcs-launch svg{width:13px;height:13px;stroke:#ff8d55;fill:none;stroke-width:2}",
		"#rcsvcs-panel{position:fixed;right:16px;bottom:80px;z-index:100000;width:340px;max-width:calc(100vw - 32px);max-height:min(72vh,640px);display:none;",
		"flex-direction:column;background:#1f1f1f;border:1px solid #37373a;border-radius:12px;color:#cccccc;",
		"box-shadow:0 22px 60px rgba(0,0,0,.6);font:12px/1.5 ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif;overflow:hidden}",
		"#rcsvcs-panel.open{display:flex}",
		"#rcsvcs-panel header{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid #2e2e30;background:#252526}",
		"#rcsvcs-panel header b{font-size:12.5px;font-weight:600;letter-spacing:.02em;color:#e6e6e6}",
		"#rcsvcs-panel header .path{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;",
		"font-family:ui-monospace,Menlo,monospace;font-size:11px;color:#7d7d7d}",
		"#rcsvcs-panel header button{background:none;border:0;color:#8a8a8a;font-size:15px;line-height:1;cursor:pointer;padding:2px 4px}",
		"#rcsvcs-panel header button:hover{color:#fff}",
		"#rcsvcs-body{padding:12px;overflow:auto;display:flex;flex-direction:column;gap:9px}",
		"#rcsvcs-body .sec{font-size:10.5px;letter-spacing:.14em;color:#757575;margin-top:5px;text-transform:uppercase}",
		"#rcsvcs-body .row{display:flex;gap:6px;align-items:center}",
		"#rcsvcs-body input,#rcsvcs-body select{flex:1;min-width:0;background:#141414;border:1px solid #3a3a3c;border-radius:6px;",
		"color:#dcdcdc;font:12px ui-sans-serif,system-ui,sans-serif;padding:6px 8px;outline:none}",
		"#rcsvcs-body input:focus,#rcsvcs-body select:focus{border-color:#ff8d55}",
		"#rcsvcs-body select{flex:0 0 74px}",
		"#rcsvcs-body button{flex:none;background:#2d2d30;border:1px solid #414144;border-radius:6px;color:#d8d8d8;",
		"font:12px ui-sans-serif,system-ui,sans-serif;padding:6px 11px;cursor:pointer;transition:.16s}",
		"#rcsvcs-body button:hover:not(:disabled){border-color:#ff8d55;color:#fff;background:#333}",
		"#rcsvcs-body button.primary{background:#ff8d55;border-color:#ff8d55;color:#1a1005;font-weight:600}",
		"#rcsvcs-body button.primary:hover:not(:disabled){background:#ffa06e;border-color:#ffa06e;color:#1a1005}",
		"#rcsvcs-body button:disabled{opacity:.45;cursor:default}",
		"#rcsvcs-stat{font-family:ui-monospace,Menlo,monospace;font-size:11.5px;color:#9cdcfe;",
		"background:#161616;border:1px solid #2c2c2e;border-radius:6px;padding:6px 8px;white-space:pre-wrap;word-break:break-all}",
		"#rcsvcs-out{margin:0;max-height:132px;overflow:auto;background:#141414;border:1px solid #2c2c2e;border-radius:6px;",
		"padding:7px 8px;font-family:ui-monospace,Menlo,monospace;font-size:11px;color:#b9b9b9;white-space:pre-wrap;word-break:break-word}",
		"#rcsvcs-out.bad{color:#f48771}",
		"#rcsvcs-body .tip{font-size:11px;color:#8a8a8a;margin-top:-3px}",
	].join("");

	function install() {
		var style = document.createElement("style");
		style.textContent = CSS;
		document.head.appendChild(style);

		var launch = document.createElement("div");
		launch.id = "rcsvcs-launch";
		launch.innerHTML =
			'<svg viewBox="0 0 24 24" stroke-linecap="round" stroke-linejoin="round">' +
			'<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="8" r="2.5"/>' +
			'<path d="M6 8.5v7M18 10.5c0 4-3 4-6 5"/></svg><span>仓库 · 版本</span>';
		document.body.appendChild(launch);

		var panel = document.createElement("div");
		panel.id = "rcsvcs-panel";
		panel.innerHTML =
			'<header><b>仓库与版本</b><span class="path" id="rcsvcs-pwd">连接中…</span>' +
			'<button id="rcsvcs-close" title="关闭">×</button></header>' +
			'<div id="rcsvcs-body">' +
			'<div class="sec">克隆到工作目录</div>' +
			'<div class="row"><select id="rcsvcs-kind"><option value="git">Git</option><option value="svn">SVN</option></select>' +
			'<input id="rcsvcs-url" placeholder="https://github.com/user/repo.git" spellcheck="false"></div>' +
			'<div class="row"><input id="rcsvcs-dir" placeholder="目标目录（留空取仓库名）" spellcheck="false">' +
			'<button id="rcsvcs-clone" class="primary">克隆</button></div>' +
			'<div class="sec">当前仓库</div>' +
			'<div class="row"><input id="rcsvcs-repo" value="." spellcheck="false">' +
			'<button id="rcsvcs-status">读取状态</button></div>' +
			'<div id="rcsvcs-stat">—</div>' +
			'<div class="sec">生成版本</div>' +
			'<div class="row"><input id="rcsvcs-msg" placeholder="提交说明，例如：整理 v0.11 结构">' +
			'<button id="rcsvcs-commit">提交</button></div>' +
			'<div class="row"><input id="rcsvcs-tag" placeholder="标签名，例如 v0.11">' +
			'<button id="rcsvcs-tagbtn">打标签</button></div>' +
			'<div class="row"><button id="rcsvcs-init">初始化仓库</button><button id="rcsvcs-push">推送远端</button>' +
			'<button id="rcsvcs-reload">刷新页面</button></div>' +
			'<pre id="rcsvcs-out">就绪。克隆、提交、打标签都在工作目录里真实执行，终端里可直接 cd 进去。</pre>' +
			'</div>';
		document.body.appendChild(panel);

		var $ = function (id) {
			return document.getElementById(id);
		};
		var out = $("rcsvcs-out");
		var stat = $("rcsvcs-stat");
		var repoInput = $("rcsvcs-repo");

		function say(text, bad) {
			out.textContent = text || "（没有输出）";
			out.className = bad ? "bad" : "";
		}

		function busy(on) {
			["rcsvcs-clone", "rcsvcs-status", "rcsvcs-commit", "rcsvcs-tagbtn", "rcsvcs-init", "rcsvcs-push"].forEach(function (id) {
				var el = $(id);
				if (el) el.disabled = !!on;
			});
		}

		function repoPath() {
			var rel = safe(repoInput.value) || ".";
			if (pwd && rel !== "." && rel.charAt(0) !== "/") return pwd + "/" + rel.replace(/^\.\//, "");
			if (rel.charAt(0) === "/") return rel;
			return pwd || ".";
		}

		function renderStat(map) {
			var kind = map.kind || "none";
			if (kind === "missing") {
				stat.textContent = "目录不存在：" + repoPath();
				return;
			}
			if (kind === "none") {
				stat.textContent = "这里还不是版本库。可以点「初始化仓库」，或先克隆一个。";
				return;
			}
			if (kind === "svn") {
				stat.textContent = "SVN · r" + (map.head || "?") + "\n" + (map.remote || "");
				return;
			}
			var bits = [];
			bits.push("Git · " + (map.branch || "HEAD"));
			bits.push(map.head || "无提交");
			bits.push((map.dirty || "0") + " 处改动");
			bits.push((map.tags || "0") + " 个版本");
			stat.textContent = bits.join(" · ") + (map.remote ? "\n远端 " + map.remote : "\n未配置远端");
		}

		function refresh() {
			return gitStatus(repoPath()).then(function (r) {
				renderStat(parseKV(r.out));
			});
		}

		function done(msg, bad) {
			busy(false);
			say(msg, bad);
		}

		launch.addEventListener("click", function () {
			panel.classList.toggle("open");
			if (!panel.classList.contains("open")) return;
			exec("stty -echo 2>/dev/null; PS1=; PS2=; pwd", 20000)
				.then(function (r) {
					var lines = clean(r.out)
						.split("\n")
						.filter(function (l) {
							return l.trim() !== "";
						});
					pwd = (lines.length ? lines[lines.length - 1] : "").trim();
					$("rcsvcs-pwd").textContent = pwd || "未知";
					$("rcsvcs-pwd").title = pwd || "";
					return refresh();
				})
				.catch(function (e) {
					say("pty 通道不可用：" + e.message, true);
				});
		});

		$("rcsvcs-close").addEventListener("click", function () {
			panel.classList.remove("open");
		});

		document.addEventListener("keydown", function (e) {
			if (e.key === "Escape") panel.classList.remove("open");
		});

		$("rcsvcs-clone").addEventListener("click", function () {
			var kind = $("rcsvcs-kind").value;
			var url, dir;
			try {
				url = safe($("rcsvcs-url").value);
				dir = safe($("rcsvcs-dir").value);
			} catch (e) {
				return say(e.message, true);
			}
			if (!url) return say("先填仓库地址", true);
			if (!dir) {
				dir = url.replace(/\/+$/, "").split("/").pop().replace(/\.git$/, "") || "repo";
			}
			if (/[\s;|&$`]/.test(url)) return say("地址里不要带空格或 shell 符号", true);

			busy(true);
			say("正在" + (kind === "svn" ? "检出" : "克隆") + "：" + url + " → " + dir);

			// 先确认本机有这个客户端，缺了就直说该装什么，不要让它跑到一半才报 command not found
			var client = kind === "svn" ? "svn" : "git";
			exec("command -v " + client + " || echo MISSING", 15000).then(function (probe) {
				if (!probe.out || probe.out.indexOf("MISSING") >= 0) {
					busy(false);
					var hint =
						client === "svn"
							? "本机没有 svn 客户端。Termux 上装：~/pkg-fix inst svn；Debian/Ubuntu：apt install subversion。装完再点克隆。"
							: "本机没有 git 客户端，先装 git 再克隆。";
					return say(hint, true);
				}
				startClone(client);
			});

			var cmd =
				kind === "svn"
					? "cd " + q(pwd) + " && svn checkout " + q(url) + " " + q(dir) + " && svn info " + q(dir)
					: "cd " + q(pwd) + " && git clone -- " + q(url) + " " + q(dir) + " && cd " + q(dir) + " && git log --oneline -1";
			function startClone(clientName) {
				exec(cmd, 600000)
					.then(function (r) {
						if (r.code !== 0) return done("失败：\n" + r.out, true);
						repoInput.value = dir;
						$("rcsvcs-dir").value = "";
						return refresh().then(function () {
							done("完成：\n" + r.out + "\n\n目录：" + pwd + "/" + dir + "（终端里可直接 cd 进去）", false);
						});
					})
					.catch(function (e) {
						done(e.message, true);
					});
			}
		});

		$("rcsvcs-status").addEventListener("click", function () {
			busy(true);
			refresh()
				.then(function () {
					done("状态已更新。", false);
				})
				.catch(function (e) {
					done(e.message, true);
				});
		});

		$("rcsvcs-commit").addEventListener("click", function () {
			var msg;
			try {
				msg = safe($("rcsvcs-msg").value);
			} catch (e) {
				return say(e.message, true);
			}
			if (!msg) return say("写一句提交说明", true);
			busy(true);
			var cmd =
				"cd " + q(repoPath()) + " && git add -A && git -c user.name=\"$(git config user.name || echo RustCode)\" " +
				"-c user.email=\"$(git config user.email || echo rustcode@localhost)\" commit -m " + q(msg) +
				" && git log --oneline -1";
			exec(cmd, 60000)
				.then(function (r) {
					if (r.code !== 0) {
						if (/nothing to commit|没有需要提交/.test(r.out)) return done("没有需要提交的改动。", false);
						return done("提交失败：\n" + r.out, true);
					}
					$("rcsvcs-msg").value = "";
					return refresh().then(function () {
						done("已生成提交：\n" + r.out, false);
					});
				})
				.catch(function (e) {
					done(e.message, true);
				});
		});

		$("rcsvcs-tagbtn").addEventListener("click", function () {
			var name;
			try {
				name = safe($("rcsvcs-tag").value);
			} catch (e) {
				return say(e.message, true);
			}
			if (!name) return say("先填标签名，例如 v0.11", true);
			if (/\s/.test(name)) return say("标签名里不要有空格", true);
			busy(true);
			var who =
				'git -c user.name="$(git config user.name || echo RustCode)" ' +
				'-c user.email="$(git config user.email || echo rustcode@localhost)" ';
			var cmd =
				"cd " + q(repoPath()) + " && " + who + "tag -a " + q(name) + " -m " + q(name) +
				" && git tag --list | sort -V | tail -n 5";
			exec(cmd, 30000)
				.then(function (r) {
					if (r.code !== 0) return done("打标签失败：\n" + r.out, true);
					$("rcsvcs-tag").value = "";
					return refresh().then(function () {
						done("版本已创建：\n" + r.out, false);
					});
				})
				.catch(function (e) {
					done(e.message, true);
				});
		});

		$("rcsvcs-init").addEventListener("click", function () {
			busy(true);
			var cmd =
				"mkdir -p " + q(repoPath()) + " && cd " + q(repoPath()) + " && git init -q && " +
				"git rev-parse --is-inside-work-tree && git branch --show-current";
			exec(cmd, 30000)
				.then(function (r) {
					if (r.code !== 0) return done("初始化失败：\n" + r.out, true);
					return refresh().then(function () {
						done("仓库已初始化：\n" + r.out, false);
					});
				})
				.catch(function (e) {
					done(e.message, true);
				});
		});

		$("rcsvcs-push").addEventListener("click", function () {
			busy(true);
			say("正在推送…如果远端要凭据，会卡在这里直到超时。");
			var cmd = "cd " + q(repoPath()) + " && git push --tags 2>&1 | tail -n 20";
			exec(cmd, 120000)
				.then(function (r) {
					done(r.code === 0 ? "推送完成：\n" + r.out : "推送失败：\n" + r.out, r.code !== 0);
				})
				.catch(function (e) {
					done(e.message, true);
				});
		});

		$("rcsvcs-reload").addEventListener("click", function () {
			location.reload();
		});
	}

	if (document.readyState === "loading") {
		document.addEventListener("DOMContentLoaded", install);
	} else {
		install();
	}
})();
