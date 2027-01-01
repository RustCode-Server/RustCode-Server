/*
 * RustCode-Server :: rustcode-vcs-api.js
 *
 * 把「克隆仓库」这一步从本机命令改成走内置后端（go-git / HTTP-DAV SVN），
 * 于是远端地址填上就能用，不需要这台机器装 git 或 svn。
 *
 * 做法是最小侵入：在捕获阶段拦掉版本面板里 data-act="clone" 的点击，
 * 调 /api/vcs/*，再用面板自带的提示行显示结果；不重写原面板结构。
 */
(function () {
	'use strict';
	if (window.__rcsVcsApiLoaded) return;
	window.__rcsVcsApiLoaded = true;

	function clonePanel(el) {
		return el && el.closest ? el.closest('[data-box="clone"]') : null;
	}

	// 原面板那句话还写着「在本机执行 git clone / svn checkout」，现在根本不是本机命令，改成真实说法。
	// 三种文案跟界面语言走：简体中文原文、繁体中文、英文（其他语言先回退英文）。
	var HINT_TEXT = {
		zh: '由内置引擎直接克隆（go-git / HTTP-DAV），不依赖本机装没装 git、svn。',
		hant: '由內置引擎直接克隆（go-git / HTTP-DAV），不依賴本機裝沒裝 git、svn。',
		en: 'Clones with the built-in engine (go-git / HTTP-DAV). No local git or svn needed.'
	};
	function hintText() {
		var L = window.RCSLang;
		if (L && L.hant) return HINT_TEXT.hant;
		if (L && L.zh) return HINT_TEXT.zh;
		return HINT_TEXT.en;
	}
	function fixHint() {
		var rows = document.querySelectorAll('[data-box="clone"] .rcs-hint');
		for (var i = 0; i < rows.length; i++) {
			var t = rows[i].textContent || '';
			if (t.indexOf('在本机执行') >= 0 || t.indexOf('在本機執行') >= 0) rows[i].textContent = hintText();
		}
	}
	document.addEventListener('DOMContentLoaded', function () {
		var n = 0;
		var timer = setInterval(function () {
			fixHint();
			if (++n > 40) clearInterval(timer);
		}, 500);
	});

	function setStatus(panel, text, isError) {
		if (!panel) return;
		var hint = panel.querySelector('.rcs-hint');
		if (!hint) return;
		hint.textContent = text;
		hint.style.color = isError ? '#f14c4c' : '';
		hint.style.opacity = '1';
	}

	function api(kind, params) {
		var parts = [];
		Object.keys(params).forEach(function (k) {
			var v = params[k];
			if (v === '' || v == null) return;
			parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
		});
		var target = '/api/vcs/' + kind + (parts.length ? '?' + parts.join('&') : '');
		return fetch(target, { credentials: 'same-origin', cache: 'no-store' }).then(function (res) {
			return res.json().catch(function () {
				return { ok: false, message: '后端返回不是 JSON（HTTP ' + res.status + '）' };
			});
		});
	}

	document.addEventListener('click', function (ev) {
		fixHint();
		var btn = ev.target && ev.target.closest ? ev.target.closest('[data-act="clone"]') : null;
		if (!btn) return;
		var panel = clonePanel(btn);
		if (!panel) return;

		// 拦掉原面板「在本机执行 git clone」的处理
		ev.preventDefault();
		ev.stopImmediatePropagation();

		var kindEl = panel.querySelector('.rcs-kind');
		var urlEl = panel.querySelector('[data-field="url"]');
		var dirEl = panel.querySelector('[data-field="dir"]');
		var kind = kindEl ? kindEl.value : 'git';
		var remote = urlEl ? urlEl.value.trim() : '';
		var dir = dirEl ? dirEl.value.trim() : '';

		if (!remote) {
			setStatus(panel, '先填远端地址，例如 https://github.com/user/repo.git', true);
			if (urlEl) urlEl.focus();
			return;
		}

		var isSvn = kind === 'svn';
		setStatus(panel, (isSvn ? '正在检出 ' : '正在克隆 ') + remote + ' …（内置后端，不调用本机命令）', false);
		btn.disabled = true;

		var job = isSvn
			? api('svn/checkout', { url: remote, dir: dir })
			: api('git/clone', { url: remote, dir: dir, depth: '1' });

		job.then(function (res) {
			btn.disabled = false;
			if (!res || res.ok !== true) {
				setStatus(panel, '失败：' + ((res && res.message) || '未知原因'), true);
				return;
			}
			var line = res.message || '完成';
			if (res.dir) {
				try {
					// 记一下，刷新后提示去哪儿找这份代码（面板本身仍按终端目录显示仓库）
					localStorage.setItem('rcs.lastClone', res.dir);
				} catch (e) { /* 隐私模式下写不了就算了 */ }
			}
			setStatus(panel, line + '。刷新后点右上角切换图标即可进入该目录，正在刷新…', false);
			setTimeout(function () { location.reload(); }, 1200);
		}).catch(function (err) {
			btn.disabled = false;
			var msg = err && err.message ? err.message : String(err);
			if (/502|Bad Gateway/.test(msg) || /不是 JSON/.test(msg)) {
				msg += '（内置后端没起来，可能是旧版本二进制，重启服务或换新包再试）';
			}
			setStatus(panel, '请求失败：' + msg, true);
		});
	}, true);
})();
