/*
 * RustCode-Server :: rustcode-fs.js
 *
 * 把「资源管理器」换成服务器端文件管理器：
 *   - 左侧活动栏的资源管理器直接显示服务器真实目录，懒加载，可新建文件夹 / 重命名 / 删除；
 *   - 点文件在编辑器区域打开一个可编辑面板，Ctrl+S 直接写回服务器；
 *   - 原生「打开文件夹」走浏览器 File System Access（showDirectoryPicker），只能碰客户端磁盘，
 *     服务端场景下必然失败。这里接管它：不再问客户端要目录，改把左侧文件管理器focus起来，
 *     选中目录后即可「设为工作区」。
 *
 * 全部走内置 /api/fs/*（Rust 侧直连文件系统），不依赖本机装 git/ls，也不让浏览器碰客户端。
 */
(function () {
	"use strict";

	if (window.__rustcodeFsInstalled) return;
	window.__rustcodeFsInstalled = true;

	var API = "/api/fs/";
	var LS_ROOT = "rustcode.fs.root";
	var LS_EXPAND = "rustcode.fs.expand";
	var ROOT_ID = "rcs-fs-root";
	var EDIT_ID = "rcs-fs-edit";
	var PICK_ID = "rcs-fs-picker";

	var state = {
		root: "",
		home: "",
		open: {},      // path -> true，哪些目录是展开的
		cur: "",       // 当前编辑的文件
		dirty: false,
	};

	/* ---------------- 小工具 ---------------- */

	function el(tag, cls, text) {
		var node = document.createElement(tag);
		if (cls) node.className = cls;
		if (text != null) node.textContent = text;
		return node;
	}

	function store(key, value) {
		try {
			if (value == null) localStorage.removeItem(key);
			else localStorage.setItem(key, value);
		} catch (e) {
			/* 隐私模式：忽略 */
		}
	}

	function load(key) {
		try {
			return localStorage.getItem(key) || "";
		} catch (e) {
			return "";
		}
	}

	function join(dir, name) {
		if (dir === "/") return "/" + name;
		return dir.replace(/\/+$/, "") + "/" + name;
	}

	function parentOf(p) {
		if (!p || p === "/") return "/";
		var i = p.replace(/\/+$/, "").lastIndexOf("/");
		if (i <= 0) return "/";
		return p.slice(0, i);
	}

	function baseOf(p) {
		if (!p || p === "/") return "/";
		return p.replace(/\/+$/, "").split("/").pop();
	}

	function sizeText(n) {
		if (!n) return "";
		if (n < 1024) return n + " B";
		if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
		return (n / 1024 / 1024).toFixed(1) + " MB";
	}

	function say(text, bad) {
		var box = document.querySelector("#" + ROOT_ID + " .rcs-fs-msg");
		if (!box) return;
		box.textContent = text || "";
		box.className = "rcs-fs-msg" + (bad ? " bad" : "");
		if (text) {
			clearTimeout(say._t);
			say._t = setTimeout(function () {
				if (box.textContent === text) box.textContent = "";
			}, 6000);
		}
	}

	/* ---------------- 后端接口 ---------------- */

	function get(action, params) {
		var qs = [];
		for (var k in params) {
			if (Object.prototype.hasOwnProperty.call(params, k)) {
				qs.push(encodeURIComponent(k) + "=" + encodeURIComponent(params[k]));
			}
		}
		return request(API + action + (qs.length ? "?" + qs.join("&") : ""));
	}

	function post(action, payload) {
		return request(API + action, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload || {}),
		});
	}

	function request(url, opts) {
		return fetch(url, opts || {}).then(function (r) {
			return r.json().catch(function () {
				throw new Error("服务端返回的不是 JSON");
			});
		}).then(function (data) {
			if (!data || data.ok !== true) {
				throw new Error((data && data.error) || "请求失败");
			}
			return data;
		});
	}

	/* ---------------- 结构 ---------------- */

	var CSS = [
		"#" + ROOT_ID + "{display:flex;flex-direction:column;height:100%;min-height:0;font-size:12px;",
		"color:var(--vscode-foreground,#ccc);background:var(--vscode-sideBar-background,#252526)}",
		"#" + ROOT_ID + " *{box-sizing:border-box}",
		"#" + ROOT_ID + " .rcs-fs-bar{display:flex;align-items:center;gap:4px;padding:6px 8px;",
		"border-bottom:1px solid var(--vscode-panel-border,rgba(128,128,128,.22))}",
		"#" + ROOT_ID + " .rcs-fs-path{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;",
		"font-family:var(--vscode-editor-font-family,monospace);font-size:11px;opacity:.9;",
		"padding:3px 6px;border-radius:3px;background:var(--vscode-input-background,#3c3c3c);",
		"border:1px solid var(--vscode-input-border,transparent);color:inherit}",
		"#" + ROOT_ID + " .rcs-fs-btn{border:none;background:transparent;color:inherit;cursor:pointer;",
		"padding:3px 4px;border-radius:3px;display:inline-flex;align-items:center;justify-content:center}",
		"#" + ROOT_ID + " .rcs-fs-btn:hover{background:var(--vscode-toolbar-hoverBackground,rgba(90,93,94,.31))}",
		"#" + ROOT_ID + " .rcs-fs-tree{flex:1;min-height:0;overflow:auto;padding:2px 0}",
		"#" + ROOT_ID + " .rcs-fs-row{display:flex;align-items:center;gap:4px;height:22px;padding-right:6px;",
		"cursor:pointer;user-select:none;white-space:nowrap;overflow:hidden}",
		"#" + ROOT_ID + " .rcs-fs-row:hover{background:var(--vscode-list-hoverBackground,rgba(90,93,94,.31))}",
		"#" + ROOT_ID + " .rcs-fs-row.sel{background:var(--vscode-list-activeSelectionBackground,#094771);",
		"color:var(--vscode-list-activeSelectionForeground,#fff)}",
		"#" + ROOT_ID + " .rcs-fs-arrow{width:12px;flex:0 0 12px;opacity:.8;font-size:9px;text-align:center}",
		"#" + ROOT_ID + " .rcs-fs-name{overflow:hidden;text-overflow:ellipsis;flex:1;min-width:0}",
		"#" + ROOT_ID + " .rcs-fs-size{opacity:.5;font-size:10px}",
		"#" + ROOT_ID + " .rcs-fs-msg{padding:2px 8px 6px;font-size:11px;opacity:.75;min-height:16px}",
		"#" + ROOT_ID + " .rcs-fs-msg.bad{color:var(--vscode-errorForeground,#f48771);opacity:1}",
		"#" + ROOT_ID + " .codicon{font-size:14px}",
		/* 编辑面板 */
		"#" + EDIT_ID + "{position:absolute;left:0;right:0;top:35px;bottom:0;z-index:60;display:none;",
		"flex-direction:column;background:var(--vscode-editor-background,#1e1e1e);",
		"color:var(--vscode-editor-foreground,#ccc)}",
		"#" + EDIT_ID + " .rcs-fe-bar{display:flex;align-items:center;gap:8px;padding:4px 10px;",
		"border-bottom:1px solid var(--vscode-panel-border,rgba(128,128,128,.22));font-size:12px}",
		"#" + EDIT_ID + " .rcs-fe-name{font-weight:600}",
		"#" + EDIT_ID + " .rcs-fe-path{opacity:.6;font-family:var(--vscode-editor-font-family,monospace);",
		"font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0}",
		"#" + EDIT_ID + " .rcs-fe-btn{border:1px solid var(--vscode-button-border,transparent);",
		"background:var(--vscode-button-background,#0e639c);color:var(--vscode-button-foreground,#fff);",
		"padding:3px 10px;border-radius:3px;cursor:pointer;font-size:11px}",
		"#" + EDIT_ID + " .rcs-fe-btn.ghost{background:transparent;color:inherit;",
		"border-color:var(--vscode-panel-border,rgba(128,128,128,.4))}",
		"#" + EDIT_ID + " .rcs-fe-btn[disabled]{opacity:.5;cursor:default}",
		"#" + EDIT_ID + " textarea{flex:1;min-height:0;width:100%;border:none;outline:none;resize:none;",
		"padding:10px 12px;background:transparent;color:inherit;",
		"font-family:var(--vscode-editor-font-family,monospace);font-size:13px;line-height:1.55;tab-size:4}",
		"#" + EDIT_ID + " .rcs-fe-tip{flex:1;display:none;align-items:center;justify-content:center;",
		"font-size:13px;opacity:.75;padding:24px;text-align:center}",
		"#" + EDIT_ID + " .rcs-fe-foot{display:flex;align-items:center;gap:10px;padding:3px 10px;font-size:11px;",
		"border-top:1px solid var(--vscode-panel-border,rgba(128,128,128,.22));opacity:.75}",
		/* 顶部路径选择框（接管「打开文件夹 / 打开文件」） */
		"#" + PICK_ID + "{position:fixed;top:46px;left:50%;transform:translateX(-50%);z-index:2000;",
		"width:min(620px,88vw);max-height:66vh;display:flex;flex-direction:column;font-size:12px;",
		"background:var(--vscode-quickInput-background,#252526);",
		"color:var(--vscode-quickInput-foreground,#ccc);",
		"border:1px solid var(--vscode-widget-border,rgba(128,128,128,.35));border-radius:6px;",
		"box-shadow:0 8px 28px rgba(0,0,0,.5);overflow:hidden}",
		"#" + PICK_ID + " .rcs-pk-head{display:flex;align-items:center;gap:8px;padding:8px 10px;",
		"border-bottom:1px solid var(--vscode-panel-border,rgba(128,128,128,.22))}",
		"#" + PICK_ID + " .rcs-pk-title{font-weight:600;flex:1;min-width:0}",
		"#" + PICK_ID + " .rcs-pk-close{border:none;background:transparent;color:inherit;cursor:pointer;",
		"font-size:13px;line-height:1;padding:3px 6px;border-radius:3px}",
		"#" + PICK_ID + " .rcs-pk-close:hover{background:var(--vscode-toolbar-hoverBackground,rgba(90,93,94,.31))}",
		"#" + PICK_ID + " .rcs-pk-path{width:calc(100% - 20px);margin:8px 10px 0;padding:4px 6px;",
		"background:var(--vscode-input-background,#3c3c3c);color:inherit;border-radius:3px;",
		"border:1px solid var(--vscode-input-border,transparent);",
		"font-family:var(--vscode-editor-font-family,monospace);font-size:11px;outline:none}",
		"#" + PICK_ID + " .rcs-pk-list{flex:1;min-height:0;overflow:auto;margin:6px 10px 0;padding:2px;",
		"border:1px solid var(--vscode-panel-border,rgba(128,128,128,.22));border-radius:3px}",
		"#" + PICK_ID + " .rcs-pk-row{display:flex;align-items:center;gap:6px;height:24px;padding:0 6px;",
		"cursor:pointer;border-radius:3px;white-space:nowrap;overflow:hidden}",
		"#" + PICK_ID + " .rcs-pk-row:hover{background:var(--vscode-list-hoverBackground,rgba(90,93,94,.31))}",
		"#" + PICK_ID + " .rcs-pk-row.sel{background:var(--vscode-list-activeSelectionBackground,#094771);",
		"color:var(--vscode-list-activeSelectionForeground,#fff)}",
		"#" + PICK_ID + " .rcs-pk-row .codicon{font-size:14px;opacity:.9}",
		"#" + PICK_ID + " .rcs-pk-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}",
		"#" + PICK_ID + " .rcs-pk-msg{padding:6px 10px 0;font-size:11px;opacity:.72;min-height:16px}",
		"#" + PICK_ID + " .rcs-pk-msg.bad{color:var(--vscode-errorForeground,#f48771);opacity:1}",
		"#" + PICK_ID + " .rcs-pk-foot{display:flex;align-items:center;gap:8px;padding:8px 10px;",
		"border-top:1px solid var(--vscode-panel-border,rgba(128,128,128,.22));margin-top:6px}",
		"#" + PICK_ID + " .rcs-pk-foot .sp{flex:1}",
		"#" + PICK_ID + " .rcs-pk-btn{border:1px solid transparent;border-radius:3px;padding:4px 12px;",
		"cursor:pointer;font-size:12px;background:var(--vscode-button-background,#0e639c);",
		"color:var(--vscode-button-foreground,#fff)}",
		"#" + PICK_ID + " .rcs-pk-btn.ghost{background:transparent;color:inherit;",
		"border-color:var(--vscode-panel-border,rgba(128,128,128,.4))}",
		"#" + PICK_ID + " .rcs-pk-btn[disabled]{opacity:.5;cursor:default}",
	].join("");

	var root = null;
	var treeEl = null;
	var pathEl = null;
	var nodes = {};   // path -> 行节点

	/* ---------------- 目录树 ---------------- */

	function rowFor(entry, depth) {
		var row = el("div", "rcs-fs-row");
		row.dataset.path = entry.path;
		row.dataset.dir = entry.dir ? "1" : "0";
		row.style.paddingLeft = 6 + depth * 14 + "px";
		row.title = entry.path;

		var arrow = el("span", "rcs-fs-arrow", entry.dir ? "\u25B8" : "");
		row.appendChild(arrow);
		row.appendChild(el("span", "codicon codicon-" + (entry.dir ? "folder" : "file")));
		row.appendChild(el("span", "rcs-fs-name", entry.name));
		if (!entry.dir) row.appendChild(el("span", "rcs-fs-size", sizeText(entry.size)));

		row.addEventListener("click", function (ev) {
			ev.preventDefault();
			ev.stopPropagation();
			select(row);
			if (entry.dir) toggle(row, entry, depth);
			else openFile(entry.path);
		});

		row.addEventListener("dblclick", function (ev) {
			ev.preventDefault();
			ev.stopPropagation();
			if (entry.dir) setRoot(entry.path);
		});

		row.addEventListener("contextmenu", function (ev) {
			ev.preventDefault();
			ev.stopPropagation();
			select(row);
			menu(ev, entry);
		});

		nodes[entry.path] = row;
		return row;
	}

	function select(row) {
		var prev = root.querySelector(".rcs-fs-row.sel");
		if (prev) prev.classList.remove("sel");
		row.classList.add("sel");
	}

	function loadDir(dir) {
		return get("list", { path: dir }).then(function (data) {
			return data.entries || [];
		});
	}

	function toggle(row, entry, depth) {
		var box = row.nextElementSibling;
		var arrow = row.querySelector(".rcs-fs-arrow");
		if (box && box.classList.contains("rcs-fs-children")) {
			var show = box.style.display === "none";
			box.style.display = show ? "" : "none";
			arrow.textContent = show ? "\u25BE" : "\u25B8";
			if (show) {
				state.open[entry.path] = true;
				store(LS_EXPAND, JSON.stringify(Object.keys(state.open).slice(0, 40)));
			} else {
				delete state.open[entry.path];
			}
			return;
		}

		var children = el("div", "rcs-fs-children");
		children.style.display = "none";
		row.parentNode.insertBefore(children, row.nextSibling);

		loadDir(entry.path).then(function (list) {
			if (!list.length) {
				children.appendChild(el("div", "rcs-fs-msg", "（空目录）"));
			} else {
				list.forEach(function (it) {
					children.appendChild(rowFor(it, depth + 1));
				});
			}
			children.style.display = "";
			arrow.textContent = "\u25BE";
			state.open[entry.path] = true;
		}).catch(function (e) {
			children.appendChild(el("div", "rcs-fs-msg bad", e.message));
			children.style.display = "";
		});
	}

	function reload() {
		if (!treeEl) return;
		nodes = {};
		treeEl.innerHTML = "";
		say("读取 " + (state.root || "/") + " …");

		loadDir(state.root || "/").then(function (list) {
			list.forEach(function (it) {
				treeEl.appendChild(rowFor(it, 0));
			});
			say(list.length ? list.length + " 项" : "（空目录）");
			if (pathEl) pathEl.value = state.root;
			restoreExpand();
		}).catch(function (e) {
			say(e.message, true);
		});
	}

	function restoreExpand() {
		var raw = load(LS_EXPAND);
		if (!raw) return;
		var list;
		try {
			list = JSON.parse(raw);
		} catch (e) {
			return;
		}
		(function next(i) {
			if (i >= list.length) return;
			var row = nodes[list[i]];
			if (!row || row.dataset.dir !== "1") return next(i + 1);
			var entry = {
				path: row.dataset.path,
				dir: true,
				name: (row.querySelector(".rcs-fs-name") || {}).textContent || "",
			};
			toggle(row, entry, 0);
			setTimeout(function () {
				next(i + 1);
			}, 60);
		})(0);
	}

	function setRoot(p) {
		state.root = p;
		store(LS_ROOT, p);
		document.title = baseOf(p) + " — RustCode-Server";
		var t = document.querySelector("#" + ROOT_ID + " .rcs-fs-title");
		if (t) t.textContent = baseOf(p);
		reload();
	}

	/* ---------------- 右键菜单 ---------------- */

	function menu(ev, entry) {
		var old = document.getElementById("rcs-fs-menu");
		if (old) old.remove();

		var box = el("div", null);
		box.id = "rcs-fs-menu";
		box.style.cssText = "position:fixed;z-index:99;min-width:160px;padding:4px 0;font-size:12px;" +
			"background:var(--vscode-menu-background,#252526);color:var(--vscode-menu-foreground,#ccc);" +
			"border:1px solid var(--vscode-menu-border,rgba(128,128,128,.35));border-radius:4px;" +
			"box-shadow:0 4px 16px rgba(0,0,0,.4);left:" + ev.clientX + "px;top:" + ev.clientY + "px";

		function item(text, fn) {
			var it = el("div", null, text);
			it.style.cssText = "padding:5px 14px;cursor:pointer;white-space:nowrap";
			it.addEventListener("mouseenter", function () {
				it.style.background = "var(--vscode-menu-selectionBackground,#094771)";
			});
			it.addEventListener("mouseleave", function () {
				it.style.background = "transparent";
			});
			it.addEventListener("click", function () {
				box.remove();
				Promise.resolve().then(fn).catch(function (e) {
					say(e.message, true);
				});
			});
			box.appendChild(it);
		}

		item("新建文件夹", function () {
			var name = prompt("新文件夹名称", "新建文件夹");
			if (!name) return;
			var base = entry.dir ? entry.path : parentOf(entry.path);
			post("mkdir", { path: join(base, name.trim()) }).then(function () {
				say("已新建 " + name.trim());
				reload();
			});
		});
		item("重命名", function () {
			var name = prompt("新名称", entry.name);
			if (!name || name === entry.name) return;
			post("move", {
				from: entry.path,
				to: join(parentOf(entry.path), name.trim()),
			}).then(function () {
				say("已重命名");
				reload();
			});
		});
		item("删除", function () {
			if (!confirm("删除 " + entry.path + " ？目录必须为空。")) return;
			post("remove", { path: entry.path }).then(function () {
				say("已删除");
				reload();
			});
		});
		if (entry.dir) {
			item("设为工作区", function () {
				setRoot(entry.path);
				say("工作区已切到 " + entry.path);
			});
			item("在这里打开终端", function () {
				say("已设为工作区：" + entry.path);
				setRoot(entry.path);
			});
		} else {
			item("在编辑器里打开", function () {
				openFile(entry.path);
			});
		}

		document.body.appendChild(box);
		var box2 = box.getBoundingClientRect();
		if (box2.right > innerWidth) box.style.left = Math.max(4, innerWidth - box2.width - 6) + "px";
		if (box2.bottom > innerHeight) box.style.top = Math.max(4, innerHeight - box2.height - 6) + "px";

		setTimeout(function () {
			document.addEventListener("click", close, { once: true });
		}, 0);
		function close() {
			box.remove();
		}
	}

	/* ---------------- 文件编辑面板 ---------------- */

	var editor = null;

	function buildEditor() {
		var box = el("div", null);
		box.id = EDIT_ID;
		box.innerHTML =
			'<div class="rcs-fe-bar">' +
			'  <span class="codicon codicon-file"></span>' +
			'  <span class="rcs-fe-name">未打开文件</span>' +
			'  <span class="rcs-fe-path"></span>' +
			'  <button class="rcs-fe-btn" data-act="save">保存 (Ctrl+S)</button>' +
			'  <button class="rcs-fe-btn ghost" data-act="close">关闭</button>' +
			'</div>' +
			'<textarea spellcheck="false" wrap="off"></textarea>' +
			'<div class="rcs-fe-tip"></div>' +
			'<div class="rcs-fe-foot"><span class="rcs-fe-state">就绪</span><span style="flex:1"></span>' +
			'  <span class="rcs-fe-pos"></span></div>';
		return box;
	}

	function editorHost() {
		return document.querySelector(".editor-group-container.active") ||
			document.querySelector(".editor-group-container");
	}

	function openFile(p) {
		var host = editorHost();
		if (!host) {
			say("编辑器区域还没准备好，稍后再点一次", true);
			return;
		}
		if (!editor) {
			editor = buildEditor();
			editor.addEventListener("click", function (ev) {
				var btn = ev.target.closest("[data-act]");
				if (!btn) return;
				if (btn.dataset.act === "save") saveFile();
				if (btn.dataset.act === "close") closeFile();
			});
			var ta = editor.querySelector("textarea");
			ta.addEventListener("input", function () {
				state.dirty = true;
				setState("未保存");
			});
			ta.addEventListener("keydown", function (ev) {
				if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "s") {
					ev.preventDefault();
					saveFile();
				}
				if (ev.key === "Tab") {
					ev.preventDefault();
					var s = this.selectionStart;
					this.value = this.value.slice(0, s) + "    " + this.value.slice(this.selectionEnd);
					this.selectionStart = this.selectionEnd = s + 4;
				}
			});
			ta.addEventListener("click", updatePos);
			ta.addEventListener("keyup", updatePos);
		}
		if (editor.parentNode !== host) host.appendChild(editor);

		editor.style.display = "flex";
		editor.querySelector(".rcs-fe-name").textContent = baseOf(p);
		editor.querySelector(".rcs-fe-path").textContent = p;
		editor.querySelector(".rcs-fe-tip").style.display = "none";
		var ta2 = editor.querySelector("textarea");
		ta2.style.display = "none";
		ta2.value = "";
		state.cur = p;
		state.dirty = false;
		setState("读取中…");

		get("read", { path: p }).then(function (data) {
			if (state.cur !== p) return;
			if (data.binary) {
				editor.querySelector(".rcs-fe-tip").style.display = "flex";
				editor.querySelector(".rcs-fe-tip").textContent =
					(data.reason || "二进制文件") + "（" + sizeText(data.size) + "）";
				setState("只读");
				editor.querySelector('[data-act="save"]').disabled = true;
				return;
			}
			ta2.value = data.content || "";
			ta2.style.display = "";
			ta2.focus();
			editor.querySelector('[data-act="save"]').disabled = false;
			setState("已打开 · " + sizeText(data.size));
			updatePos();
		}).catch(function (e) {
			editor.querySelector(".rcs-fe-tip").style.display = "flex";
			editor.querySelector(".rcs-fe-tip").textContent = e.message;
			setState("打开失败");
		});
	}

	function setState(text) {
		if (!editor) return;
		var s = editor.querySelector(".rcs-fe-state");
		if (s) s.textContent = text;
	}

	function updatePos() {
		if (!editor) return;
		var ta = editor.querySelector("textarea");
		var pos = editor.querySelector(".rcs-fe-pos");
		if (!pos || !ta) return;
		var upto = ta.value.slice(0, ta.selectionStart).split("\n");
		pos.textContent = "行 " + upto.length + "，列 " + (upto[upto.length - 1].length + 1);
	}

	function saveFile() {
		if (!editor || !state.cur) return;
		var ta = editor.querySelector("textarea");
		if (ta.style.display === "none") return;
		var path = state.cur;
		setState("保存中…");
		post("write", { path: path, content: ta.value }).then(function (data) {
			if (state.cur === path) setState("已保存 · " + sizeText(data.size));
			state.dirty = false;
		}).catch(function (e) {
			setState("保存失败");
			say(e.message, true);
		});
	}

	function closeFile() {
		if (!editor) return;
		if (state.dirty && !confirm("还有没保存的修改，确定关掉？")) return;
		editor.style.display = "none";
		state.cur = "";
		state.dirty = false;
	}

	/* ---------------- 顶部路径选择框：点「打开文件夹 / 打开文件」就在这里选 ---------------- */

	function closePicker() {
		var old = document.getElementById(PICK_ID);
		if (old) old.remove();
	}

	function showPicker(kind, startAt) {
		closePicker();
		var mode = kind === "file" ? "file" : "dir";
		var cur = startAt || state.root || "/";
		var sel = mode === "dir" ? cur : "";
		var rows = [];

		var box = el("div", null);
		box.id = PICK_ID;
		box.innerHTML =
			'<div class="rcs-pk-head">' +
			'  <span class="codicon codicon-' + (mode === "dir" ? "folder-opened" : "go-to-file") + '"></span>' +
			'  <span class="rcs-pk-title">' +
			(mode === "dir" ? "打开文件夹（服务器上的目录）" : "打开文件（服务器上的文件）") + "</span>" +
			'  <button class="rcs-pk-close" title="关闭（Esc）">✕</button>' +
			"</div>" +
			'<input class="rcs-pk-path" spellcheck="false" autocomplete="off">' +
			'<div class="rcs-pk-list"></div>' +
			'<div class="rcs-pk-msg"></div>' +
			'<div class="rcs-pk-foot">' +
			'  <button class="rcs-pk-btn ghost" data-act="up">▲ 上一级</button>' +
			'  <button class="rcs-pk-btn ghost" data-act="home">主目录</button>' +
			'  <span class="sp"></span>' +
			'  <button class="rcs-pk-btn ghost" data-act="cancel">取消</button>' +
			'  <button class="rcs-pk-btn" data-act="ok">' +
			(mode === "dir" ? "打开此文件夹" : "打开") + "</button>" +
			"</div>";

		var input = box.querySelector(".rcs-pk-path");
		var listEl = box.querySelector(".rcs-pk-list");
		var msgEl = box.querySelector(".rcs-pk-msg");

		function msg(text, bad) {
			msgEl.textContent = text || (mode === "dir"
				? "选中一个文件夹后点「打开此文件夹」；双击目录进入，回车确认"
				: "双击目录进入，选中文件后点「打开」；也可直接输入完整路径回车");
			msgEl.className = bad ? "rcs-pk-msg bad" : "rcs-pk-msg";
		}

		function highlight(path) {
			sel = path || "";
			rows.forEach(function (r) {
				r.classList.toggle("sel", r.dataset.path === sel);
			});
			var picked = rows.filter(function (r) { return r.dataset.path === sel; })[0];
			if (picked) {
				var top = picked.offsetTop;
				var h = listEl.clientHeight;
				if (top < listEl.scrollTop) listEl.scrollTop = top;
				else if (top + 24 > listEl.scrollTop + h) listEl.scrollTop = top + 24 - h;
			}
		}

		function enter(dir) {
			input.value = dir;
			get("list", { path: dir }).then(function (data) {
				var list = (data.entries || []).filter(function (e) {
					return mode === "dir" ? e.dir : true;
				});
				listEl.innerHTML = "";
				rows = [];
				if (mode === "dir") {
					// 首行代表「就在这一层打开」，默认选中，打开时用它
					var selfRow = el("div", "rcs-pk-row");
					selfRow.dataset.path = dir;
					selfRow.dataset.dir = "1";
					selfRow.dataset.self = "1";
					selfRow.innerHTML = '<span class="codicon codicon-folder-opened"></span>' +
						'<span class="rcs-pk-name"></span>';
					selfRow.querySelector(".rcs-pk-name").textContent = "（就在这一层打开：" + dir + "）";
					selfRow.addEventListener("click", function () { highlight(dir); });
					selfRow.addEventListener("dblclick", function () { doOk(); });
					listEl.appendChild(selfRow);
					rows.push(selfRow);
				}
				list.forEach(function (e) {
					var row = el("div", "rcs-pk-row");
					row.dataset.path = e.path;
					row.dataset.dir = e.dir ? "1" : "0";
					row.innerHTML =
						'<span class="codicon codicon-' + (e.dir ? "folder" : "file") + '"></span>' +
						'<span class="rcs-pk-name"></span>';
					row.querySelector(".rcs-pk-name").textContent = e.name;
					row.addEventListener("click", function () { highlight(e.path); });
					row.addEventListener("dblclick", function () {
						if (e.dir) {
							enter(e.path);
						} else {
							openFile(e.path);
							closePicker();
						}
					});
					listEl.appendChild(row);
					rows.push(row);
				});
				if (!rows.length) {
					var empty = el("div", "rcs-pk-row");
					empty.style.opacity = ".6";
					empty.style.cursor = "default";
					empty.textContent = mode === "dir" ? "（这一层没有子文件夹）" : "（空目录）";
					listEl.appendChild(empty);
				}
				highlight(mode === "dir" ? dir : "");
				msg();
			}).catch(function (e) {
				msg(e.message, true);
			});
		}

		function doOk() {
			if (mode === "dir") {
				var target = sel || input.value.trim() || cur;
				if (!target) return;
				setRoot(target);
				say("已打开文件夹：" + target, false);
				closePicker();
				return;
			}
			if (sel) {
				openFile(sel);
				closePicker();
				return;
			}
			var p = input.value.trim();
			if (!p) {
				msg("先选中一个文件", true);
				return;
			}
			openFile(p);
			closePicker();
		}

		box.querySelector(".rcs-pk-close").addEventListener("click", closePicker);
		box.addEventListener("click", function (ev) {
			var btn = ev.target.closest("[data-act]");
			if (!btn) return;
			var act = btn.dataset.act;
			if (act === "cancel") closePicker();
			else if (act === "ok") doOk();
			else if (act === "up") enter(parentOf(input.value.trim() || cur));
			else if (act === "home") enter(state.home || "/");
		});

		input.addEventListener("keydown", function (ev) {
			if (ev.key === "Enter") {
				ev.preventDefault();
				enter(this.value.trim() || "/");
			} else if (ev.key === "Escape") {
				ev.preventDefault();
				closePicker();
			}
		});

		box.addEventListener("keydown", function (ev) {
			if (ev.target === input) return;
			if (ev.key === "Escape") {
				ev.preventDefault();
				closePicker();
			} else if (ev.key === "Enter") {
				ev.preventDefault();
				doOk();
			} else if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
				ev.preventDefault();
				var idx = -1;
				for (var i = 0; i < rows.length; i++) {
					if (rows[i].dataset.path === sel) idx = i;
				}
				var next = ev.key === "ArrowDown" ? idx + 1 : idx - 1;
				if (next < 0) next = 0;
				if (next >= rows.length) next = rows.length - 1;
				if (rows[next]) highlight(rows[next].dataset.path);
			}
		});

		document.body.appendChild(box);
		input.value = cur;
		enter(cur);
		setTimeout(function () {
			input.focus();
			input.select();
		}, 30);
		return box;
	}

	/* ---------------- 接管「打开文件夹」 ---------------- */

	function interceptPickers() {
		// 浏览器目录/文件选择器只能碰客户端，服务端场景必失败：
		// 改成在页面顶部弹出服务器路径选择框，选完由我们打开（原生 handle 流程挂起，不报错）
		function blocked(kind) {
			return function () {
				showPicker(kind === "dir" ? "dir" : "file");
				return new Promise(function () {});
			};
		}
		try {
			window.showDirectoryPicker = blocked("dir");
			window.showOpenFilePicker = blocked("file");
			window.showSaveFilePicker = function () {
				focusExplorer();
				say("「另存为」请用左侧文件管理器：右键新建或点开文件改完 Ctrl+S", false);
				return new Promise(function () {});
			};
		} catch (e) {
			/* 某些浏览器只读属性，忽略 */
		}
	}

	/* 原生欢迎页 / 菜单里的「Open Folder」在 web 版点了没反应（既不弹框也不报错），
	   这里直接接管它的点击：换成我们顶部的服务器文件夹选择框。 */
	function interceptOpenFolder() {
		document.addEventListener("click", function (ev) {
			var t = ev.target;
			if (!t || !t.closest) return;
			var node = t.closest("a, button, .monaco-button, .action-label, .monaco-list-row");
			if (!node) return;
			var label = (node.innerText || node.textContent || "").replace(/\s+/g, " ").trim();
			if (!label || label.length > 40) return;
			var folder = /^(Open Folder|打开文件夹)\s*[.…]?$/i.test(label) || /^add (a )?folder$/i.test(label);
			var file = /^(Open File|打开文件)\s*[.…]?$/i.test(label);
			if (!folder && !file) return;
			ev.preventDefault();
			ev.stopPropagation();
			showPicker(folder ? "dir" : "file");
		}, true);
	}

	function focusExplorer() {
		try {
			var ab = document.getElementById("workbench.parts.activitybar");
			if (!ab) return;
			var items = ab.querySelectorAll("li.action-item");
			for (var i = 0; i < items.length; i++) {
				var a = items[i].querySelector("a.action-label");
				var label = (a && a.getAttribute("aria-label")) || "";
				if (label.indexOf("Explorer") < 0 && label.indexOf("资源管理器") < 0) continue;
				a.click();
				return;
			}
		} catch (e) {
			/* 找不到就算了 */
		}
	}

	/* ---------------- 挂载 ---------------- */

	function build() {
		root = el("div", null);
		root.id = ROOT_ID;
		root.innerHTML =
			'<div class="rcs-fs-bar">' +
			'  <span class="codicon codicon-remote-explorer" title="服务器文件"></span>' +
			'  <span class="rcs-fs-title" style="font-weight:600;max-width:90px;overflow:hidden;text-overflow:ellipsis;"></span>' +
			'  <input class="rcs-fs-path" spellcheck="false" placeholder="/home/user">' +
			'  <button class="rcs-fs-btn" data-act="up" title="上一级">' +
			'    <span class="codicon codicon-arrow-up"></span></button>' +
			'  <button class="rcs-fs-btn" data-act="refresh" title="刷新">' +
			'    <span class="codicon codicon-refresh"></span></button>' +
			'  <button class="rcs-fs-btn" data-act="openfolder" title="打开文件夹（服务器）">' +
			'    <span class="codicon codicon-folder-opened"></span></button>' +
			'  <button class="rcs-fs-btn" data-act="openfile" title="打开文件（服务器）">' +
			'    <span class="codicon codicon-go-to-file"></span></button>' +
			'  <button class="rcs-fs-btn" data-act="newdir" title="新建文件夹">' +
			'    <span class="codicon codicon-new-folder"></span></button>' +
			'</div>' +
			'<div class="rcs-fs-tree"></div>' +
			'<div class="rcs-fs-msg"></div>';

		treeEl = root.querySelector(".rcs-fs-tree");
		pathEl = root.querySelector(".rcs-fs-path");

		pathEl.addEventListener("keydown", function (ev) {
			if (ev.key !== "Enter") return;
			var v = this.value.trim();
			if (!v) return;
			get("stat", { path: v }).then(function (data) {
				if (data.dir) setRoot(data.path);
				else openFile(data.path);
			}).catch(function (e) {
				say(e.message, true);
			});
		});

		root.addEventListener("click", function (ev) {
			var btn = ev.target.closest("[data-act]");
			if (!btn) return;
			var act = btn.dataset.act;
			if (act === "up") setRoot(parentOf(state.root));
			if (act === "refresh") reload();
			if (act === "openfolder") showPicker("dir");
			if (act === "openfile") showPicker("file");
			if (act === "newdir") {
				var name = prompt("新文件夹名称", "新建文件夹");
				if (!name) return;
				post("mkdir", { path: join(state.root, name.trim()) }).then(function () {
					say("已新建 " + name.trim());
					reload();
				}).catch(function (e) {
					say(e.message, true);
				});
			}
		});
	}

	function mount() {
		var viewlet = document.getElementById("workbench.view.explorer");
		if (!viewlet) return false;
		if (viewlet.querySelector("#" + ROOT_ID)) return true;

		if (!root) {
			var style = document.createElement("style");
			style.textContent = CSS;
			document.head.appendChild(style);
			build();
		}

		var paneView = viewlet.querySelector(".monaco-pane-view");
		if (paneView) paneView.style.display = "none";
		var empty = viewlet.querySelector(".empty-pane-message-area");
		if (empty) empty.style.display = "none";

		viewlet.appendChild(root);

		get("roots").then(function (data) {
			var saved = load(LS_ROOT);
			state.root = saved || data.home || "/";
			state.cwd = data.cwd || "";
			state.home = data.home || "";
			setRoot(state.root);
		}).catch(function (e) {
			state.root = "/";
			say("服务器文件接口不可用：" + e.message, true);
			reload();
		});

		return true;
	}

	interceptPickers();
	interceptOpenFolder();

	/* 资源管理器视图不是页面一打开就存在的（首次需要被激活才会创建容器）。
	   这里主动点一下活动栏最上面的 Explorer 图标：只在前 15 秒内、且容器还没出现时点，
	   之后不再干扰用户自己切换视图。 */
	var activated = false;
	function activateExplorer() {
		var flag = document.querySelector(".activitybar .action-label.codicon-explorer-view-icon")
			|| document.querySelector('.activitybar .action-label[aria-label^="Explorer"]');
		if (!flag) return false;
		var item = flag.closest(".action-item") || flag;
		try {
			item.click();
			return true;
		} catch (e) {
			return false;
		}
	}

	var tries = 0;
	var timer = setInterval(function () {
		tries++;
		if (mount()) {
			activated = true;
			clearInterval(timer);
			return;
		}
		if (!activated && tries <= 38) {
			if (activateExplorer()) activated = true;
		}
		if (tries > 300) clearInterval(timer);
	}, 400);

	window.RCSFS = {
		mount: mount,
		reload: function () { reload(); },
		setRoot: function (p) { setRoot(p); },
		showPicker: function (kind, start) { return showPicker(kind, start); },
		closePicker: function () { closePicker(); },
		getState: function () { return state; },
	};
})();
