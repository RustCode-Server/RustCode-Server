/*
 * RustCode-Server :: rustcode-run.js
 *
 * 编辑器标题栏里的「运行」按钮：按当前文件的扩展名自动挑编译器/解释器，
 * 编译并运行，输出直接盖在编辑器区域上（原编辑框的位置）；图形程序在虚拟屏里跑，
 * 按键区抓画面回显，鼠标/手指点画面就是点那个窗口。
 *
 * 落点：编辑器标题栏右侧（原生 .editor-actions 工具栏），不另造浮动面板；
 * 面板只在编辑器区域内钺开，样式全部走 VS Code 主题变量。
 *
 * 数据：/api/run/*（由 Rust 侧反代到 Go 的运行后端）。
 */
(function () {
	'use strict';
	if (window.__rcsRunInstalled) return;
	window.__rcsRunInstalled = true;

	/* ---------------- 文案（跟界面语言走，其它语言回退英文） ---------------- */

	var T = {
		zh: {
			run: '运行', rerun: '重新运行', stop: '停止', close: '关闭', clear: '清空',
			swGui: '图形界面', swTerm: '终端输出', pick: '选择文件', running: '运行中',
			building: '编译中', done: '已结束', failed: '失败', unsupported: '这个类型跑不了',
			notReady: '工具缺失', noFile: '请先打开一个文件', noTool: '本机没有',
			pickTitle: '选一个要运行的文件', up: '上一级', empty: '这个目录是空的',
			search: '搜索同名文件', candidates: '找到多个同名文件', stdin: '发送给程序的输入（回车发送）',
			guiHint: '画面来自虚拟屏，点这里就是点那个窗口', frameErr: '抓不到画面',
			owner: '文件', lang: '语言', cmd: '命令', notice: '只留下最后 4MB 输出',
			inputHere: '在这里打字，回车发送给窗口'
		},
		hant: {
			run: '執行', rerun: '重新執行', stop: '停止', close: '關閉', clear: '清空',
			swGui: '圖形介面', swTerm: '終端輸出', pick: '選擇檔案', running: '執行中',
			building: '編譯中', done: '已結束', failed: '失敗', unsupported: '這個類型跑不了',
			notReady: '工具缺失', noFile: '請先開啟一個檔案', noTool: '本機沒有',
			pickTitle: '選一個要執行的檔案', up: '上一層', empty: '這個目錄是空的',
			search: '搜尋同名檔案', candidates: '找到多個同名檔案', stdin: '傳送給程式的輸入（Enter 送出）',
			guiHint: '畫面來自虛擬螢幕，點這裡就是點那個視窗', frameErr: '抓不到畫面',
			owner: '檔案', lang: '語言', cmd: '命令', notice: '只留下最後 4MB 輸出',
			inputHere: '在這裡打字，Enter 傳給視窗'
		},
		en: {
			run: 'Run', rerun: 'Run Again', stop: 'Stop', close: 'Close', clear: 'Clear',
			swGui: 'GUI', swTerm: 'Terminal', pick: 'Pick File', running: 'Running',
			building: 'Building', done: 'Finished', failed: 'Failed', unsupported: 'Unsupported type',
			notReady: 'Tool missing', noFile: 'Open a file first', noTool: 'not installed',
			pickTitle: 'Pick a file to run', up: 'Up', empty: 'Empty directory',
			search: 'Search by file name', candidates: 'Several files with that name', stdin: 'Send input to the program (Enter)',
			guiHint: 'This is the virtual screen — clicks go to the window', frameErr: 'Frame grab failed',
			owner: 'File', lang: 'Language', cmd: 'Command', notice: 'Only the last 4 MB is kept',
			inputHere: 'Type here, Enter sends it to the window'
		}
	};

// 后端提示文案也按界面语言出，所以每个请求都带上 lang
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

	var st = {
		open: false,
		file: '',
		lang: '',
		phase: 'idle',
		id: '',
		mode: (function () {
			try {
				var m = localStorage.getItem('rcs.run.mode');
				return m === 'gui' ? 'gui' : 'term';
			} catch (e) { return 'term'; }
		})(),
		off: 0,
		poll: 0,
		frame: 0,
		gui: null,
		pickerDir: '',
		text: '',
		softKeys: ['Esc', 'Tab', 'Enter', 'Backspace', '←', '↑', '↓', '→']
	};

	var rootEl = null, canvas = null, outEl = null, frameImg = null;

	/* ---------------- 工具 ---------------- */

	function el(tag, cls, html) {
		var n = document.createElement(tag);
		if (cls) n.className = cls;
		if (html != null) n.innerHTML = html;
		return n;
	}

	function esc(s) {
		return String(s).replace(/[&<>\"]/g, function (c) {
			return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
		});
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
				return r.text().then(function (t) {
					throw new Error(t.slice(0, 120));
				});
			}
			return r.json().then(function (j) {
				if (!r.ok || j.ok === false) throw new Error(j.message || 'HTTP ' + r.status);
				return j;
			});
		});
	}

	/* ---------------- ANSI → HTML ---------------- */

	var FG = ['#000000', '#cd3131', '#0dbc79', '#e5e510', '#2472c8', '#bc3fbc', '#11a8cd', '#e5e5e5',
		'#666666', '#f14c4c', '#23d18b', '#f5f543', '#3b8eea', '#d670d6', '#29b8db', '#ffffff'];

	function ansiToHtml(text) {
		var out = '', open = 0;
		var re = /\x1b\[([0-9;]*)m|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[A-Za-z]|[\x00-\x08\x0b\x0c\x0e-\x1f]/g;
		var last = 0, m;
		function push(s) {
			if (!s) return;
			out += esc(s).replace(/\r/g, '');
		}
		while ((m = re.exec(text)) !== null) {
			push(text.slice(last, m.index));
			last = m.index + m[0].length;
			if (m[1] != null) {
				var codes = m[1].split(';').map(function (x) { return parseInt(x || '0', 10); });
				for (var k = 0; k < codes.length; k++) {
					var c = codes[k];
					if (c === 0) { while (open > 0) { out += '</span>'; open--; } }
					else if (c === 1) { out += '<span style="font-weight:600">'; open++; }
					else if (c >= 30 && c <= 37) { out += '<span style="color:' + FG[c - 30] + '">'; open++; }
					else if (c >= 90 && c <= 97) { out += '<span style="color:' + FG[c - 90 + 8] + '">'; open++; }
				}
			}
		}
		push(text.slice(last));
		while (open > 0) { out += '</span>'; open--; }
		return out;
	}

	function appendOut(s) {
		if (!outEl || !s) return;
		st.text += s;
		if (st.text.length > 400000) st.text = st.text.slice(-300000);
		var box = outEl.querySelector('.rcs-run-out-lines');
		if (!box) return;
		var nearBottom = outEl.scrollTop + outEl.clientHeight >= outEl.scrollHeight - 40;
		box.innerHTML = ansiToHtml(st.text);
		if (nearBottom) outEl.scrollTop = outEl.scrollHeight;
	}

	/* ---------------- 当前文件 ---------------- */

	function activeTabName() {
		var tab = document.querySelector('.tabs-container .tab.active');
		if (!tab) return '';
		var n = tab.getAttribute('data-resource-name') || '';
		if (!n || n === 'vscode_getting_started_page' || n === 'workbench.welcomePage' ||
			n === 'settings' || n === 'welcome') return '';
		return n;
	}

	function editorHost() {
		return document.querySelector('.editor-group-container.active') ||
			document.querySelector('.editor-group-container');
	}

	/* ---------------- 面板 ---------------- */

	function buildPanel() {
		var t = txt();
		var host = editorHost();
		if (!host) return null;
		var old = document.getElementById('rcs-run');
		if (old) old.remove();

		var wrap = el('div');
		wrap.id = 'rcs-run';
		wrap.innerHTML =
			'<div class="rcs-run-head">' +
			'  <span class="rcs-run-title codicon codicon-play"></span>' +
			'  <span class="rcs-run-titletext">' + esc(t.run) + '</span>' +
			'  <span class="rcs-run-lang"></span>' +
			'  <span class="rcs-run-file" title=""></span>' +
			'  <span class="rcs-run-spacer"></span>' +
			'  <button class="rcs-run-btn" data-act="rerun" title="">' +
			'    <span class="codicon codicon-play"></span><span class="rcs-run-btn-t"></span></button>' +
			'  <button class="rcs-run-btn" data-act="stop"><span class="codicon codicon-debug-stop"></span></button>' +
			'  <button class="rcs-run-btn" data-act="mode"><span class="codicon codicon-device-desktop"></span><span class="rcs-run-btn-t"></span></button>' +
			'  <button class="rcs-run-btn" data-act="clear"><span class="codicon codicon-clear-all"></span></button>' +
			'  <button class="rcs-run-btn" data-act="close"><span class="codicon codicon-close"></span></button>' +
			'</div>' +
			'<div class="rcs-run-body">' +
			'  <div class="rcs-run-term">' +
			'    <div class="rcs-run-out"><div class="rcs-run-out-lines"></div></div>' +
			'    <div class="rcs-run-stdin"><input class="rcs-run-input" type="text" /></div>' +
			'  </div>' +
			'  <div class="rcs-run-screen">' +
			'    <div class="rcs-run-screen-bar"><span class="codicon codicon-device-desktop"></span><span class="rcs-run-screen-tip"></span></div>' +
			'    <div class="rcs-run-screen-wrap"><img class="rcs-run-frame" alt="" /></div>' +
			'    <div class="rcs-run-keys"></div>' +
			'    <input class="rcs-run-keypad" type="text" autocomplete="off" spellcheck="false" />' +
			'  </div>' +
			'</div>';

		host.appendChild(wrap);
		rootEl = wrap;
		outEl = wrap.querySelector('.rcs-run-out');
		canvas = wrap.querySelector('.rcs-run-screen');
		frameImg = wrap.querySelector('.rcs-run-frame');

		wrap.querySelector('.rcs-run-btn[data-act="rerun"] .rcs-run-btn-t').textContent = t.rerun;
		wrap.querySelector('.rcs-run-btn[data-act="stop"]').title = t.stop;
		wrap.querySelector('.rcs-run-btn[data-act="clear"]').title = t.clear;
		wrap.querySelector('.rcs-run-btn[data-act="close"]').title = t.close;
		wrap.querySelector('.rcs-run-btn[data-act="mode"]').title = t.swGui;
		wrap.querySelector('.rcs-run-screen-tip').textContent = t.guiHint;
		wrap.querySelector('.rcs-run-input').placeholder = t.stdin;
		wrap.querySelector('.rcs-run-keypad').placeholder = t.inputHere;

		var keys = wrap.querySelector('.rcs-run-keys');
		st.softKeys.forEach(function (k) {
			var b = el('button', 'rcs-run-key', esc(k));
			b.setAttribute('data-key', k);
			keys.appendChild(b);
		});

		wrap.querySelector('.rcs-run-file').addEventListener('click', function () {
			openPicker(st.file ? dirOf(st.file) : '');
		});

		wrap.addEventListener('click', function (e) {
			var b = e.target.closest('[data-act]');
			if (b) {
				var act = b.getAttribute('data-act');
				if (act === 'close') closePanel();
				else if (act === 'stop') stopRun();
				else if (act === 'clear') { st.text = ''; if (outEl) outEl.querySelector('.rcs-run-out-lines').textContent = ''; }
				else if (act === 'rerun') startRun(true);
				else if (act === 'mode') {
					st.mode = st.mode === 'gui' ? 'term' : 'gui';
					try { localStorage.setItem('rcs.run.mode', st.mode); } catch (e) { }
					updateModeUi();
					startRun(true);
				}
				return;
			}
			var k = e.target.closest('[data-key]');
			if (k) {
				var key = k.getAttribute('data-key');
				var map = { 'Esc': 'Escape', 'Tab': 'Tab', 'Enter': 'Return', 'Backspace': 'BackSpace', '←': 'Left', '↑': 'Up', '↓': 'Down', '→': 'Right' };
				sendInput({ type: 'key', key: map[key] || key });
			}
		});

		var inp = wrap.querySelector('.rcs-run-input');
		inp.addEventListener('keydown', function (e) {
			if (e.key === 'Enter') {
				sendInput({ type: 'text', text: inp.value + '\n' });
				inp.value = '';
				e.preventDefault();
			}
		});

		frameImg.addEventListener('pointerdown', function (e) {
			e.preventDefault();
			var p = mapPoint(e);
			sendInput({ type: 'down', x: p.x, y: p.y, button: e.button === 2 ? 3 : 1 });
			frameImg.setPointerCapture(e.pointerId);
		});
		frameImg.addEventListener('pointerup', function (e) {
			var p = mapPoint(e);
			sendInput({ type: 'up', x: p.x, y: p.y, button: e.button === 2 ? 3 : 1 });
		});
		var moveT = 0;
		frameImg.addEventListener('pointermove', function (e) {
			if (e.buttons === 0) return;
			var now = Date.now();
			if (now - moveT < 40) return;
			moveT = now;
			var p = mapPoint(e);
			sendInput({ type: 'move', x: p.x, y: p.y });
		});
		frameImg.addEventListener('contextmenu', function (e) { e.preventDefault(); });
		frameImg.addEventListener('wheel', function (e) {
			e.preventDefault();
			sendInput({ type: 'wheel', dir: e.deltaY < 0 ? 'up' : 'down', n: 1 });
		});

		var pad = wrap.querySelector('.rcs-run-keypad');
		pad.addEventListener('keydown', function (e) {
			if (e.key === 'Enter') { sendInput({ type: 'key', key: 'Return' }); pad.value = ''; e.preventDefault(); return; }
			if (e.key === 'BackSpace') { sendInput({ type: 'key', key: 'BackSpace' }); pad.value = ''; e.preventDefault(); return; }
			if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
				sendInput({ type: 'text', text: e.key });
				pad.value = '';
				e.preventDefault();
			}
		});
		frameImg.addEventListener('dblclick', function () { pad.focus(); });

		wrap.classList.toggle('rcs-senior', isSenior());
		updateModeUi();
		layoutPanel();
		return wrap;
	}

	// 面板从标签欄下面开始，标题欄上的运行按钮保持可见
	function layoutPanel() {
		if (!rootEl) return;
		var host = editorHost();
		if (!host) return;
		var tabs = host.querySelector('.tabs-and-actions-container');
		var h = tabs ? Math.round(tabs.getBoundingClientRect().height) : 35;
		rootEl.style.top = Math.max(0, h) + 'px';
	}

	function mapPoint(e) {
		var r = frameImg.getBoundingClientRect();
		var gw = (st.gui && st.gui.width) || 1280;
		var gh = (st.gui && st.gui.height) || 800;
		var x = Math.round((e.clientX - r.left) / Math.max(1, r.width) * gw);
		var y = Math.round((e.clientY - r.top) / Math.max(1, r.height) * gh);
		return { x: Math.max(0, Math.min(gw - 1, x)), y: Math.max(0, Math.min(gh - 1, y)) };
	}

	function updateModeUi() {
		if (!rootEl) return;
		var t = txt();
		var term = rootEl.querySelector('.rcs-run-term');
		var scr = rootEl.querySelector('.rcs-run-screen');
		var gui = st.mode === 'gui';
		term.style.display = gui ? 'none' : '';
		scr.style.display = gui ? 'flex' : 'none';
		var bt = rootEl.querySelector('.rcs-run-btn[data-act="mode"] .rcs-run-btn-t');
		if (bt) bt.textContent = gui ? t.swTerm : t.swGui;
	}

	function setHead() {
		if (!rootEl) return;
		updateModeUi();
		var t = txt();
		rootEl.querySelector('.rcs-run-file').textContent = st.file || t.noFile;
		rootEl.querySelector('.rcs-run-file').title = st.file || '';
		var lg = rootEl.querySelector('.rcs-run-lang');
		lg.textContent = st.lang || '';
		lg.style.display = st.lang ? '' : 'none';
		var badge = rootEl.querySelector('.rcs-run-titletext');
		var ph = { idle: t.run, building: t.building, running: t.running, done: t.done, failed: t.failed, stopped: t.stop };
		badge.textContent = ph[st.phase] || t.run;
		rootEl.classList.toggle('rcs-run-busy', st.phase === 'building' || st.phase === 'running');
	}

	function openPanel() {
		if (!rootEl) buildPanel();
		st.open = true;
	}

	function closePanel() {
		st.open = false;
		stopPolling();
		stopFrame();
		if (st.id) stopRun(true);
		if (rootEl) { rootEl.remove(); rootEl = null; outEl = null; canvas = null; frameImg = null; }
	}

	function dirOf(p) {
		var i = String(p).lastIndexOf('/');
		return i > 0 ? p.slice(0, i) : '';
	}

	/* ---------------- 运行 ---------------- */

	function startRun(force) {
		if (!st.file) { openPicker(''); return; }
		if (!force && (st.phase === 'building' || st.phase === 'running')) return;
		stopPolling();
		stopFrame();
		st.phase = 'building';
		st.off = 0;
		setHead();
		appendOut('\n' + '──── ' + new Date().toLocaleTimeString() + ' ────\n');
		api('start', { file: st.file, mode: st.mode }).then(function (r) {
			st.id = r.id;
			st.lang = r.lang || st.lang;
			st.phase = 'running';
			setHead();
			pollLoop();
			if (st.mode === 'gui') frameLoop();
		}).catch(function (e) {
			st.phase = 'failed';
			setHead();
			appendOut('\n' + String(e.message || e) + '\n');
			if (outEl) outEl.scrollTop = outEl.scrollHeight;
		});
	}

	function pollLoop() {
		stopPolling();
		var id = st.id;
		function tick() {
			api('poll', { id: id, off: st.off }).then(function (r) {
				if (r.out) appendOut(r.out);
				if (typeof r.off === 'number') st.off = r.off;
				if (r.gui) {
					st.gui = r.gui;
					if (st.mode === 'gui' && !st.frame) frameLoop();
				}
				if (r.phase) { st.phase = r.phase; setHead(); }
				if (r.dropped && rootEl) {
					var n = rootEl.querySelector('.rcs-run-notice');
					if (!n) {
						n = el('div', 'rcs-run-notice', esc(txt().notice));
						rootEl.querySelector('.rcs-run-out').appendChild(n);
					}
				}
				if (!r.alive) {
					stopPolling();
					stopFrame();
					return;
				}
				st.poll = setTimeout(tick, 220);
			}).catch(function () {
				stopPolling();
				stopFrame();
				st.phase = 'done';
				setHead();
			});
		}
		tick();
	}

	function stopPolling() {
		if (st.poll) { clearTimeout(st.poll); st.poll = 0; }
	}

	function stopRun(silent) {
		var id = st.id;
		st.id = '';
		stopPolling();
		stopFrame();
		if (!id) return;
		api('stop', { id: id }).catch(function () { });
		if (!silent) { st.phase = 'stopped'; setHead(); }
	}

	function frameLoop() {
		stopFrame();
		if (!frameImg) return;
		var id = st.id;
		frameImg.onload = function () {
			if (frameImg.naturalWidth && st.gui) {
				st.gui.width = frameImg.naturalWidth;
				st.gui.height = frameImg.naturalHeight;
			}
			st.frame = setTimeout(tick, 320);
		};
		frameImg.onerror = function () {
			st.frame = setTimeout(tick, 1500);
		};
		function tick() {
			if (!st.id || st.id !== id || st.mode !== 'gui') return;
			frameImg.src = '/api/run/frame?id=' + encodeURIComponent(id) + '&t=' + Date.now();
		}
		tick();
	}

	function stopFrame() {
		if (st.frame) { clearTimeout(st.frame); st.frame = 0; }
	}

	function sendInput(o) {
		if (!st.id) return;
		var p = { id: st.id };
		Object.keys(o).forEach(function (k) { p[k] = o[k]; });
		api('input', p).catch(function () { });
	}

	/* ---------------- 文件选择 ---------------- */

	function openPicker(dir) {
		var t = txt();
		var old = document.getElementById('rcs-pick');
		if (old) old.remove();
		var host = editorHost();
		if (!host) return;

		var box = el('div');
		box.id = 'rcs-pick';
		box.innerHTML =
			'<div class="rcs-pick-head">' +
			'  <span class="codicon codicon-files"></span>' +
			'  <span class="rcs-pick-title">' + esc(t.pickTitle) + '</span>' +
			'  <span class="rcs-pick-spacer"></span>' +
			'  <button class="rcs-run-btn" data-act="close"><span class="codicon codicon-close"></span></button>' +
			'</div>' +
			'<div class="rcs-pick-path"><button class="rcs-run-btn" data-act="up" title="' + esc(t.up) + '">' +
			'<span class="codicon codicon-arrow-up"></span></button><span class="rcs-pick-cwd"></span></div>' +
			'<div class="rcs-pick-list"></div>';
		host.appendChild(box);

		var list = box.querySelector('.rcs-pick-list');
		var cwdEl = box.querySelector('.rcs-pick-cwd');

		box.addEventListener('click', function (e) {
			var b = e.target.closest('[data-act]');
			if (!b) {
				var row = e.target.closest('.rcs-pick-row');
				if (row) {
					var p = row.getAttribute('data-path');
					var isDir = row.getAttribute('data-dir') === '1';
					if (isDir) loadDir(p);
					else { chooseFile(p); }
				}
				return;
			}
			var act = b.getAttribute('data-act');
			if (act === 'close') { box.remove(); return; }
			if (act === 'up') {
				var cur = box.getAttribute('data-cur') || '';
				var parent = dirOf(cur);
				loadDir(parent);
			}
		});

		function loadDir(d) {
			api('list', { dir: d || '' }).then(function (r) {
				box.setAttribute('data-cur', r.dir);
				cwdEl.textContent = r.dir;
				list.innerHTML = '';
				if (!r.entries || !r.entries.length) {
					list.appendChild(el('div', 'rcs-pick-empty', esc(t.empty)));
					return;
				}
				r.entries.forEach(function (f) {
					var row = el('div', 'rcs-pick-row');
					row.setAttribute('data-path', f.path);
					row.setAttribute('data-dir', f.dir ? '1' : '0');
					var icon = f.dir ? 'codicon-folder' : 'codicon-file';
					row.innerHTML = '<span class="codicon ' + icon + '"></span><span class="rcs-pick-name">' + esc(f.name) + '</span>' +
						'<span class="rcs-pick-meta">' + esc(f.lang || (f.dir ? '' : byteSize(f.size))) + '</span>';
					if (!f.dir && !f.lang) row.classList.add('rcs-pick-dim');
					list.appendChild(row);
				});
			}).catch(function (e) {
				list.innerHTML = '<div class="rcs-pick-empty">' + esc(e.message || e) + '</div>';
			});
		}

		loadDir(dir);
	}

	function byteSize(n) {
		if (!n) return '0 B';
		if (n < 1024) return n + ' B';
		if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
		return (n / 1048576).toFixed(1) + ' MB';
	}

	function chooseFile(p) {
		var box = document.getElementById('rcs-pick');
		if (box) box.remove();
		st.file = p;
		st.lang = '';
		openPanel();
		setHead();
		// 先问后端这个文件怎么跑
		api('lang', { file: p }).then(function (r) {
			if (!r.supported) {
				st.phase = 'failed';
				st.lang = '';
				setHead();
				appendOut('\n' + txt().unsupported + '：' + (r.message || ''));
				return;
			}
			st.lang = r.lang;
			setHead();
			if (!r.ready) {
				st.phase = 'failed';
				setHead();
				appendOut('\n' + txt().notReady + '（' + txt().noTool + ' ' + (r.need || []).join(' / ') + '）');
				return;
			}
			startRun(true);
		}).catch(function (e) {
			appendOut('\n' + String(e.message || e));
		});
	}

	/* ---------------- 标题欄按钮 ---------------- */

	function injectButtons() {
		var t = txt();
		var bars = document.querySelectorAll('#workbench\\.parts\\.editor .editor-actions .actions-container');
		for (var i = 0; i < bars.length; i++) {
			var bar = bars[i];
			if (bar.querySelector('.rcs-run-action')) continue;
			var li = el('li', 'action-item rcs-run-action');
			li.setAttribute('role', 'presentation');
			li.innerHTML = '<a class="action-label codicon codicon-play" role="button" tabindex="0"></a>';
			var a = li.querySelector('a');
			a.setAttribute('aria-label', t.run);
			a.title = t.run + ' (Ctrl+F5)';
			a.addEventListener('click', function (e) {
				e.preventDefault();
				e.stopPropagation();
				runFromTab();
			});
			bar.insertBefore(li, bar.firstChild);
		}
	}

	function runFromTab() {
		var name = activeTabName();
		if (!name) {
			openPicker(st.file ? dirOf(st.file) : '');
			return;
		}
		if (st.file && st.file.split('/').pop() === name) {
			openPanel();
			startRun(true);
			return;
		}
		// tab 只给文件名，让后端在工作区里找
		api('resolve', { name: name }).then(function (r) {
			var cands = r.candidates || [];
			if (!cands.length) {
				openPicker('');
				return;
			}
			if (cands.length === 1) {
				chooseFile(cands[0].path);
				return;
			}
			showCandidates(cands);
		}).catch(function () { openPicker(''); });
	}

	function showCandidates(cands) {
		var t = txt();
		var host = editorHost();
		if (!host) return;
		var box = el('div');
		box.id = 'rcs-pick';
		box.innerHTML = '<div class="rcs-pick-head"><span class="codicon codicon-search"></span><span class="rcs-pick-title">' +
			esc(t.candidates) + '</span><span class="rcs-pick-spacer"></span>' +
			'<button class="rcs-run-btn" data-act="close"><span class="codicon codicon-close"></span></button></div>' +
			'<div class="rcs-pick-list"></div>';
		host.appendChild(box);
		var list = box.querySelector('.rcs-pick-list');
		cands.forEach(function (c) {
			var row = el('div', 'rcs-pick-row');
			row.setAttribute('data-path', c.path);
			row.innerHTML = '<span class="codicon codicon-file"></span><span class="rcs-pick-name">' + esc(c.path) + '</span>' +
				'<span class="rcs-pick-meta">' + esc(c.lang || '') + '</span>';
			list.appendChild(row);
		});
		box.addEventListener('click', function (e) {
			if (e.target.closest('[data-act="close"]')) { box.remove(); return; }
			var row = e.target.closest('.rcs-pick-row');
			if (row) chooseFile(row.getAttribute('data-path'));
		});
	}

	/* ---------------- 样式 ---------------- */

	function injectStyle() {
		var css = [
			'#workbench\\.parts\\.editor .rcs-run-action .action-label{color:var(--vscode-icon-foreground,#ccc)}',
			'#rcs-run,#rcs-pick{position:absolute;left:0;right:0;bottom:0;top:35px;z-index:60;display:flex;flex-direction:column;',
			'background:var(--vscode-editor-background,#1e1e1e);color:var(--vscode-editor-foreground,#ccc);',
			'font-size:12px;box-shadow:inset 0 0 0 1px var(--vscode-editorGroup-border,rgba(128,128,128,.35))}',
			'.rcs-run-head,.rcs-pick-head{display:flex;align-items:center;gap:6px;height:32px;padding:0 8px;flex:0 0 auto;',
			'border-bottom:1px solid var(--vscode-editorGroup-border,rgba(128,128,128,.35));',
			'background:var(--vscode-editorGroupHeader-tabsBackground,#2d2d2d)}',
			'.rcs-run-titletext,.rcs-run-btn-t{display:none}',
			'#rcs-run.rcs-senior .rcs-run-titletext,#rcs-run.rcs-senior .rcs-run-btn-t{display:inline}',
			'.rcs-run-titletext{font-weight:600;white-space:nowrap}',
			'.rcs-run-lang{padding:1px 6px;border-radius:4px;font-size:11px;',
			'background:var(--vscode-badge-background,#4d4d4d);color:var(--vscode-badge-foreground,#fff)}',
			'.rcs-run-file{opacity:.75;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:52%;cursor:pointer;',
			'text-decoration:underline dotted}',
			'.rcs-run-spacer,.rcs-pick-spacer{flex:1 1 auto}',
			'.rcs-run-btn{display:inline-flex;align-items:center;gap:4px;height:22px;padding:0 6px;border:none;border-radius:4px;',
			'background:transparent;color:var(--vscode-icon-foreground,#ccc);cursor:pointer;font-size:11px;',
			'font-family:var(--vscode-font-family,sans-serif)}',
			'.rcs-run-btn:hover{background:var(--vscode-toolbar-hoverBackground,rgba(90,93,94,.31))}',
			'.rcs-run-body{flex:1 1 auto;position:relative;overflow:hidden;display:flex}',
			'.rcs-run-term{position:absolute;inset:0;display:flex;flex-direction:column}',
			'.rcs-run-out{flex:1 1 auto;overflow:auto;padding:8px 10px;font-family:var(--vscode-editor-font-family,monospace);',
			'font-size:var(--vscode-editor-font-size,12px);line-height:1.45;white-space:pre-wrap;word-break:break-word}',
			'.rcs-run-out-lines code{font:inherit}',
			'.rcs-run-notice{position:sticky;top:0;font-size:11px;opacity:.8;padding:2px 4px}',
			'.rcs-run-stdin{border-top:1px solid var(--vscode-editorGroup-border,rgba(128,128,128,.35));padding:4px 8px;flex:0 0 auto}',
			'.rcs-run-input{width:100%;box-sizing:border-box;background:var(--vscode-input-background,#313131);',
			'color:var(--vscode-input-foreground,#ccc);border:1px solid var(--vscode-input-border,transparent);',
			'border-radius:2px;padding:4px 6px;font-family:var(--vscode-editor-font-family,monospace);outline:none}',
			'.rcs-run-screen{position:absolute;inset:0;display:none;flex-direction:column}',
			'.rcs-run-screen-bar{display:flex;align-items:center;gap:6px;padding:2px 8px;font-size:11px;opacity:.8;',
			'background:var(--vscode-editorGroupHeader-tabsBackground,#2d2d2d);flex:0 0 auto}',
			'.rcs-run-screen-wrap{flex:1 1 auto;display:flex;align-items:center;justify-content:center;overflow:hidden;',
			'background:var(--vscode-editor-background,#1e1e1e)}',
			'.rcs-run-frame{max-width:100%;max-height:100%;object-fit:contain;image-rendering:auto;cursor:default;touch-action:none;',
			'display:block}',
			'.rcs-run-keys{flex:0 0 auto;display:flex;flex-wrap:wrap;gap:6px;padding:6px 8px;',
			'border-top:1px solid var(--vscode-editorGroup-border,rgba(128,128,128,.35))}',
			'.rcs-run-key{min-width:46px;height:30px;padding:0 10px;border-radius:6px;font-size:12px;',
			'background:var(--vscode-button-secondaryBackground,#3a3d41);color:var(--vscode-button-secondaryForeground,#ccc);',
			'border:1px solid var(--vscode-editorGroup-border,rgba(128,128,128,.35));cursor:pointer}',
			'.rcs-run-key:active{background:var(--vscode-button-background,#0e639c)}',
			'.rcs-run-keypad{position:absolute;left:-9999px;width:1px;height:1px;opacity:0}',
			'.rcs-run-busy .rcs-run-title{animation:rcs-run-blink 1s infinite}',
			'@keyframes rcs-run-blink{50%{opacity:.35}}',
			'.rcs-pick-path{display:flex;align-items:center;gap:6px;padding:4px 8px;font-size:11px;opacity:.85;',
			'border-bottom:1px solid var(--vscode-editorGroup-border,rgba(128,128,128,.35))}',
			'.rcs-pick-cwd{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
			'.rcs-pick-list{flex:1 1 auto;overflow:auto;padding:4px 0}',
			'.rcs-pick-row{display:flex;align-items:center;gap:8px;padding:5px 10px;cursor:pointer}',
			'.rcs-pick-row:hover{background:var(--vscode-list-hoverBackground,rgba(90,93,94,.25))}',
			'.rcs-pick-name{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
			'.rcs-pick-meta{font-size:10px;opacity:.6}',
			'.rcs-pick-dim .rcs-pick-name{opacity:.55}',
			'.rcs-pick-empty{padding:12px;opacity:.7}',
			'@media (max-width:760px){',
			'.rcs-run-lang{display:none}',
			'.rcs-run-file{max-width:30%}',
			'.rcs-run-head,.rcs-pick-head{height:34px;gap:4px}',
			'.rcs-run-keys{flex-wrap:nowrap;gap:4px;overflow-x:auto;-webkit-overflow-scrolling:touch;padding:6px 4px}',
			'.rcs-run-key{flex:0 0 auto;min-width:42px;height:34px;padding:0 6px;font-size:11px}',
			'.rcs-run-out{font-size:12px;padding:6px 8px}',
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
		var mo = new MutationObserver(function () { injectButtons(); });
		mo.observe(document.body, { childList: true, subtree: true });
		window.addEventListener('resize', layoutPanel);
		window.addEventListener('rcs:senior', function () {
			if (rootEl) rootEl.classList.toggle('rcs-senior', isSenior());
		});

		// Ctrl+F5：跟原版一致的运行快捷键
		document.addEventListener('keydown', function (e) {
			if (e.ctrlKey && e.key === 'F5') {
				e.preventDefault();
				runFromTab();
			} else if (e.key === 'Escape' && st.open && st.mode === 'gui' && !st.id) {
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
