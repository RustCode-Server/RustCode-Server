/*
 * RustCode-Server :: rustcode-i18n.js
 *
 * 界面语言。默认英文；设置页顶部切换，覆盖世界上所有 ISO 639-1 语言：
 * 中文分简体 / 繁体，英文分美式 / 英式，其余按地区分组，列表可搜索。
 *
 * 覆盖范围：
 *   - 自研界面（源代码管理视图、文件管理器、克隆/检出对话框、欢迎页入口、彩蛋小游戏）：
 *     原文是中文，繁体走简繁转换，英文走 RULES 词典。
 *   - 编辑器外壳（菜单、命令、设置、侧栏等 VS Code 原生界面）：
 *     简体中文用 rustcode/nls-zh.json 把内建文案表整套换成中文，英文是原文。
 * 切换语言全部原地重绘，不刷新页面、不重载 workbench（保持 SPA 状态）。
 * 其他没有译文的小语种只进选项，文案回退英文，设置里会直接标出来。
 */
(function () {
	'use strict';
	if (window.RCSLang) return;

	var KEY = 'rcs.lang';
	var SUPPORTED = { 'zh-Hans': 1, 'zh-Hant': 1, 'en': 1, 'en-GB': 1 };

	/* -------- 语言清单 -------- */
	// ISO 639-1 全量（zh / en 用下面的变体代替）
	var ALL = ('aa ab ae af ak am an ar as av ay az ba be bg bh bi bm bn bo br bs ca ce ch co cr cs cu cv cy ' +
		'da de dv dz ee el eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ' +
		'ia id ie ig ii ik io is it iu jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv ' +
		'mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt ' +
		'qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ' +
		'ta te tg th ti tk tl tn to tr ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zu').split(' ');

	// 分组：codes 里没有的自动落到「其他」
	var GROUPS = [
		{ zh: '中文', en: 'Chinese', codes: ['zh-Hans', 'zh-Hant'] },
		{ zh: '英语', en: 'English', codes: ['en', 'en-GB'] },
		{ zh: '东亚与东南亚', en: 'East & Southeast Asia', codes: ['ko', 'vi', 'th', 'lo', 'km', 'my', 'id', 'ms', 'tl'] },
		{ zh: '南亚与中亚', en: 'South & Central Asia', codes: ['hi', 'bn', 'pa', 'gu', 'mr', 'ta', 'te', 'kn', 'ml', 'si', 'ne', 'dz', 'bo', 'ug', 'ky', 'kk', 'uz', 'tk', 'tg'] },
		{ zh: '西亚与北非', en: 'West Asia & North Africa', codes: ['ar', 'fa', 'he', 'tr', 'az', 'ku', 'hy', 'ka', 'ur', 'sd', 'ps'] },
		{ zh: '欧洲', en: 'Europe', codes: ['de', 'fr', 'es', 'pt', 'it', 'nl', 'sv', 'da', 'no', 'nb', 'nn', 'fi', 'is', 'pl', 'cs', 'sk', 'hu', 'ro', 'bg', 'hr', 'sr', 'sl', 'bs', 'mk', 'sq', 'el', 'ru', 'uk', 'be', 'lt', 'lv', 'et', 'ga', 'gd', 'cy', 'br', 'eu', 'ca', 'gl', 'mt', 'lb', 'fo', 'rm', 'oc', 'fy', 'gv', 'kw', 'se'] },
		{ zh: '撒哈拉以南非洲', en: 'Sub-Saharan Africa', codes: ['sw', 'am', 'ti', 'om', 'so', 'ha', 'yo', 'ig', 'zu', 'xh', 'af', 'rw', 'rn', 'lg', 'ln', 'kg', 'lu', 'ny', 'sn', 'st', 'tn', 'ts', 'ss', 'nr', 've', 'tw', 'ak', 'ee', 'wo', 'ff', 'mg', 'sg'] },
		{ zh: '美洲', en: 'Americas', codes: ['qu', 'ay', 'gn', 'ht'] },
		{ zh: '大洋洲', en: 'Oceania', codes: ['mi', 'mh', 'na', 'to', 'fj', 'sm', 'ty', 'bi', 'ki'] },
	];

	function norm(code) {
		if (!code) return 'en';
		if (code === 'zh' || code === 'zh-Hans' || code === 'zh-CN' || code === 'zh-SG') return 'zh-Hans';
		if (code === 'zh-Hant' || code === 'zh-TW' || code === 'zh-HK' || code === 'zh-MO') return 'zh-Hant';
		if (code === 'en' || code === 'en-US') return 'en';
		if (code === 'en-GB') return 'en-GB';
		return code;
	}

	var code = 'en';
	try {
		code = norm(localStorage.getItem(KEY));
	} catch (e) {
		code = 'en';
	}

	var isZhS = false;
	var isZhT = false;
	var isEnglish = false;

	function syncFlags() {
		isZhS = code === 'zh-Hans';
		isZhT = code === 'zh-Hant';
		isEnglish = code === 'en' || code === 'en-GB';
	}
	syncFlags();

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
		['后端返回不是 JSON（HTTP ', 'Backend returned non-JSON (HTTP '],
		['未知原因', 'unknown error'],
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
		['完成', 'Done'],
		// 全角括号兜底：动态拼出来的括号（如 HTTP 状态码）最后收尾
		['（', '('],
		['）', ')'],
	];

	var LEVEL = /(\d+)\s*级/g;

	/* -------- 简体 → 繁体：整词先处理，再走单字表 -------- */
	var HANT_WORDS = [
		['复制', '複製'],
		['控制', '控制'],
		['台前', '台前'],
	];
	var HANT = {
		'个': '個', '从': '從', '仓': '倉', '会': '會', '关': '關', '内': '內', '写': '寫', '凭': '憑',
		'创': '創', '务': '務', '动': '動', '号': '號', '后': '後', '启': '啟', '图': '圖', '块': '塊',
		'处': '處', '复': '復', '实': '實', '带': '帶', '库': '庫', '录': '錄', '径': '徑', '态': '態',
		'执': '執', '报': '報', '换': '換', '据': '據', '数': '數', '无': '無', '旧': '舊', '时': '時',
		'暂': '暫', '机': '機', '来': '來', '标': '標', '检': '檢', '没': '沒', '点': '點', '状': '狀',
		'盘': '盤', '签': '籤', '终': '終', '绪': '緒', '编': '編', '罗': '羅', '装': '裝', '触': '觸',
		'试': '試', '话': '話', '该': '該', '说': '說', '请': '請', '读': '讀', '调': '調', '败': '敗',
		'赖': '賴', '转': '轉', '载': '載', '辑': '輯', '输': '輸', '过': '過', '还': '還', '这': '這',
		'进': '進', '远': '遠', '连': '連', '里': '裡', '钮': '鈕', '错': '錯', '键': '鍵', '闭': '閉',
		'页': '頁', '顶': '頂', '门': '門', '问': '問', '题': '題', '击': '擊', '误': '誤', '级': '級',
		'见': '見', '义': '義', '为': '為', '与': '與', '两': '兩', '单': '單', '双': '雙', '显': '顯',
		'简': '簡', '体': '體', '设': '設', '项': '項', '认': '認', '确': '確', '员': '員', '让': '讓',
		'边': '邊', '经': '經', '给': '給', '对': '對', '队': '隊', '应': '應', '当': '當', '总': '總',
		'术': '術', '类': '類', '样': '樣', '别': '別', '档': '檔', '书': '書', '长': '長', '顺': '順',
		'变': '變', '齐': '齊', '难': '難', '离': '離', '满': '滿', '络': '絡', '约': '約', '组': '組',
		'织': '織', '线': '線', '细': '細', '结': '結', '统': '統', '续': '續', '缩': '縮', '听': '聽',
		'吗': '嗎', '挂': '掛', '归': '歸', '汇': '匯', '码': '碼', '场': '場', '厂': '廠', '广': '廣',
		'爱': '愛', '买': '買', '卖': '賣', '车': '車', '东': '東', '马': '馬', '鸟': '鳥', '鱼': '魚',
	};

	function hant(text) {
		var out = text;
		for (var i = 0; i < HANT_WORDS.length; i++) {
			if (out.indexOf(HANT_WORDS[i][0]) >= 0) out = out.split(HANT_WORDS[i][0]).join(HANT_WORDS[i][1]);
		}
		if (!/[\u4e00-\u9fa5]/.test(out)) return out;
		var chars = out.split('');
		for (var j = 0; j < chars.length; j++) {
			var m = HANT[chars[j]];
			if (m) chars[j] = m;
		}
		return chars.join('');
	}

	function trEn(text) {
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

	// 自研界面：中文原文 → 当前语言
	function tr(text) {
		if (!text) return text;
		if (isZhS) return text;
		if (isZhT) return hant(text);
		return trEn(text);
	}

	/* -------- 内建界面英文 ↔ 中文对照（来自 nls-zh.json + 内建英文表） -------- */
	var dictEn2Zh = null;
	var dictZh2En = null;

	function buildDict() {
		if (dictEn2Zh) return;
		var en = globalThis.__RCS_NLS_EN;
		var pairs = globalThis.__RCS_NLS_ZH;
		if (!en || !pairs) return;
		dictEn2Zh = {};
		dictZh2En = {};
		for (var i = 0; i < pairs.length; i++) {
			var idx = pairs[i][0], zh = pairs[i][1], src = en[idx];
			if (typeof src !== 'string' || !src || typeof zh !== 'string' || !zh) continue;
			if (dictEn2Zh[src] === undefined) dictEn2Zh[src] = zh;
			if (dictZh2En[zh] === undefined) dictZh2En[zh] = src;
		}
	}

	function hasHan(str) {
		return /[\u4e00-\u9fff]/.test(str);
	}

	// 任意原文（自研文案是中文，内建文案是英文）→ 当前语言下应显示的文本
	function render(src) {
		if (!src) return src;
		if (!hasHan(src)) {
			if (!isZhS) return src;
			buildDict();
			var k = src.trim();
			var z = dictEn2Zh ? dictEn2Zh[k] : null;
			return z ? src.split(k).join(z) : src;
		}
		if (isZhS) return src;
		if (isZhT) return hant(src);
		var en = trEn(src);
		if (hasHan(en)) {
			buildDict();
			var k2 = en.trim();
			var e = dictZh2En ? dictZh2En[k2] : null;
			if (e) en = en.split(k2).join(e);
		}
		return en;
	}

	/* -------- DOM 走查：登记原文，按当前语言重绘 -------- */
	var SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEXTAREA: 1 };
	var ATTRS = ['title', 'placeholder', 'aria-label'];
	var origText = new WeakMap();
	var origAttr = new WeakMap();
	var lastSet = new WeakMap();
	var seenNodes = new Set();

	function skippedEl(el) {
		if (!el || el.nodeType !== 1 || !el.classList) return false;
		return el.classList.contains('rcs-lang-section') || el.classList.contains('monaco-editor') ||
			el.classList.contains('view-lines') || el.classList.contains('terminal') ||
			el.classList.contains('xterm') || el.classList.contains('rcs-fs-edit');
	}

	function applyText(node) {
		if (!node || node.nodeType !== 3) return;
		var parent = node.parentNode;
		if (!parent || SKIP[parent.nodeName] || skippedEl(parent)) return;
		var src = origText.get(node);
		if (src === undefined) {
			src = node.nodeValue;
			origText.set(node, src);
		}
		var out = render(src);
		if (out !== node.nodeValue) {
			lastSet.set(node, out);
			node.nodeValue = out;
		}
		seenNodes.add(node);
	}

	function applyAttr(node) {
		if (!node || node.nodeType !== 1) return;
		for (var i = 0; i < ATTRS.length; i++) {
			var name = ATTRS[i];
			var cur = node.getAttribute(name);
			if (!cur) continue;
			var rec = origAttr.get(node);
			if (!rec) {
				rec = {};
				origAttr.set(node, rec);
			}
			var base = rec[name];
			if (base === undefined) {
				base = cur;
				rec[name] = base;
			} else if (cur !== render(base)) {
				rec[name] = cur;
				base = cur;
			}
			var want = render(base);
			if (want !== cur) node.setAttribute(name, want);
		}
	}

	function walk(node) {
		if (!node) return;
		if (node.nodeType === 3) {
			applyText(node);
			return;
		}
		if (node.nodeType !== 1) return;
		if (SKIP[node.nodeName]) {
			// 文本框自身的 placeholder / title 还是要翻，只是不进去翻它的内容
			if (node.nodeName === 'TEXTAREA' || node.nodeName === 'INPUT') applyAttr(node);
			return;
		}
		if (skippedEl(node)) return;
		applyAttr(node);
		for (var c = node.firstChild; c; c = c.nextSibling) walk(c);
	}

	function redrawAll() {
		seenNodes.forEach(function (node) {
			if (!node.isConnected) {
				seenNodes.delete(node);
				return;
			}
			var out = render(origText.get(node) || '');
			if (out !== node.nodeValue) {
				lastSet.set(node, out);
				node.nodeValue = out;
			}
		});
		if (document.body) walk(document.body);
	}

	/* -------- 内建界面的文案表：原地切换英文 / 中文 -------- */
	function applyNative() {
		var arr = globalThis._VSCODE_NLS_MESSAGES;
		var en = globalThis.__RCS_NLS_EN;
		if (!arr || !en) return;
		var i;
		for (i = 0; i < en.length; i++) arr[i] = en[i];
		if (isZhS && globalThis.__RCS_NLS_ZH) {
			var pairs = globalThis.__RCS_NLS_ZH;
			for (i = 0; i < pairs.length; i++) {
				var idx = pairs[i][0];
				if (idx >= 0 && idx < arr.length) arr[idx] = pairs[i][1];
			}
		}
	}

	function loadZh() {
		if (globalThis.__RCS_NLS_ZH) return Promise.resolve(true);
		return fetch('./rustcode/nls-zh.json', { cache: 'force-cache' })
			.then(function (r) { return r.json(); })
			.then(function (pairs) {
				if (!Array.isArray(pairs)) return false;
				globalThis.__RCS_NLS_ZH = pairs;
				dictEn2Zh = null;
				dictZh2En = null;
				return true;
			})
			.catch(function () { return false; });
	}

	function setLang(value) {
		code = norm(value);
		try { localStorage.setItem(KEY, code); } catch (e) { /* 隐私模式 */ }
		syncFlags();
		try { document.documentElement.lang = code; } catch (e) { /* 忽略 */ }

		function finish() {
			applyNative();
			var old = document.querySelector('.rcs-lang-section');
			if (old) old.remove();
			redrawAll();
			injectSettings();
			try { window.dispatchEvent(new CustomEvent('rcs:lang', { detail: { lang: code } })); } catch (e) { /* 旧内核 */ }
		}
		if (isZhS && !globalThis.__RCS_NLS_ZH) loadZh().then(finish);
		else finish();
	}

	/* -------- 语言名 -------- */
	var dnZh = null;
	var dnSelf = null;
	try {
		dnZh = new Intl.DisplayNames(['zh-Hans'], { type: 'language' });
	} catch (e) {
		dnZh = null;
	}

	function zhName(c) {
		if (c === 'zh-Hans') return '简体中文';
		if (c === 'zh-Hant') return '繁體中文';
		if (c === 'en') return '英语（美式）';
		if (c === 'en-GB') return '英语（英式）';
		if (!dnZh) return c;
		try {
			return dnZh.of(c) || c;
		} catch (e) {
			return c;
		}
	}

	function nativeName(c) {
		if (c === 'zh-Hans') return '简体中文';
		if (c === 'zh-Hant') return '繁體中文';
		if (c === 'en') return 'English (US)';
		if (c === 'en-GB') return 'English (UK)';
		try {
			var dn = new Intl.DisplayNames([c], { type: 'language' });
			return dn.of(c) || c;
		} catch (e) {
			return c;
		}
	}

	function optionText(c) {
		var native = nativeName(c);
		var zh = zhName(c);
		if (!zh || zh === native) return native;
		return native + ' · ' + zh;
	}

	/* -------- 设置里的语言开关 -------- */
	var CSS = [
		'.rcs-lang-section{padding:8px 20px 14px;border-bottom:1px solid var(--vscode-settings-headerBorder,rgba(128,128,128,.25));display:flex;align-items:flex-start;gap:18px;font-size:13px;}',
		'.rcs-lang-left{flex:1 1 auto;min-width:0;}',
		'.rcs-lang-right{flex:none;display:flex;flex-direction:column;gap:6px;width:250px;}',
		'.rcs-lang-title{font-size:13px;font-weight:600;color:var(--vscode-foreground);}',
		'.rcs-lang-tag{margin-left:8px;font-size:10px;padding:1px 5px;border-radius:2px;',
		'background:var(--vscode-badge-background);color:var(--vscode-badge-foreground);vertical-align:2px;}',
		'.rcs-lang-desc{font-size:12px;line-height:1.5;opacity:.8;margin-top:4px;color:var(--vscode-descriptionForeground);}',
		'.rcs-lang-note{font-size:12px;line-height:1.5;margin-top:4px;color:var(--vscode-descriptionForeground);}',
		'.rcs-lang-note.warn{color:var(--vscode-editorWarning-foreground,#cca700);}',
		'.rcs-lang-search{width:100%;height:24px;padding:0 6px;border-radius:2px;font-size:12px;outline:none;',
		'border:1px solid var(--vscode-input-border,var(--vscode-input-background));',
		'background:var(--vscode-input-background);color:var(--vscode-input-foreground);}',
		'.rcs-lang-search:focus{border-color:var(--vscode-focusBorder);}',
		'.rcs-lang-select{width:100%;height:26px;padding:0 4px;border-radius:2px;font-size:12px;outline:none;',
		'background:var(--vscode-dropdown-background);color:var(--vscode-dropdown-foreground);',
		'border:1px solid var(--vscode-dropdown-border,transparent);}',
		'.rcs-lang-select:focus{border-color:var(--vscode-focusBorder);}',
		'.rcs-senior-row{display:flex;align-items:center;gap:8px;margin-top:4px;font-size:12px;'
		+ 'cursor:pointer;color:var(--vscode-foreground);}',
	].join('\n');

	function fillSelect(sel, filter) {
		var q = (filter || '').trim().toLowerCase();
		var current = code;
		sel.innerHTML = '';
		var groups = GROUPS.map(function (g) {
			return { label: g.zh + ' · ' + g.en, codes: g.codes.slice() };
		});
		var rest = [];
		for (var a = 0; a < ALL.length; a++) {
			if (!isGrouped(ALL[a])) rest.push(ALL[a]);
		}
		if (rest.length) groups.push({ label: '其他 · Other', codes: rest });

		var total = 0;
		for (var gi = 0; gi < groups.length; gi++) {
			var items = [];
			for (var ci = 0; ci < groups[gi].codes.length; ci++) {
				var c = groups[gi].codes[ci];
				var text = optionText(c);
				if (q && text.toLowerCase().indexOf(q) < 0 && c.toLowerCase().indexOf(q) < 0) continue;
				items.push([c, text]);
			}
			if (!items.length) continue;
			items.sort(function (x, y) {
				return x[1].localeCompare(y[1]);
			});
			var og = document.createElement('optgroup');
			og.label = groups[gi].label;
			for (var it = 0; it < items.length; it++) {
				var op = document.createElement('option');
				op.value = items[it][0];
				op.textContent = items[it][1];
				if (items[it][0] === current) op.selected = true;
				og.appendChild(op);
				total++;
			}
			sel.appendChild(og);
		}
		if (!total) {
			var none = document.createElement('option');
			none.value = '';
			none.textContent = 'No match';
			sel.appendChild(none);
		}
		sel.value = current;
	}

	function isGrouped(c) {
		for (var i = 0; i < GROUPS.length; i++) {
			if (GROUPS[i].codes.indexOf(c) >= 0) return true;
		}
		return false;
	}

	function descText() {
		if (isZhS) {
			return '作用于整个界面：RustCode-Server 自研界面 + 编辑器外壳（菜单、命令、设置、侧栏）。' +
				'简体中文与英文互切实时生效、不刷新页面；繁体中文实时转换自研界面文案，外壳暂为英文。' +
				'语言列表按 ISO 639-1 全量收录（185 项）；没有译文的小语种文案回退英文。';
		}
		if (isZhT) {
			return '作用於整個介面：RustCode-Server 自研介面 + 編輯器外殼（選單、命令、設定、側欄）。' +
				'簡體中文與英文互切換即時生效、不重新整理頁面；繁體中文即時轉換自研介面文案，外殼暫為英文。' +
				'語言列表按 ISO 639-1 全量收錄（185 項）；沒有譯文的小語種文案回退英文。';
		}
		return 'Applies to the whole interface: the RustCode-Server UI plus the editor shell (menus, commands, settings, sidebar). ' +
			'Simplified Chinese and English switch in place without reloading the page; Traditional Chinese converts the RustCode-Server strings, the shell stays English for now. ' +
			'All ISO 639-1 languages are listed (185 entries); languages without a translation fall back to English.';
	}

	function noteText() {
		if (SUPPORTED[code]) {
			if (isZhT) return '繁體中文：自研介面文案由簡體即時轉換，編輯器外殼暫為英文。';
			if (isZhS) return '简体中文：已即时切换为中文（含编辑器外壳），个别动态拼接的字符串可能仍是英文。';
			if (code === 'en-GB') return 'English (UK): this project’s own strings have no US/UK spelling differences, so the text matches English (US).';
			return 'English (US): default language of this interface.';
		}
		var n = optionText(code);
		if (isZhS || isZhT) return '已选「' + n + '」：该语言暂无译文，界面暂时按英文显示。';
		return 'No translation for ' + n + ' yet — this UI falls back to English until it is translated.';
	}

	function seniorText() {
	if (isZhS) return '老年程序员模式：显示按钮和状态文字，默认只显示图标。';
	if (isZhT) return '高齡程式員模式：顯示按鈕和狀態文字，預設只顯示圖示。';
	return 'Senior Programmer Mode: show button and status text. Off = icons only.';
}

function seniorOn() {
	try { return localStorage.getItem('rcs.senior') === '1'; } catch (e) { return false; }
}

function injectSettings() {
		var body = document.querySelector('.settings-editor .settings-body') || document.querySelector('.settings-body');
		if (!body || body.querySelector('.rcs-lang-section')) return;

		if (!document.getElementById('rcs-lang-style')) {
			var st = document.createElement('style');
			st.id = 'rcs-lang-style';
			st.textContent = CSS;
			document.head.appendChild(st);
		}

		var box = document.createElement('div');
		box.className = 'rcs-lang-section';
		var title = isZhS ? '界面语言' : isZhT ? '介面語言' : 'Interface Language';
		var searchPh = isZhS ? '搜索语言…' : isZhT ? '搜尋語言…' : 'Search language…';
		box.innerHTML =
			'<div class="rcs-lang-left">' +
			'  <div class="rcs-lang-title">' + title + '<span class="rcs-lang-tag">RustCode</span></div>' +
			'  <div class="rcs-lang-desc">' + descText() + '</div>' +
			'  <div class="rcs-lang-note' + (SUPPORTED[code] ? '' : ' warn') + '">' + noteText() + '</div>' +
			'</div>' +
			'<div class="rcs-lang-right">' +
			'  <input class="rcs-lang-search" spellcheck="false" placeholder="' + searchPh + '">' +
			'  <select class="rcs-lang-select" aria-label="' + title + '"></select>' +
			'  <label class="rcs-senior-row"><input type="checkbox" class="rcs-senior-box"' +
			(seniorOn() ? ' checked' : '') + '><span>' + seniorText() + '</span></label>' +
			'</div>';
		body.insertBefore(box, body.firstChild);

		var sel = box.querySelector('select');
		var search = box.querySelector('input');
		fillSelect(sel, '');
		search.addEventListener('input', function () {
			fillSelect(sel, search.value);
		});
		box.querySelector('.rcs-senior-box').addEventListener('change', function (ev) {
			try { localStorage.setItem('rcs.senior', ev.target.checked ? '1' : '0'); } catch (e) { /* 隐私模式 */ }
			try { window.dispatchEvent(new CustomEvent('rcs:senior')); } catch (e) { /* 旧内核 */ }
		});
		sel.addEventListener('change', function () {
			if (!sel.value) return;
			setLang(sel.value);
		});
	}

	/* -------- 启动 -------- */
	var pending = null;
	var scheduled = false;

	function flush() {
		scheduled = false;
		var list = pending || [];
		pending = null;
		for (var i = 0; i < list.length; i++) {
			var n = list[i];
			if (!n) continue;
			if (n.nodeType === 3) applyText(n);
			else walk(n);
		}
		injectSettings();
	}

	function schedule(node) {
		if (!pending) pending = [];
		pending.push(node || document.body);
		if (!scheduled) {
			scheduled = true;
			requestAnimationFrame(flush);
		}
	}

	function onRecords(records) {
		for (var i = 0; i < records.length; i++) {
			var r = records[i];
			if (r.type === 'characterData') {
				var t = r.target;
				if (lastSet.get(t) === t.nodeValue) continue; // 自己刚写进去的
				if (origText.get(t) !== t.nodeValue) origText.set(t, t.nodeValue); // 应用改了内容，当新原文
				schedule(t);
			} else if (r.type === 'childList') {
				for (var j = 0; j < r.addedNodes.length; j++) schedule(r.addedNodes[j]);
			} else {
				schedule(r.target);
			}
		}
		injectSettings();
	}

	window.RCSLang = {
		get lang() {
			return code;
		},
		get en() {
			return isEnglish;
		},
		get zh() {
			return isZhS;
		},
		get hant() {
			return isZhT;
		},
		get fallback() {
			return !SUPPORTED[code];
		},
		set: setLang,
		translate: tr,
		refresh: function () {
			redrawAll();
			injectSettings();
		},
	};

	function boot() {
		walk(document.body);
		injectSettings();

		var mo = new MutationObserver(onRecords);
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
