/*
 * RustCode-Server :: rustcode-nls-boot.js
 *
 * 内建界面（VS Code 外壳）的文案表在 out/nls.messages.js 里，是个纯英文数组。
 * 这个模块会在 workbench 初始化之前执行：
 *   1. 把英文原表复制到 globalThis.__RCS_NLS_EN 留存；
 *   2. 如果用户选的是简体中文（localStorage['rcs.lang'] === 'zh-Hans'），
 *      拉取 rustcode/nls-zh.json（[下标, 中文] 列表），把英文表原地替换成中文。
 * 这样 workbench 首次渲染出来就是中文，不需要刷新页面。
 * 运行时切换语言由 rustcode-i18n.js 复用同一份表来做原地重绘。
 */
const table = globalThis._VSCODE_NLS_MESSAGES;

if (Array.isArray(table) && !globalThis.__RCS_NLS_EN) {
	globalThis.__RCS_NLS_EN = table.slice();
	let lang = "en";
	try {
		lang = localStorage.getItem("rcs.lang") || "en";
	} catch (e) { /* 隐私模式读不到 localStorage，保持英文 */ }
	if (lang === "zh-Hans") {
		try {
			const res = await fetch("./rustcode/nls-zh.json", { cache: "force-cache" });
			const pairs = await res.json();
			if (Array.isArray(pairs)) {
				globalThis.__RCS_NLS_ZH = pairs;
				for (const pair of pairs) {
					const idx = pair[0];
					const zh = pair[1];
					if (idx >= 0 && idx < table.length && typeof zh === "string") {
						table[idx] = zh;
					}
				}
			}
		} catch (e) { /* 拉不到中文表就保持英文，不影响启动 */ }
	}
}
