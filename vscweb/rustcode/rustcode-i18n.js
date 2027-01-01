/*
 * RustCode-Server :: rustcode-i18n.js
 *
 * 界面语言：本机自研界面默认英文，设置里可切中文。
 *
 * 做法：这套界面（源代码管理面板、克隆/检出、欢迎页入口、彩蛋小游戏）的中文文案
 * 都是写在 js 里的，默认英文时在运行时按映射表换成英文；选中文就原样显示。
 * 这样不用给每个文件做两套字符串，也不会漏掉动态拼出来的句子。
 *
 * 说明：VS Code 原版 shell（菜单、设置页本体的字段名）用的是构建时的 nls，
 * 第三方扩展的文案由各扩展自己的语言包决定 —— 那个层面 web 版没有可用的语言包，
 * 本开关只作用于本机自研界面，这两层不会互相影响。
 */
(function () {
	'use strict';
	if (window.RCSLang) return;

	var KEY = 'rcs.lang';
	var lang = 'en';
	try {
		lang = localStorage.getItem(KEY) === 'zh' ? 'zh' : 'en';
	} catch (e) {
		lang = 'en';
	}

	/* -------- 中文 → 英文：长句在前，短词在后，按顺序逐条替换 -------- */
	var RULES = [
		// 整句
		['由内置引擎直接克隆（go-git / HTTP-DAV），不依赖本机装没装 git、svn。', 'Clones with the built-in engine (go-git / HTTP-DAV). No local git or svn needed.'],
		['在本机执行 git clone / svn checkout，落到上面的工作目录。', 'Clones with the built-in engine into the folder above.'],
		['这个目录还不是版本库。点「初始化」，或从下面克隆一个。', 'This folder is not a repository yet — use Init, or clone one below.'],
		['就绪。这里的命令都在本机工作目录里真实执行，终端里可以直接 cd 进去。', 'Ready. Actions run in the local working directory.'],
		['正在推送…远端要凭据时会停在这里，直到超时。', 'Pushing… if credentials are needed this can hang until timeout.'],
		['SVN 没有本地标签，需要一个远端地址才能建 tags 目录。', 'SVN has no local tags — provide a remote URL to create the tags folder.'],
		['本机没有 svn 客户端。Termux：~/pkg-fix inst svn；Debian/Ubuntu：apt install subversion。装完再点一次。', 'No svn client on this machine. Termux: ~/pkg-fix inst svn · Debian/Ubuntu: apt install subversion.'],
		['本机没有 git 客户端，先装 git。', 'No git client on this machine — install git first.'],
		['键盘 ← → ↑ ↓ 空格 · 触屏用下方按钮 · Esc 退出', 'Keys ← → ↑ ↓ Space · touch buttons below · Esc to exit'],
		['（内置后端没起来，可能是旧版本二进制，重启服务或换新包再试）', ' (built-in backend is not running — restart the service or use a newer build)'],
		['。刷新后点右上角切换图标即可进入该目录，正在刷新…', '. Use the switch icon at the top right to open it — reloading…'],
		[' 个仓库，点一个切过去：', ' repositories found — pick one:'],
		['这个目录下有 ', ''],
		[' · 可初始化或克隆', ' · can init or clone'],
		['正在从远端更新…', 'Updating from remote…'],
		['堆到顶了，得分 ', 'Stack reached the top — score '],
		[' · 消掉 ', ' · lines cleared '],
		[' 行', ''],
		// 带变量的片段
		['已暂存全部改动，共 ', 'Staged all changes, '],
		[' 处待提交。', ' file(s) pending commit.'],
		['正在检出 ', 'Checking out '],
		['正在克隆 ', 'Cloning '],
		[' …（内置后端，不调用本机命令）', ' … (built-in backend, no local command)'],
		[' 个文件到 ', ' files into '],
		['，可直接编辑（不含 .svn 元数据）', ' — editable, no .svn metadata'],
		['（不含 .svn 元数据）', ' (no .svn metadata)'],
		['先填远端地址，例如 https://github.com/user/repo.git', 'Enter a remote URL, e.g. https://github.com/user/repo.git'],
		['把 Git 仓库克隆到本机工作目录', 'Clone a Git repository into the working directory'],
		['把 SVN 仓库检出到本机工作目录', 'Check out an SVN repository into the working directory'],
		['切换工作目录下的其他仓库', 'Switch repository in working directory'],
		['刷新仓库状态', 'Refresh repository state'],
		['读取本机工作目录…', 'Reading working directory…'],
		['连接中…', 'Connecting…'],
		['提交说明（Ctrl+Enter 提交）', 'Message (Ctrl+Enter to commit)'],
		['目标目录（留空取仓库名）', 'Target folder (blank = repo name)'],
		['标签名，例如 v0.11', 'Tag name, e.g. v0.11'],
		['克隆到工作目录', 'Clone into working directory'],
		['最近的版本：', 'Recent tags: '],
		['还没有版本标签', 'No tags yet'],
		['没有未提交的改动。', 'No pending changes.'],
		['没有需要提交的改动。', 'Nothing to commit.'],
		['先写一句提交说明。', 'Write a commit message first.'],
		['先填标签名，例如 v0.11。', 'Enter a tag name first, e.g. v0.11.'],
		['标签名里不能有空格。', 'Tag name cannot contain spaces.'],
		['先填仓库地址。', 'Enter a repository URL first.'],
		['地址里不要带空格或 shell 符号。', 'URL must not contain spaces or shell symbols.'],
		['状态已更新。', 'Status updated.'],
		['已回到工作目录 ', 'Back to working directory '],
		['已复制路径：', 'Path copied: '],
		['暂存失败：', 'Stage failed: '],
		['提交失败：', 'Commit failed: '],
		['已提交：', 'Committed: '],
		['打标签失败：', 'Tag failed: '],
		['版本已创建：', 'Tag created: '],
		['初始化失败：', 'Init failed: '],
		['仓库已初始化：', 'Repository initialized: '],
		['更新失败：', 'Update failed: '],
		['已更新：', 'Updated: '],
		['推送完成：', 'Push complete: '],
		['推送失败：', 'Push failed: '],
		['请求失败：', 'Request failed: '],
		['已克隆到 ', 'Cloned into '],
		['已检出 ', 'Checked out '],
		['已切到 ', 'Switched to '],
		['失败：', 'Failed: '],
		['完成：', 'Done: '],
		['pty 通道不可用：', 'pty channel unavailable: '],
		['连接 /ws/pty 超时', 'Timed out connecting to /ws/pty'],
		['无法连接 /ws/pty', 'Cannot connect to /ws/pty'],
		['pty 通道已关闭', 'pty channel closed'],
		['pty 报错', 'pty error'],
		['pty 会话已退出', 'pty session exited'],
		['命令超时（', 'Command timed out ('],
		[' 秒）', ' s)'],
		['内容里不能有换行', 'Content must not contain newlines'],
		['工作目录不存在', 'Working directory not found'],
		['没有版本库', 'No repository'],
		['未配置远端', 'no remote'],
		['（没有输出）', '(no output)'],
		// 彩蛋
		['俄罗斯方块', 'Tetris'],
		['退出（Esc）', 'Exit (Esc)'],
		['直接落底', 'Drop to bottom'],
		['再来一局', 'Play again'],
		['下一个', 'Next'],
		['左移', 'Left'],
		['旋转', 'Rotate'],
		['右移', 'Right'],
		['下落', 'Down'],
		['落底', 'Drop'],
		// 短词（最后兜底）
		['全部暂存', 'Stage all'],
		['打标签', 'Create Tag'],
		['重载页面', 'Reload Page'],
		['克隆仓库', 'Clone Repository'],
		['初始化', 'Init'],
		['更改', 'Changes'],
		['输出', 'Output'],
		['版本', 'Tags'],
		['提交', 'Commit'],
		['推送', 'Push'],
		['更新', 'Update'],
		['克隆', 'Clone'],
		['检出', 'Checkout'],
	];

	var LEVEL = /(\d+)\s*级/g;

	function tr(text) {
		if (!text || !/[\u4e00-\u9fa5]/.test(text)) return text;
		var out = text;
		for (var i = 0; i < RULES.length; i++) {
			var from = RULES[i][0];
			if (out.indexOf(from) >= 0) {
				out = out.split(from).join(RULES[i][1]);
			}
		}
		out = out.replace(LEVEL, 'Lv $1');
		return out;
	}

	function trAttr(node) {
		var names = ['title', 'placeholder', 'aria-label'];
		for (var i = 0; i < names.length; i++) {
			var v = node.getAttribute ? node.getAttribute(names[i]) : null;
			if (!v) continue;
			var n = tr(v);
			if (n !== v) node.setAttribute(names[i], n);
		}
	}

	var SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEXTAREA: 1 };

	function walk(node) {
		if (!node) return;
		if (node.nodeType === 3) {
			var parent = node.parentNode;
			if (parent && !SKIP[parent.nodeName]) {
				var t = tr(node.nodeValue);
				if (t !== node.nodeValue) node.nodeValue = t;
			}
			return;
		}
		if (node.nodeType !== 1) return;
		if (SKIP[node.nodeName]) {
			// 文本框自身的 placeholder / title 还是要翻，只是不进去翻它的内容
			if (node.nodeName === 'TEXTAREA' || node.nodeName === 'INPUT') trAttr(node);
			return;
		}
		// 用户的代码、终端输出、diff 视图不碰，免得把文件内容改了
		if (node.classList && (node.classList.contains('monaco-editor') || node.classList.contains('view-lines') ||
			node.classList.contains('terminal') || node.classList.contains('xterm'))) {
			return;
		}
		trAttr(node);
		for (var c = node.firstChild; c; c = c.nextSibling) walk(c);
	}

	/* -------- 设置里的语言开关 -------- */
	var CSS = [
		'.rcs-lang-section{padding:8px 20px 14px;border-bottom:1px solid var(--vscode-settings-headerBorder,rgba(128,128,128,.25));display:flex;align-items:flex-start;gap:18px;}',
		'.rcs-lang-left{flex:1 1 auto;min-width:0;}',
		'.rcs-lang-title{font-size:13px;font-weight:600;color:var(--vscode-foreground);}',
		'.rcs-lang-tag{margin-left:8px;font-size:10px;padding:1px 5px;border-radius:2px;',
		'background:var(--vscode-badge-background);color:var(--vscode-badge-foreground);vertical-align:2px;}',
		'.rcs-lang-desc{font-size:12px;line-height:1.5;opacity:.8;margin-top:4px;color:var(--vscode-descriptionForeground);}',
		'.rcs-lang-select{background:var(--vscode-dropdown-background);color:var(--vscode-dropdown-foreground);',
		'border:1px solid var(--vscode-dropdown-border,transparent);border-radius:2px;padding:3px 6px;font-size:12px;outline:none;min-width:120px;}',
		'.rcs-lang-select:focus{border-color:var(--vscode-focusBorder);}',
	].join('\n');

	function injectSettings() {
		var body = document.querySelector('.settings-editor .settings-body') || document.querySelector('.settings-body');
		if (!body || body.querySelector('.rcs-lang-section')) return;

		if (!document.getElementById('rcs-lang-style')) {
			var st = document.createElement('style');
			st.id = 'rcs-lang-style';
			st.textContent = CSS;
			document.head.appendChild(st);
		}

		var desc = lang === 'zh'
			? '作用于 RustCode-Server 自己的界面：源代码管理视图、克隆 / 检出对话框、欢迎页入口和小游戏。' +
			  '第三方扩展跟随各自的语言包，编辑器外壳跟随构建时的语言。'
			: 'Applies to the RustCode-Server UI: source control view, clone / checkout dialog, welcome page entries and the mini game. ' +
			  'Third-party extensions keep the language of their own language packs, and the editor shell follows the build.';

		var box = document.createElement('div');
		box.className = 'rcs-lang-section';
		box.innerHTML =
			'<div class="rcs-lang-left">' +
			'  <div class="rcs-lang-title">Interface Language<span class="rcs-lang-tag">RustCode</span></div>' +
			'  <div class="rcs-lang-desc">' + desc + '</div>' +
			'</div>' +
			'<select class="rcs-lang-select" aria-label="Interface Language">' +
			'  <option value="en">English</option>' +
			'  <option value="zh">中文（简体）</option>' +
			'</select>';
		body.insertBefore(box, body.firstChild);

		var sel = box.querySelector('select');
		sel.value = lang;
		sel.addEventListener('change', function () {
			try { localStorage.setItem(KEY, sel.value); } catch (e) { /* 隐私模式 */ }
			location.reload();
		});
	}

	/* -------- 启动 -------- */
	var pending = null;
	var scheduled = false;

	function flush() {
		scheduled = false;
		var list = pending || [];
		pending = null;
		for (var i = 0; i < list.length; i++) walk(list[i]);
	}

	function schedule(node) {
		if (lang !== 'en') return;
		if (!pending) pending = [];
		pending.push(node || document.body);
		if (!scheduled) {
			scheduled = true;
			requestAnimationFrame(flush);
		}
	}

	window.RCSLang = {
		get lang() {
			return lang;
		},
		en: lang === 'en',
		zh: lang === 'zh',
		set: function (value) {
			try { localStorage.setItem(KEY, value === 'zh' ? 'zh' : 'en'); } catch (e) { /* 隐私模式 */ }
			location.reload();
		},
		translate: tr,
		refresh: function () {
			if (lang === 'en') {
				pending = null;
				walk(document.body);
			}
			injectSettings();
		},
	};

	function boot() {
		if (lang === 'en') walk(document.body);
		injectSettings();

		var mo = new MutationObserver(function (records) {
			if (lang === 'en') {
				for (var i = 0; i < records.length; i++) {
					var r = records[i];
					if (r.type === 'childList') {
						for (var j = 0; j < r.addedNodes.length; j++) schedule(r.addedNodes[j]);
					} else if (r.type === 'characterData') {
						schedule(r.target);
					} else {
						schedule(r.target);
					}
				}
			}
			injectSettings();
		});
		mo.observe(document.body, {
			childList: true,
			subtree: true,
			characterData: true,
			attributes: true,
			attributeFilter: ['title', 'placeholder', 'aria-label'],
		});
	}

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', boot);
	} else {
		boot();
	}
})();
