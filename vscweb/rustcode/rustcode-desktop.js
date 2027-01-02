/*
 * RustCode-Server :: rustcode-desktop.js
 *
 * 桌面模式（start.sh --desktop / start.bat --desktop）的首页：
 *   - 底部面板：开始菜单、窗口任务条、时钟 / 日期、全屏按钮、重载按钮
 *   - 桌面图标：RustCode-Server IDE、终端、关于
 *   - 窗口：可拖动、可最大化 / 还原、可右下角拖拽缩放、可最小化到任务栏
 *   - IDE 窗口：同源 iframe 加载 /ide.html（完整 IDE）
 *   - 终端窗口：xterm.js + /ws/pty（服务端真实 shell）
 * 纯静态页面，由 Rust 后端在 --desktop 时作为 / 返回。
 */
(function () {
	'use strict';
	if (window.RCSDesktop) return;

	var LANG = 'zh';
	try { LANG = localStorage.getItem('rcs.lang') || 'zh'; } catch (e) { /* 隐私模式 */ }
	function isEn() { return LANG === 'en' || LANG === 'en-GB'; }
	function T(zh, en) { return isEn() ? en : zh; }

	/* ---------------- 图标（内联 SVG） ---------------- */
	var ICONS = {
		ide: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg"><rect x="4" y="4" width="40" height="40" rx="10" fill="#0969da"/><path d="M17 17l7 7-7 7" fill="none" stroke="#fff" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"/><path d="M25.5 31.5h9" stroke="#fff" stroke-width="3.4" stroke-linecap="round"/></svg>',
		term: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg"><rect x="4" y="5" width="40" height="38" rx="9" fill="#1f2937"/><path d="M15 18l6 6-6 6" fill="none" stroke="#7ee787" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"/><path d="M24 30h10" stroke="#e6edf3" stroke-width="3.4" stroke-linecap="round"/></svg>',
		about: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg"><circle cx="24" cy="24" r="20" fill="#e8f0fb" stroke="#0969da" stroke-width="2.5"/><circle cx="24" cy="15.5" r="2.6" fill="#0969da"/><path d="M24 21v13" stroke="#0969da" stroke-width="3.4" stroke-linecap="round"/></svg>',
		start: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><rect x="3" y="3" width="8" height="8" rx="2" fill="#0969da"/><rect x="13" y="3" width="8" height="8" rx="2" fill="#4c9bf3"/><rect x="3" y="13" width="8" height="8" rx="2" fill="#4c9bf3"/><rect x="13" y="13" width="8" height="8" rx="2" fill="#0969da"/></svg>',
		fs: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>',
		reload: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 10-2.3 6.3"/><path d="M20 4v7h-7"/></svg>',
		folder: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z"/></svg>',
	};

	var panelEl = document.getElementById('rcs-panel');
	var menuEl = document.getElementById('rcs-startmenu');
	var iconsEl = document.getElementById('rcs-desk-icons');
	var bootEl = document.getElementById('rcs-panel-boot');
	var PANEL_H = 46;

	/* ---------------- 窗口管理 ---------------- */
	var wins = {};          // id -> win
	var order = [];         // 打开顺序
	var zTop = 10;
	var activeId = null;
	var seq = 0;

	function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

	function bounds() {
		return { w: window.innerWidth, h: window.innerHeight - PANEL_H };
	}

	function makeWindow(opts) {
		var b = bounds();
		var width = Math.min(opts.w || 980, Math.max(320, b.w - 40));
		var height = Math.min(opts.h || 640, Math.max(200, b.h - 40));
		var off = (order.length % 5) * 22;
		var left = opts.left !== undefined
			? clamp(opts.left, 6, Math.max(6, b.w - width - 6))
			: clamp(Math.round((b.w - width) / 2) + off, 6, Math.max(6, b.w - width - 6));
		var top = clamp(Math.round((b.h - height) / 2) + off, 6, Math.max(6, b.h - height - 6));

		var nw = document.createElement('div');
		nw.className = 'rcs-win';
		nw.dataset.id = opts.id;
		nw.style.left = left + 'px';
		nw.style.top = top + 'px';
		nw.style.width = width + 'px';
		nw.style.height = height + 'px';
		nw.innerHTML =
			'<div class="rcs-win-title">' +
			'  <span class="rcs-win-ic">' + (opts.icon || '') + '</span>' +
			'  <span class="rcs-win-name"></span>' +
			'  <button class="rcs-wbtn b-min" title="' + T('最小化', 'Minimize') + '">&#8211;</button>' +
			'  <button class="rcs-wbtn b-max" title="' + T('最大化', 'Maximize') + '">&#9723;</button>' +
			'  <button class="rcs-wbtn close b-close" title="' + T('关闭', 'Close') + '">&#10005;</button>' +
			'</div>' +
			'<div class="rcs-win-body"></div>' +
			'<div class="rcs-grip" title=""></div>';
		nw.querySelector('.rcs-win-name').textContent = opts.title;
		document.body.appendChild(nw);

		var w = {
			id: opts.id, title: opts.title, icon: opts.icon || '',
			el: nw, body: nw.querySelector('.rcs-win-body'),
			minimized: false, maximized: false, rect: { left: left, top: top, width: width, height: height },
			onClose: opts.onClose, onResize: opts.onResize, onFocus: opts.onFocus,
		};
		wins[opts.id] = w;
		order.push(opts.id);

		var titlebar = nw.querySelector('.rcs-win-title');
		var grip = nw.querySelector('.rcs-grip');

		/* 拖动 / 双击最大化 */
		var drag = null;
		titlebar.addEventListener('pointerdown', function (ev) {
			if (ev.target.closest('button')) return;
			focusWin(opts.id);
			if (w.maximized) return;
			drag = { sx: ev.clientX, sy: ev.clientY, ox: nw.offsetLeft, oy: nw.offsetTop };
			try { titlebar.setPointerCapture(ev.pointerId); } catch (e) { /* 忽略 */ }
			ev.preventDefault();
		});
		titlebar.addEventListener('pointermove', function (ev) {
			if (!drag) return;
			var b2 = bounds();
			var nx = clamp(drag.ox + ev.clientX - drag.sx, -nw.offsetWidth + 80, b2.w - 80);
			var ny = clamp(drag.oy + ev.clientY - drag.sy, 0, b2.h - 30);
			nw.style.left = nx + 'px';
			nw.style.top = ny + 'px';
		});
		function endDrag(ev) {
			if (!drag) return;
			drag = null;
			try { titlebar.releasePointerCapture(ev.pointerId); } catch (e) { /* 忽略 */ }
		}
		titlebar.addEventListener('pointerup', endDrag);
		titlebar.addEventListener('pointercancel', endDrag);
		titlebar.addEventListener('dblclick', function (ev) {
			if (ev.target.closest('button')) return;
			toggleMax(opts.id);
		});

		/* 右下角缩放 */
		var rs = null;
		grip.addEventListener('pointerdown', function (ev) {
			focusWin(opts.id);
			if (w.maximized) return;
			rs = { sx: ev.clientX, sy: ev.clientY, ow: nw.offsetWidth, oh: nw.offsetHeight };
			try { grip.setPointerCapture(ev.pointerId); } catch (e) { /* 忽略 */ }
			ev.preventDefault();
			ev.stopPropagation();
		});
		grip.addEventListener('pointermove', function (ev) {
			if (!rs) return;
			var b2 = bounds();
			var nwid = clamp(rs.ow + ev.clientX - rs.sx, 360, b2.w - nw.offsetLeft - 4);
			var nhgt = clamp(rs.oh + ev.clientY - rs.sy, 220, b2.h - nw.offsetTop - 4);
			nw.style.width = nwid + 'px';
			nw.style.height = nhgt + 'px';
			if (w.onResize) w.onResize();
		});
		function endRs(ev) {
			if (!rs) return;
			rs = null;
			try { grip.releasePointerCapture(ev.pointerId); } catch (e) { /* 忽略 */ }
			if (w.onResize) w.onResize();
		}
		grip.addEventListener('pointerup', endRs);
		grip.addEventListener('pointercancel', endRs);

		nw.addEventListener('pointerdown', function () { focusWin(opts.id); }, true);

		nw.querySelector('.b-min').addEventListener('click', function (ev) {
			ev.stopPropagation();
			minimizeWin(opts.id);
		});
		nw.querySelector('.b-max').addEventListener('click', function (ev) {
			ev.stopPropagation();
			toggleMax(opts.id);
		});
		nw.querySelector('.b-close').addEventListener('click', function (ev) {
			ev.stopPropagation();
			closeWin(opts.id);
		});

		if (opts.mount) opts.mount(w.body, w);
		focusWin(opts.id);
		renderTasks();
		return w;
	}

	function focusWin(id) {
		var w = wins[id];
		if (!w) return;
		if (w.minimized) {
			w.minimized = false;
			w.el.classList.remove('min');
		}
		w.el.style.zIndex = ++zTop;
		if (activeId && wins[activeId] && activeId !== id) wins[activeId].el.classList.add('dim');
		w.el.classList.remove('dim');
		activeId = id;
		if (w.onFocus) {
			try { w.onFocus(); } catch (e) { /* 忽略 */ }
		}
		renderTasks();
	}

	function minimizeWin(id) {
		var w = wins[id];
		if (!w) return;
		w.minimized = true;
		w.el.classList.add('min');
		if (activeId === id) activeId = null;
		renderTasks();
	}

	function toggleMax(id) {
		var w = wins[id];
		if (!w) return;
		var b = bounds();
		if (!w.maximized) {
			w.rect = { left: w.el.offsetLeft, top: w.el.offsetTop, width: w.el.offsetWidth, height: w.el.offsetHeight };
			w.maximized = true;
			w.el.classList.add('max');
			w.el.style.left = '0px';
			w.el.style.top = '0px';
			w.el.style.width = '100%';
			w.el.style.height = b.h + 'px';
		} else {
			w.maximized = false;
			w.el.classList.remove('max');
			w.el.style.left = w.rect.left + 'px';
			w.el.style.top = w.rect.top + 'px';
			w.el.style.width = w.rect.width + 'px';
			w.el.style.height = w.rect.height + 'px';
		}
		if (w.onResize) {
			try { w.onResize(); } catch (e) { /* 忽略 */ }
		}
		renderTasks();
	}

	function closeWin(id) {
		var w = wins[id];
		if (!w) return;
		if (w.onClose) {
			try { w.onClose(); } catch (e) { /* 忽略 */ }
		}
		w.el.remove();
		delete wins[id];
		order = order.filter(function (x) { return x !== id; });
		if (activeId === id) activeId = null;
		renderTasks();
	}

	function openOrFocus(id, factory) {
		if (wins[id]) {
			focusWin(id);
			return wins[id];
		}
		return factory();
	}

	/* ---------------- 应用 ---------------- */
	function openIde() {
		return openOrFocus('ide', function () {
			return makeWindow({
				id: 'ide',
				title: 'RustCode-Server IDE',
				icon: ICONS.ide,
				left: window.innerWidth > 900 ? 112 : 12,
				w: window.innerWidth > 900 ? window.innerWidth - 132 : window.innerWidth - 30,
				h: window.innerHeight - PANEL_H - 96,
				mount: function (body, w) {
					var fr = document.createElement('iframe');
					fr.setAttribute('allow', 'clipboard-read; clipboard-write; fullscreen');
					fr.src = './ide.html' + (location.search || '');
					body.appendChild(fr);
					w._frame = fr;
				},
			});
		});
	}

	function b64(bytes) {
		var s = '';
		for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
		return btoa(s);
	}

	function unb64(str) {
		var bin = atob(str);
		var u = new Uint8Array(bin.length);
		for (var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
		return u;
	}

	function measureChar() {
		try {
			var c = document.createElement('canvas').getContext('2d');
			c.font = '13px ui-monospace, SFMono-Regular, Menlo, Consolas, "DejaVu Sans Mono", monospace';
			return c.measureText('MMMMMMMMMM').width / 10;
		} catch (e) {
			return 7.8;
		}
	}

	function openTerminal() {
		return openOrFocus('term', function () {
			return makeWindow({
				id: 'term',
				title: T('终端', 'Terminal'),
				icon: ICONS.term,
				w: 820,
				h: 480,
				mount: function (body, w) {
					body.style.background = '#0d1117';
					var host = document.createElement('div');
					host.style.cssText = 'position:absolute;inset:0;padding:6px 4px 4px 8px;box-sizing:border-box';
					body.appendChild(host);
					if (typeof window.Terminal !== 'function') {
						host.style.color = '#e6edf3';
						host.textContent = T('终端组件未加载', 'Terminal component not loaded');
						return;
					}
					var term = new window.Terminal({
						cursorBlink: true,
						fontSize: 13,
						fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "DejaVu Sans Mono", monospace',
						scrollback: 3000,
						theme: {
							background: '#0d1117', foreground: '#e6edf3', cursor: '#58a6ff',
							cursorAccent: '#0d1117', selectionBackground: '#264f78',
						},
					});
					term.open(host);
					w._term = term;

					var id = 'desk-' + (++seq);
					var ws = null, created = false, dead = false;
					var cw = measureChar(), chh = Math.round(13 * 1.32);
					var enc = new TextEncoder();

					function send(obj) {
						try {
							if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
						} catch (e) { /* 忽略 */ }
					}

					function fit() {
						var wpx = Math.max(80, host.clientWidth - 10);
						var hpx = Math.max(40, host.clientHeight - 10);
						var cols = Math.max(20, Math.floor(wpx / cw));
						var rows = Math.max(5, Math.floor(hpx / chh));
						if (cols !== term.cols || rows !== term.rows) {
							try { term.resize(cols, rows); } catch (e) { /* 忽略 */ }
							if (created) send({ type: 'pty.resize', id: id, cols: cols, rows: rows });
						}
					}

					var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
					try {
						ws = new WebSocket(proto + '//' + location.host + '/ws/pty');
					} catch (e) {
						term.write(T('\r\n无法连接 /ws/pty\r\n', '\r\nCannot connect to /ws/pty\r\n'));
						return;
					}
					ws.onmessage = function (ev) {
						var msg;
						try { msg = JSON.parse(ev.data); } catch (e) { return; }
						if (msg.type === 'hello') {
							var cols = Math.max(20, Math.floor((host.clientWidth - 10) / cw));
							var rows = Math.max(5, Math.floor((host.clientHeight - 10) / chh));
							send({ type: 'pty.create', id: id, cols: cols, rows: rows, term: 'xterm-256color' });
							return;
						}
						if (msg.id !== id) return;
						if (msg.type === 'pty.created') {
							created = true;
							fit();
							return;
						}
						if (msg.type === 'pty.output') {
							if (msg.data) term.write(unb64(msg.data));
							return;
						}
						if (msg.type === 'pty.exit') {
							created = false;
							term.write('\r\n' + T('[进程已退出]', '[process exited]') + '\r\n');
							return;
						}
						if (msg.type === 'pty.error') {
							term.write('\r\n' + (msg.message || T('pty 报错', 'pty error')) + '\r\n');
						}
					};
					ws.onclose = function () {
						if (!dead) term.write('\r\n' + T('[pty 通道已关闭]', '[pty channel closed]') + '\r\n');
					};
					ws.onerror = function () {
						if (!dead) term.write(T('\r\n无法连接 /ws/pty\r\n', '\r\nCannot connect to /ws/pty\r\n'));
					};
					term.onData(function (data) {
						if (!created) return;
						send({ type: 'pty.input', id: id, data: b64(enc.encode(data)) });
					});

					try {
						var ro = new ResizeObserver(function () { fit(); });
						ro.observe(host);
					} catch (e) { /* 老浏览器每次 resize 时再 fit */ }

					w.onResize = fit;
					w.onFocus = function () { try { term.focus(); } catch (e) { /* 忽略 */ } };
					w.onClose = function () {
						dead = true;
						send({ type: 'pty.close', id: id });
						try { ws.close(); } catch (e) { /* 忽略 */ }
						try { term.dispose(); } catch (e) { /* 忽略 */ }
					};
					setTimeout(fit, 60);
				},
			});
		});
	}

	function openAbout() {
		return openOrFocus('about', function () {
			return makeWindow({
				id: 'about',
				title: T('关于 RustCode 桌面', 'About RustCode Desktop'),
				icon: ICONS.about,
				w: 520,
				h: 420,
				mount: function (body) {
					var box = document.createElement('div');
					box.className = 'rcs-about';
					box.innerHTML =
						'<h1>RustCode-Server<span class="ver">桌面模式 v2.3</span></h1>' +
						'<div>' + T('这是 <code>start.sh --desktop</code> 启动的桌面面板：首页是这张桌面，IDE 作为窗口打开。',
							'Started with <code>start.sh --desktop</code>: this desktop is the home page and the IDE opens as a window.') + '</div>' +
						'<ul>' +
						'<li>' + T('底部面板：开始菜单、窗口任务、时钟 / 日期、全屏、重载', 'Bottom panel: start menu, window tasks, clock / date, fullscreen, reload') + '</li>' +
						'<li>' + T('窗口：拖标题栏移动、双击标题栏最大化、右下角拖拽缩放', 'Windows: drag the title bar, double-click it to maximize, drag the bottom-right corner to resize') + '</li>' +
						'<li>' + T('终端窗口走服务端 <code>/ws/pty</code>，跟 IDE 里的终端是同一套后端', 'The terminal window uses the server-side <code>/ws/pty</code>, same backend as the IDE terminal') + '</li>' +
						'<li>' + T('不加 <code>--desktop</code> 启动就是原来的首页（直接进 IDE）', 'Without <code>--desktop</code> the home page is the IDE as before') + '</li>' +
						'</ul>';
					body.appendChild(box);
				},
			});
		});
	}

	var APPS = [
		{ id: 'ide', icon: ICONS.ide, name: 'RustCode-Server IDE', desc: T('代码编辑器：资源管理器、终端、源代码管理', 'Code editor: explorer, terminal, source control'), open: openIde },
		{ id: 'term', icon: ICONS.term, name: T('终端', 'Terminal'), desc: T('服务端 shell（/ws/pty）', 'Server shell (/ws/pty)'), open: openTerminal },
		{ id: 'about', icon: ICONS.about, name: T('关于本机', 'About'), desc: T('桌面模式说明与版本', 'Desktop mode notes and version'), open: openAbout },
	];

	/* ---------------- 桌面图标 ---------------- */
	function renderDesktopIcons() {
		iconsEl.innerHTML = '';
		[APPS[0], APPS[1]].forEach(function (app) {
			var btn = document.createElement('button');
			btn.className = 'rcs-desk-ic';
			btn.type = 'button';
			btn.innerHTML = app.icon + '<span>' + app.name + '</span>';
			btn.addEventListener('click', function () {
				app.open();
			});
			iconsEl.appendChild(btn);
		});
	}

	/* ---------------- 开始菜单 ---------------- */
	var menuOpen = false;

	function renderStartMenu(filter) {
		var q = (filter || '').trim().toLowerCase();
		var html = '<input class="rcs-sm-search" spellcheck="false" placeholder="' + T('搜索应用…', 'Search apps…') + '">' +
			'<div class="rcs-sm-h">' + T('应用', 'APPLICATIONS') + '</div><div class="rcs-sm-apps"></div>' +
			'<div class="rcs-sm-h">' + T('快捷操作', 'QUICK ACTIONS') + '</div>' +
			'<div class="rcs-sm-grid">' +
			'  <button class="rcs-sm-tile" data-act="fullscreen">' + ICONS.fs + '<span>' + T('全屏切换', 'Toggle fullscreen') + '</span></button>' +
			'  <button class="rcs-sm-tile" data-act="reload">' + ICONS.reload + '<span>' + T('重新加载桌面', 'Reload desktop') + '</span></button>' +
			'</div>';
		menuEl.innerHTML = html;
		var input = menuEl.querySelector('.rcs-sm-search');
		var list = menuEl.querySelector('.rcs-sm-apps');
		function fill() {
			var kw = input.value.trim().toLowerCase();
			list.innerHTML = '';
			APPS.forEach(function (app) {
				if (kw && (app.name + ' ' + app.desc + ' ' + app.id).toLowerCase().indexOf(kw) < 0) return;
				var btn = document.createElement('button');
				btn.className = 'rcs-sm-app';
				btn.type = 'button';
				btn.innerHTML = app.icon + '<span><div class="nm">' + app.name + '</div><div class="ds">' + app.desc + '</div></span>';
				btn.addEventListener('click', function () {
					closeStartMenu();
					app.open();
				});
				list.appendChild(btn);
			});
			if (!list.children.length) {
				var none = document.createElement('div');
				none.style.cssText = 'padding:10px;color:#6b7785;font-size:12px';
				none.textContent = T('没有匹配的应用', 'No matching apps');
				list.appendChild(none);
			}
		}
		input.addEventListener('input', fill);
		fill();
		if (filter === undefined) setTimeout(function () { try { input.focus(); } catch (e) { /* 忽略 */ } }, 30);
		menuEl.querySelector('[data-act="fullscreen"]').addEventListener('click', function () {
			closeStartMenu();
			toggleFullscreen();
		});
		menuEl.querySelector('[data-act="reload"]').addEventListener('click', function () { location.reload(); });
	}

	function openStartMenu() {
		menuOpen = true;
		renderStartMenu();
		menuEl.classList.add('on');
		var st = document.getElementById('rcs-start');
		if (st) st.classList.add('on');
	}

	function closeStartMenu() {
		menuOpen = false;
		menuEl.classList.remove('on');
		var st = document.getElementById('rcs-start');
		if (st) st.classList.remove('on');
	}

	function toggleFullscreen() {
		try {
			if (!document.fullscreenElement) document.documentElement.requestFullscreen();
			else document.exitFullscreen();
		} catch (e) { /* 忽略 */ }
	}

	/* ---------------- 底部面板 ---------------- */
	var clockTimer = null;

	function renderPanel() {
		panelEl.innerHTML =
			'<button id="rcs-start" type="button" title="' + T('开始菜单', 'Start menu') + '">' + ICONS.start + '<span>' + T('开始', 'Start') + '</span></button>' +
			'<div class="rcs-tasks"></div>' +
			'<div class="rcs-tray">' +
			'  <button class="rcs-tray-btn" data-act="fullscreen" title="' + T('全屏切换', 'Toggle fullscreen') + '">' + ICONS.fs + '</button>' +
			'  <button class="rcs-tray-btn" data-act="reload" title="' + T('重新加载桌面', 'Reload desktop') + '">' + ICONS.reload + '</button>' +
			'  <div id="rcs-clock"><div class="t">--:--</div><div class="d"></div></div>' +
			'</div>';

		document.getElementById('rcs-start').addEventListener('click', function (ev) {
			ev.stopPropagation();
			if (menuOpen) closeStartMenu();
			else openStartMenu();
		});
		panelEl.querySelector('[data-act="fullscreen"]').addEventListener('click', toggleFullscreen);
		panelEl.querySelector('[data-act="reload"]').addEventListener('click', function () { location.reload(); });

		if (clockTimer) clearInterval(clockTimer);
		function tick() {
			var now = new Date();
			var hh = String(now.getHours()).padStart(2, '0');
			var mm = String(now.getMinutes()).padStart(2, '0');
			var t = document.querySelector('#rcs-clock .t');
			var d = document.querySelector('#rcs-clock .d');
			if (t) t.textContent = hh + ':' + mm;
			if (d) {
				try {
					d.textContent = new Intl.DateTimeFormat(isEn() ? 'en-US' : 'zh-CN', { month: 'short', day: 'numeric', weekday: 'short' }).format(now);
				} catch (e) {
					d.textContent = (now.getMonth() + 1) + '/' + now.getDate();
				}
			}
		}
		tick();
		clockTimer = setInterval(tick, 1000);
		renderTasks();
	}

	function renderTasks() {
		var box = panelEl.querySelector('.rcs-tasks');
		if (!box) return;
		box.innerHTML = '';
		order.forEach(function (id) {
			var w = wins[id];
			if (!w) return;
			var btn = document.createElement('button');
			btn.type = 'button';
			btn.className = 'rcs-task' + (activeId === id && !w.minimized ? ' active' : '');
			btn.title = w.title;
			btn.innerHTML = w.icon + '<span class="tx"></span>';
			btn.querySelector('.tx').textContent = w.title;
			btn.addEventListener('click', function () {
				if (w.minimized) {
					focusWin(id);
				} else if (activeId === id) {
					minimizeWin(id);
				} else {
					focusWin(id);
				}
			});
			box.appendChild(btn);
		});
	}

	/* ---------------- 全局事件 ---------------- */
	document.addEventListener('pointerdown', function (ev) {
		if (!menuOpen) return;
		if (menuEl.contains(ev.target)) return;
		var st = document.getElementById('rcs-start');
		if (st && st.contains(ev.target)) return;
		closeStartMenu();
	}, true);
	document.addEventListener('keydown', function (ev) {
		if (ev.key === 'Escape' && menuOpen) closeStartMenu();
	});
	window.addEventListener('resize', function () {
		var b = bounds();
		Object.keys(wins).forEach(function (id) {
			var w = wins[id];
			if (w.maximized) {
				w.el.style.height = b.h + 'px';
			} else if (w.el.offsetLeft > b.w - 100) {
				w.el.style.left = Math.max(6, b.w - w.el.offsetWidth - 8) + 'px';
			}
			if (w.onResize) {
				try { w.onResize(); } catch (e) { /* 忽略 */ }
			}
		});
	});

	/* ---------------- 启动 ---------------- */
	window.RCSDesktop = {
		openIde: openIde,
		openTerminal: openTerminal,
		openAbout: openAbout,
		focus: focusWin,
		close: closeWin,
		wins: wins,
	};

	renderDesktopIcons();
	renderPanel();
	openIde();
	if (bootEl) {
		setTimeout(function () {
			bootEl.classList.add('gone');
			setTimeout(function () { if (bootEl.parentNode) bootEl.parentNode.removeChild(bootEl); }, 450);
		}, 320);
	}
})();
