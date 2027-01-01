/*
 * RustCode-Server :: rustcode-preview.js
 *
 * 编辑器标题栏里的「预览」按钮：把当前选中的网页文件（HTML / XHTML / MHTML / MHT）
 * 渲染出来，盖在编辑区域上（原编辑框的位置）。相对引用的图片、样式、脚本由后端
 * /api/run/asset 一并送出；MHTML 里的内嵌资源由后端拆包后直接变成 data URI。
 *
 * 落点：编辑器标题栏右侧（原生 .editor-actions 工具栏），不另造浮动面板；
 * 面板只在编辑器区域内铺开，样式全部走 VS Code 主题变量。
 *
 * 数据：/api/run/preview、/api/run/asset（由 Rust 侧反代到 Go 后端）。
 */
(function () {
	'use strict';
	if (window.__rcsPrevInstalled) return;
	window.__rcsPrevInstalled = true;

	/* ---------------- 文案（跟界面语言走，其它语言回退英文） ---------------- */

	var T = {
		zh: {
			preview: '预览', reload: '重新加载', openNew: '新标签页打开', close: '关闭',
			loading: '正在加载页面…', failed: '预览失败', notPage: '这不是网页文件',
			note: '按网页实际效果显示，脚本已禁用同源权限', plain: '文本',
			pickTitle: '选一个要预览的网页文件', up: '上一级', empty: '这个目录里没有网页文件'
		},
		hant: {
			preview: '預覽', reload: '重新載入', openNew: '開新分頁', close: '關閉',
			loading: '正在載入頁面…', failed: '預覽失敗', notPage: '這不是網頁檔案',
			note: '依網頁實際效果顯示，指令碼已關閉同源權限', plain: '文字',
			pickTitle: '選一個要預覽的網頁檔案', up: '上一層', empty: '這個目錄裡沒有網頁檔案'
		},
		en: {
			preview: 'Preview', reload: 'Reload', openNew: 'Open in New Tab', close: 'Close',
			loading: 'Loading page…', failed: 'Preview failed', notPage: 'Not a web page file',
			note: 'Rendered as the page looks; scripts run without same-origin access', plain: 'Text',
			pickTitle: 'Pick a page to preview', up: 'Up', empty: 'No web page files in this folder'
		}
	};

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

	function txt() {
		var L = window.RCSLang;
		if (L && L.hant) return T.hant;
		if (L && L.zh) return T.zh;
		return T.en;
	}

	/* ---------------- 状态 ---------------- */

	var PAGE_EXTS = ['html', 'htm', 'xhtml', 'xht', 'mhtml', 'mht'];
	var st = { open: false, file: '', kind: '', blob: '', busy: false };

	var rootEl = null, frameEl = null, titleEl = null, fileEl = null, noteEl = null;

	/* ---------------- 工具 ---------------- */

	function el(tag, cls, html) {
		var n = document.createElement(tag);
		if (cls) n.className = cls;
		if (html != null) n.innerHTML = html;
		return n;
	}

	function esc(s) {
		return String(s).replace(/[&<>"]/g, function (c) {
			return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
		});
	}

	function token() {
		try {
			var m = /[?&]token=([^&]+)/.exec(location.search);
			return m ? decodeURIComponent(m[1]) : '';
		} catch (e) { return ''; }
	}

	function api(kind, params) {
		params = Object.assign({ lang: uiLang() }, params || {});
		var parts = [];
		Object.keys(params || {}).forEach(function (k) {
			var v = params[k];
			if (v === '' || v == null) return;
			parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
		});
		var url = '/api/run/' + kind + (parts.length ? '?' + parts.join('&') : '');
		return fetch(url, { credentials: 'same-origin' }).then(function (r) {
			var ct = r.headers.get('content-type') || '';
			if (ct.indexOf('application/json') < 0) {
				return r.text().then(function (t) { throw new Error(t.slice(0, 120)); });
			}
			return r.json();
		});
	}

	function activeTabName() {
		var tab = document.querySelector('.tabs-container .tab.active');
		if (!tab) return '';
		var n = tab.getAttribute('data-resource-name') || '';
		if (!n || n === 'vscode_getting_started_page' || n === 'workbench.welcomePage' ||
			n === 'settings' || n === 'welcome') return '';
		return n;
	}

	function isPageName(name) {
		var i = String(name || '').lastIndexOf('.');
		if (i < 0) return false;
		return PAGE_EXTS.indexOf(String(name).slice(i + 1).toLowerCase()) >= 0;
	}

	function editorHost() {
		return document.querySelector('.editor-group-container.active') ||
			document.querySelector('.editor-group-container');
	}

	function b64ToBytes(b64) {
		var bin = atob(b64);
		var out = new Uint8Array(bin.length);
		for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
		return out;
	}

	// 后端把相对引用写成 rcsasset:<编码后的绝对路径>，这里补成真实地址（带 token）
	function wireAssets(bytes) {
		var s = '';
		var CH = 0x8000;
		for (var i = 0; i < bytes.length; i += CH) {
			s += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CH, bytes.length)));
		}
		var tok = token();
		// 文档是用 blob: 载入的，相对的「/api/...」会被解析到 blob: 协议上，
		// 这里补成带 origin 的完整地址，图片、样式、脚本才真的取得到。
		var origin = location.origin;
		s = s.replace(/rcsasset:([^"')>\s]+)/g, function (_, p) {
			return origin + '/api/run/asset?file=' + p + (tok ? '&token=' + encodeURIComponent(tok) : '');
		});
		var out = new Uint8Array(s.length);
		for (var j = 0; j < s.length; j++) out[j] = s.charCodeAt(j) & 0xff;
		return out;
	}

	/* ---------------- 面板 ---------------- */

	function buildPanel() {
		var t = txt();
		var wrap = el('div');
		wrap.id = 'rcs-prev';
		wrap.innerHTML =
			'<div class="rcs-prev-head">' +
			'<span class="codicon codicon-open-preview"></span>' +
			'<span class="rcs-prev-titletext">' + esc(t.preview) + '</span>' +
			'<span class="rcs-prev-file"></span>' +
			'<span class="rcs-prev-kind"></span>' +
			'<span class="rcs-prev-spacer"></span>' +
			'<button class="rcs-prev-btn" data-act="reload"><span class="codicon codicon-refresh"></span>' +
			'<span class="rcs-prev-btn-t">' + esc(t.reload) + '</span></button>' +
			'<button class="rcs-prev-btn" data-act="open"><span class="codicon codicon-link-external"></span>' +
			'<span class="rcs-prev-btn-t">' + esc(t.openNew) + '</span></button>' +
			'<button class="rcs-prev-btn" data-act="close"><span class="codicon codicon-close"></span>' +
			'<span class="rcs-prev-btn-t">' + esc(t.close) + '</span></button>' +
			'</div>' +
			'<div class="rcs-prev-note"></div>' +
			'<div class="rcs-prev-body"><iframe class="rcs-prev-frame" title="preview" ' +
			'sandbox="allow-scripts allow-forms allow-popups allow-modals allow-downloads"></iframe></div>';

		titleEl = wrap.querySelector('.rcs-prev-titletext');
		fileEl = wrap.querySelector('.rcs-prev-file');
		noteEl = wrap.querySelector('.rcs-prev-note');
		frameEl = wrap.querySelector('.rcs-prev-frame');

		wrap.addEventListener('click', function (e) {
			var btn = e.target.closest('.rcs-prev-btn');
			if (!btn) return;
			e.preventDefault();
			e.stopPropagation();
			var act = btn.getAttribute('data-act');
			if (act === 'reload') load(true);
			else if (act === 'close') closePanel();
			else if (act === 'open') openExternal();
		});

		wrap.classList.toggle('rcs-senior', isSenior());
		layoutPanel();
		return wrap;
	}

	function layoutPanel() {
		if (!rootEl) return;
		var host = editorHost();
		if (!host) return;
		if (rootEl.parentNode !== host) host.appendChild(rootEl);
		var tabs = host.querySelector('.tabs-and-actions-container');
		var h = tabs ? Math.round(tabs.getBoundingClientRect().height) : 35;
		rootEl.style.top = Math.max(0, h) + 'px';
	}

	function openPanel() {
		var host = editorHost();
		if (!host) return;
		if (!rootEl) rootEl = buildPanel();
		host.appendChild(rootEl);
		layoutPanel();
		rootEl.style.display = 'flex';
		st.open = true;
	}

	function closePanel() {
		st.open = false;
		if (rootEl) rootEl.style.display = 'none';
	}

	function openExternal() {
		if (!st.blob) return;
		var w = window.open('', '_blank');
		if (w) { w.location.href = st.blob; } else { frameEl.src = st.blob; }
	}

	/* ---------------- 取数据并渲染 ---------------- */

	function setHead() {
		if (!rootEl) return;
		var t = txt();
		fileEl.textContent = st.file ? st.file.split('/').pop() : '';
		fileEl.title = st.file || '';
		var kindEl = rootEl.querySelector('.rcs-prev-kind');
		kindEl.textContent = st.kind === 'mhtml' ? 'MHTML' : (st.kind === 'html' ? 'HTML' : '');
		rootEl.classList.toggle('rcs-prev-busy', !!st.busy);
		noteEl.textContent = st.busy ? t.loading : t.note;
	}

	function load(force) {
		if (!st.file) return;
		if (!force && st.blob) return;
		st.busy = true;
		setHead();
		api('preview', { file: st.file }).then(function (r) {
			st.busy = false;
			if (!r.ok) {
				noteEl.textContent = txt().failed + '：' + (r.message || '');
				return;
			}
			st.kind = r.kind;
			var bytes = wireAssets(b64ToBytes(r.html || ''));
			if (st.blob) { try { URL.revokeObjectURL(st.blob); } catch (e) { } }
			st.blob = URL.createObjectURL(new Blob([bytes], { type: 'text/html' }));
			frameEl.src = st.blob;
			setHead();
			if (r.inline) noteEl.textContent = txt().note + ' · ' + r.inline + ' inline';
		}).catch(function (e) {
			st.busy = false;
			noteEl.textContent = txt().failed + '：' + String(e.message || e);
			setHead();
		});
	}

	function previewFromTab() {
		var name = activeTabName();
		if (!name || !isPageName(name)) {
			openPicker(st.file ? st.file.replace(/\/[^/]*$/, '') : '');
			return;
		}
		if (st.file && st.file.split('/').pop() === name) {
			openPanel();
			load(true);
			return;
		}
		api('resolve', { name: name }).then(function (r) {
			var cands = (r && r.candidates) || [];
			if (!cands.length) {
				openPanel();
				st.file = '';
				noteEl.textContent = txt().notPage + '：' + name;
				return;
			}
			var hit = cands[0];
			for (var i = 0; i < cands.length; i++) {
				if (isPageName(cands[i].path)) { hit = cands[i]; break; }
			}
			st.file = hit.path;
			openPanel();
			load(true);
		}).catch(function (e) {
			openPanel();
			noteEl.textContent = txt().failed + '：' + String(e.message || e);
		});
	}

	/* ---------------- 选文件（Web 构建打不开真实文件时走这里） ---------------- */

	function openPicker(dir) {
		var t = txt();
		var host = editorHost();
		if (!host) return;
		var box = document.getElementById('rcs-prev-pick');
		if (box) box.remove();
		box = el('div');
		box.id = 'rcs-prev-pick';
		box.innerHTML =
			'<div class="rcs-prev-head"><span class="codicon codicon-open-preview"></span>' +
			'<span class="rcs-prev-titletext">' + esc(t.pickTitle) + '</span>' +
			'<span class="rcs-prev-spacer"></span>' +
			'<button class="rcs-prev-btn" data-act="up"><span class="codicon codicon-arrow-up"></span>' +
			'<span class="rcs-prev-btn-t">' + esc(t.up) + '</span></button>' +
			'<button class="rcs-prev-btn" data-act="close"><span class="codicon codicon-close"></span>' +
			'<span class="rcs-prev-btn-t">' + esc(t.close) + '</span></button></div>' +
			'<div class="rcs-prev-pick-path"><span class="codicon codicon-folder"></span>' +
			'<span class="rcs-prev-pick-cwd"></span></div>' +
			'<div class="rcs-prev-pick-list"></div>';
		box.classList.toggle('rcs-senior', isSenior());
		host.appendChild(box);
		var tabs = host.querySelector('.tabs-and-actions-container');
		var h = tabs ? Math.round(tabs.getBoundingClientRect().height) : 35;
		box.style.top = Math.max(0, h) + 'px';

		box.addEventListener('click', function (e) {
			var btn = e.target.closest('.rcs-prev-btn');
			if (btn) {
				var act = btn.getAttribute('data-act');
				if (act === 'close') box.remove();
				else if (act === 'up') loadDir(dirOf(box.getAttribute('data-dir')));
				return;
			}
			var row = e.target.closest('.rcs-prev-pick-row');
			if (!row) return;
			var p = row.getAttribute('data-path');
			if (row.getAttribute('data-dir') === '1') { loadDir(p); return; }
			box.remove();
			st.file = p;
			openPanel();
			load(true);
		});

		loadDir(dir);
	}

	function dirOf(p) {
		if (!p) return '';
		return p.replace(/\/[^/]*$/, '') || '/';
	}

	function loadDir(dir) {
		var box = document.getElementById('rcs-prev-pick');
		if (!box) return;
		var t = txt();
		var list = box.querySelector('.rcs-prev-pick-list');
		var cwd = box.querySelector('.rcs-prev-pick-cwd');
		list.innerHTML = '<div class="rcs-prev-pick-empty">' + esc(t.loading) + '</div>';
		api('list', { dir: dir || '' }).then(function (r) {
			if (!r.ok) {
				list.innerHTML = '<div class="rcs-prev-pick-empty">' + esc(r.message || '') + '</div>';
				return;
			}
			box.setAttribute('data-dir', r.dir);
			cwd.textContent = r.dir;
			cwd.title = r.dir;
			list.innerHTML = '';
			var rows = [];
			(r.entries || []).forEach(function (en) {
				if (en.dir) rows.push(en);
				else if (isPageName(en.name)) rows.push(en);
			});
			if (!rows.length) {
				list.innerHTML = '<div class="rcs-prev-pick-empty">' + esc(t.empty) + '</div>';
				return;
			}
			rows.forEach(function (en) {
				var row = el('div', 'rcs-prev-pick-row');
				row.setAttribute('data-path', en.path);
				row.setAttribute('data-dir', en.dir ? '1' : '0');
				row.innerHTML = '<span class="codicon ' + (en.dir ? 'codicon-folder' : 'codicon-file-code') + '"></span>' +
					'<span class="rcs-prev-pick-name">' + esc(en.name) + '</span>' +
					'<span class="rcs-prev-pick-meta">' + esc(en.dir ? '' : bytes(en.size)) + '</span>';
				list.appendChild(row);
			});
		}).catch(function (e) {
			list.innerHTML = '<div class="rcs-prev-pick-empty">' + esc(String(e.message || e)) + '</div>';
		});
	}

	function bytes(n) {
		if (!n) return '';
		if (n < 1024) return n + ' B';
		if (n < 1048576) return (n / 1024).toFixed(0) + ' KB';
		return (n / 1048576).toFixed(1) + ' MB';
	}

	/* ---------------- 标题栏按钮 ---------------- */

	function injectButtons() {
		var t = txt();
		var bars = document.querySelectorAll('#workbench\\.parts\\.editor .editor-actions .actions-container');
		for (var i = 0; i < bars.length; i++) {
			var bar = bars[i];
			var li = bar.querySelector('.rcs-prev-action');
			if (!li) {
				li = el('li', 'action-item rcs-prev-action');
				li.setAttribute('role', 'presentation');
				li.innerHTML = '<a class="action-label codicon codicon-open-preview" role="button" tabindex="0"></a>';
				var a0 = li.querySelector('a');
				a0.addEventListener('click', function (e) {
					e.preventDefault();
					e.stopPropagation();
					previewFromTab();
				});
				bar.insertBefore(li, bar.firstChild);
			}
			var a = li.querySelector('a');
			a.setAttribute('aria-label', t.preview);
			a.title = t.preview;
		}
	}

	/* ---------------- 样式 ---------------- */

	function injectStyle() {
		var css = [
			'#workbench\\.parts\\.editor .rcs-prev-action .action-label{color:var(--vscode-icon-foreground,#ccc)}',
			'#rcs-prev{position:absolute;left:0;right:0;bottom:0;top:35px;z-index:60;display:none;flex-direction:column;',
			'background:var(--vscode-editor-background,#1e1e1e);color:var(--vscode-editor-foreground,#ccc);',
			'font-size:12px;box-shadow:inset 0 0 0 1px var(--vscode-editorGroup-border,rgba(128,128,128,.35))}',
			'.rcs-prev-head{display:flex;align-items:center;gap:6px;height:32px;padding:0 8px;flex:0 0 auto;',
			'border-bottom:1px solid var(--vscode-editorGroup-border,rgba(128,128,128,.35));',
			'background:var(--vscode-editorGroupHeader-tabsBackground,#2d2d2d)}',
			'.rcs-prev-titletext,.rcs-prev-btn-t{display:none}',
			'#rcs-prev.rcs-senior .rcs-prev-titletext,#rcs-prev.rcs-senior .rcs-prev-btn-t{display:inline}',
			'.rcs-prev-titletext{font-weight:600;white-space:nowrap}',
			'.rcs-prev-file{opacity:.8;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:40%}',
			'.rcs-prev-kind{padding:1px 6px;border-radius:4px;font-size:11px;',
			'background:var(--vscode-badge-background,#4d4d4d);color:var(--vscode-badge-foreground,#fff)}',
			'.rcs-prev-kind:empty{display:none}',
			'.rcs-prev-spacer{flex:1 1 auto}',
			'.rcs-prev-btn{display:inline-flex;align-items:center;gap:4px;height:22px;padding:0 6px;border:none;border-radius:4px;',
			'background:transparent;color:var(--vscode-icon-foreground,#ccc);cursor:pointer;font-size:11px;',
			'font-family:var(--vscode-font-family,sans-serif)}',
			'.rcs-prev-btn:hover{background:var(--vscode-toolbar-hoverBackground,rgba(90,93,94,.31))}',
			'.rcs-prev-note{flex:0 0 auto;padding:2px 8px;font-size:11px;opacity:.75;',
			'border-bottom:1px solid var(--vscode-editorGroup-border,rgba(128,128,128,.35))}',
			'.rcs-prev-body{flex:1 1 auto;position:relative;overflow:hidden;background:#fff}',
			'.rcs-prev-frame{position:absolute;inset:0;width:100%;height:100%;border:none;background:#fff}',
			'.rcs-prev-busy .rcs-prev-file{animation:rcs-prev-blink 1s infinite}',
			'@keyframes rcs-prev-blink{50%{opacity:.35}}',
			'#rcs-prev-pick{position:absolute;left:0;right:0;bottom:0;top:35px;z-index:61;display:flex;flex-direction:column;',
			'background:var(--vscode-editor-background,#1e1e1e);color:var(--vscode-editor-foreground,#ccc);',
			'font-size:12px;box-shadow:inset 0 0 0 1px var(--vscode-editorGroup-border,rgba(128,128,128,.35))}',
			'.rcs-prev-pick-path{display:flex;align-items:center;gap:6px;padding:4px 8px;font-size:11px;opacity:.85;',
			'border-bottom:1px solid var(--vscode-editorGroup-border,rgba(128,128,128,.35))}',
			'.rcs-prev-pick-cwd{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
			'.rcs-prev-pick-list{flex:1 1 auto;overflow:auto;padding:4px 0}',
			'.rcs-prev-pick-row{display:flex;align-items:center;gap:8px;padding:6px 10px;cursor:pointer}',
			'.rcs-prev-pick-row:hover{background:var(--vscode-list-hoverBackground,rgba(90,93,94,.25))}',
			'.rcs-prev-pick-name{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
			'.rcs-prev-pick-meta{font-size:10px;opacity:.6}',
			'.rcs-prev-pick-empty{padding:12px;opacity:.7}',
			'.rcs-prev-btn{white-space:nowrap}',
			'@media (max-width:760px){',
			'.rcs-prev-file{max-width:22%}',
			'.rcs-prev-head{height:34px;gap:4px;overflow-x:auto;flex-wrap:nowrap}',
			'#rcs-prev.rcs-senior .rcs-prev-titletext,#rcs-prev-pick.rcs-senior .rcs-prev-titletext{display:none}',
			'.rcs-prev-btn{font-size:10px;padding:0 4px}',
			'.rcs-prev-btn-t{font-size:10px}',
			'.rcs-prev-note{white-space:nowrap;overflow-x:auto}',
			'}'
		].join('');
		var style = document.createElement('style');
		style.textContent = css;
		document.head.appendChild(style);
	}

	/* ---------------- 启动 ---------------- */

	function boot() {
		injectStyle();
		injectButtons();
		var mo = new MutationObserver(function () { injectButtons(); layoutPanel(); });
		mo.observe(document.body, { childList: true, subtree: true });
		window.addEventListener('resize', layoutPanel);
		window.addEventListener('rcs:senior', function () {
			if (rootEl) rootEl.classList.toggle('rcs-senior', isSenior());
		});
		// Ctrl+Shift+V：跟原版「打开预览」一个意思
		document.addEventListener('keydown', function (e) {
			if (e.ctrlKey && e.shiftKey && (e.key === 'V' || e.key === 'v')) {
				e.preventDefault();
				previewFromTab();
			} else if (e.key === 'Escape' && st.open) {
				closePanel();
			}
		}, true);
	}

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', boot);
	} else {
		boot();
	}
})();
