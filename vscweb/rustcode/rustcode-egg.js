/*
 * RustCode-Server :: rustcode-egg.js
 * 欢迎页上的彩蛋：按住鼠标（或用手指）在 Welcome 那一屏上画一个闭合的正方形，会掉进一局俄罗斯方块。
 *
 *   - 手势只认欢迎页（.gettingStartedContainer），写代码时不会误触；
 *   - pointermove 阶段就地判定：轨迹绕回起点、四个方向都走过、外框接近正方；
 *   - 判定成功后清掉刚选中的文字，铺一层全屏画布开始；
 *   - 触屏和鼠标同一套逻辑：底部一排大按钮，键盘 ← → ↑ ↓ 空格 也能用；
 *   - 退出按 Esc 或右上角的 ×，退出后编辑器照常使用。
 */
(function () {
	"use strict";

	if (window.__rustcodeEggInstalled) return;
	window.__rustcodeEggInstalled = true;

	var MIN_LEN = 140;      // 轨迹总长下限，防止手一抖就触发
	var CLOSE_DIST = 26;    // 收笔处离起点多近算闭合
	var MIN_SIDE = 46;      // 外框最小边长
	var ACC_EPS = 12;       // 累计到这么多像素才记一个方向，跟事件密度无关

	var active = false;
	var locked = false;     // 出现多个转向后接管触摸，避免继续滚动页面
	var startPt = null;
	var lastPt = null;
	var total = 0;
	var dirs = { up: false, down: false, left: false, right: false };
	var minX = 0, minY = 0, maxX = 0, maxY = 0;
	var accX = 0, accY = 0;
	var swallowClick = false; // 手势收笔那一刻会带出一记 click，别让欢迎页的按钮接住

	var overlay = null;
	var canvas = null;
	var ctx = null;
	var raf = 0;
	var state = null;
	var last = 0;

	/* ---------------- 手势 ---------------- */

	function reset() {
		active = false;
		locked = false;
		startPt = null;
		lastPt = null;
		total = 0;
		dirs = { up: false, down: false, left: false, right: false };
		minX = minY = maxX = maxY = 0;
		accX = 0;
		accY = 0;
	}

	// 只认欢迎页（Welcome 那一屏），编辑器画布和别的地方都不接管
	function inWelcome(node) {
		var el = node && node.nodeType === 1 ? node : node && node.parentElement;
		if (!el || !el.closest) return false;
		if (el.closest("#rcs-egg")) return false;
		return !!el.closest(".gettingStartedContainer");
	}

	function dirCount() {
		var n = 0;
		if (dirs.up) n++;
		if (dirs.down) n++;
		if (dirs.left) n++;
		if (dirs.right) n++;
		return n;
	}

	function isSquare(p) {
		if (total < MIN_LEN) return false;
		if (dirCount() < 4) return false;
		var dx = p.x - startPt.x;
		var dy = p.y - startPt.y;
		if (Math.sqrt(dx * dx + dy * dy) > CLOSE_DIST) return false;
		var w = maxX - minX;
		var h = maxY - minY;
		if (w < MIN_SIDE || h < MIN_SIDE) return false;
		var ratio = w / h;
		if (ratio < 0.72 || ratio > 1.4) return false;
		return true;
	}

	function onDown(e) {
		if (e.pointerType === "mouse" && e.button !== 0) return;
		if (!inWelcome(e.target)) return;
		reset();
		active = true;
		startPt = { x: e.clientX, y: e.clientY };
		lastPt = startPt;
		minX = maxX = startPt.x;
		minY = maxY = startPt.y;
	}

	function onMove(e) {
		if (!active) return;
		var p = { x: e.clientX, y: e.clientY };
		var dx = p.x - lastPt.x;
		var dy = p.y - lastPt.y;
		var d = Math.sqrt(dx * dx + dy * dy);
		if (d < 1) return;
		total += d;
		// 按累计位移记方向：指针事件密的时候单步只有几像素，按单步判会漏
		accX += dx;
		accY += dy;
		if (Math.abs(accX) >= ACC_EPS || Math.abs(accY) >= ACC_EPS) {
			if (Math.abs(accX) >= Math.abs(accY)) dirs[accX > 0 ? "right" : "left"] = true;
			else dirs[accY > 0 ? "down" : "up"] = true;
			accX = 0;
			accY = 0;
		}
		if (p.x < minX) minX = p.x;
		if (p.x > maxX) maxX = p.x;
		if (p.y < minY) minY = p.y;
		if (p.y > maxY) maxY = p.y;
		lastPt = p;
		if (dirCount() >= 3) locked = true;
		if (isSquare(p)) {
			active = false;
			swallowClick = true;
			try {
				window.getSelection().removeAllRanges();
			} catch (err) {
				/* 选区拿不到就算了 */
			}
			openGame();
		}
	}

	function onUp() {
		reset();
	}

	// 画完的收笔 click 直接吃掉
	document.addEventListener(
		"click",
		function (e) {
			if (!swallowClick) return;
			swallowClick = false;
			e.preventDefault();
			e.stopPropagation();
		},
		true
	);

	document.addEventListener("pointerdown", onDown, true);
	document.addEventListener("pointermove", onMove, true);
	document.addEventListener("pointerup", onUp, true);
	document.addEventListener("pointercancel", onUp, true);
	// 画到第三个方向就开始接管触摸，让手势能画完而不是把欢迎页滚走
	document.addEventListener(
		"touchmove",
		function (e) {
			if (active && locked && e.cancelable) e.preventDefault();
		},
		{ passive: false }
	);

	/* ---------------- 俄罗斯方块 ---------------- */

	var COLS = 10;
	var ROWS = 20;

	// 七种方块，矩阵里的数字就是颜色下标
	var SHAPES = [
		[[1, 1, 1, 1]],
		[[2, 2], [2, 2]],
		[[0, 3, 0], [3, 3, 3]],
		[[4, 0, 0], [4, 4, 4]],
		[[0, 0, 5], [5, 5, 5]],
		[[0, 6, 6], [6, 6, 0]],
		[[7, 7, 0], [0, 7, 7]]
	];

	var COLORS = ["", "#7aa2f7", "#e0af68", "#bb9af7", "#9ece6a", "#7dcfff", "#f7768e", "#ffa657"];

	function el(tag, cls, text) {
		var node = document.createElement(tag);
		if (cls) node.className = cls;
		if (text != null) node.textContent = text;
		return node;
	}

	function openGame() {
		if (overlay) return;

		overlay = el("div");
		overlay.id = "rcs-egg";
		overlay.innerHTML =
			'<div class="rcs-egg-bar">' +
			'  <span class="rcs-egg-title">俄罗斯方块</span>' +
			'  <span class="rcs-egg-score">0</span>' +
			'  <span class="rcs-egg-level">1 级</span>' +
			'  <span class="rcs-egg-tip">键盘 ← → ↑ ↓ 空格 · 触屏用下方按钮 · Esc 退出</span>' +
			'  <button class="rcs-egg-close" title="退出（Esc）"><span class="codicon codicon-close"></span></button>' +
			"</div>" +
			'<div class="rcs-egg-stage"><canvas class="rcs-egg-canvas"></canvas></div>' +
			'<div class="rcs-egg-pad">' +
			'  <button class="rcs-egg-key" data-k="left" title="左移">←</button>' +
			'  <button class="rcs-egg-key" data-k="rotate" title="旋转">↻</button>' +
			'  <button class="rcs-egg-key" data-k="right" title="右移">→</button>' +
			'  <button class="rcs-egg-key" data-k="down" title="下落">↓</button>' +
			'  <button class="rcs-egg-key wide" data-k="drop" title="直接落底">落底</button>' +
			"</div>" +
			'<div class="rcs-egg-over" hidden><div class="rcs-egg-over-text"></div><button class="rcs-egg-again">再来一局</button></div>';

		var style = document.createElement("style");
		style.textContent = [
			"#rcs-egg{position:fixed;inset:0;z-index:99999;display:flex;flex-direction:column;height:100vh;",
			"height:100dvh;background:rgba(11,13,19,.95);backdrop-filter:blur(6px);animation:rcs-egg-in .18s ease-out;}",
			"@keyframes rcs-egg-in{from{opacity:0}to{opacity:1}}",
			"#rcs-egg .rcs-egg-bar{display:flex;align-items:center;gap:12px;height:40px;padding:0 12px;flex:none;",
			"color:var(--vscode-foreground,#d7dae0);font-family:var(--vscode-font-family,system-ui);font-size:12px;}",
			"#rcs-egg .rcs-egg-title{font-weight:600;letter-spacing:.04em;}",
			"#rcs-egg .rcs-egg-score,#rcs-egg .rcs-egg-level{min-width:48px;padding:2px 8px;border-radius:10px;",
			"text-align:center;background:var(--vscode-badge-background,#3b3f4a);color:var(--vscode-badge-foreground,#fff);}",
			"#rcs-egg .rcs-egg-tip{flex:1 1 auto;color:var(--vscode-descriptionForeground,#8b93a1);",
			"overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
			"#rcs-egg .rcs-egg-close{flex:none;width:24px;height:24px;border:0;border-radius:5px;cursor:pointer;",
			"background:transparent;color:inherit;display:inline-flex;align-items:center;justify-content:center;}",
			"#rcs-egg .rcs-egg-close:hover{background:var(--vscode-toolbar-hoverBackground,rgba(255,255,255,.12));}",
			"#rcs-egg .rcs-egg-stage{flex:1 1 auto;min-height:0;display:flex;align-items:center;justify-content:center;padding:8px;}",
			"#rcs-egg canvas.rcs-egg-canvas{touch-action:none;display:block;}",
			"#rcs-egg .rcs-egg-pad{flex:none;display:flex;gap:8px;padding:8px 10px calc(10px + env(safe-area-inset-bottom,0px));",
			"justify-content:center;flex-wrap:nowrap;}",
			"#rcs-egg .rcs-egg-key{flex:1 1 0;min-width:0;max-width:104px;height:52px;border:1px solid rgba(255,255,255,.14);",
			"border-radius:8px;background:rgba(255,255,255,.07);color:#e6e9ef;font-size:19px;cursor:pointer;user-select:none;",
			"touch-action:manipulation;font-family:var(--vscode-font-family,system-ui);}",
			"#rcs-egg .rcs-egg-key.wide{flex:1.5 1 0;max-width:150px;font-size:14px;}",
			"@media (max-height:520px){#rcs-egg .rcs-egg-key{height:44px;font-size:17px;}}",
			"@media (max-width:560px){#rcs-egg .rcs-egg-tip{display:none;}#rcs-egg .rcs-egg-bar{height:36px;gap:8px;}}",
			"#rcs-egg .rcs-egg-key:active{background:rgba(255,255,255,.18);}",
			"#rcs-egg .rcs-egg-over[hidden]{display:none;}",
			"#rcs-egg .rcs-egg-over{position:absolute;inset:40px 0 0;display:flex;flex-direction:column;",
			"align-items:center;justify-content:center;gap:16px;color:#e6e9ef;font-family:var(--vscode-font-family,system-ui);",
			"background:rgba(11,13,19,.72);}",
			"#rcs-egg .rcs-egg-over-text{font-size:22px;font-weight:600;}",
			"#rcs-egg .rcs-egg-again{height:30px;padding:0 16px;border:0;border-radius:3px;cursor:pointer;",
			"background:var(--vscode-button-background,#0e639c);color:var(--vscode-button-foreground,#fff);font-size:12px;}"
		].join("");
		document.head.appendChild(style);
		document.body.appendChild(overlay);

		canvas = overlay.querySelector(".rcs-egg-canvas");
		ctx = canvas.getContext("2d");

		overlay.querySelector(".rcs-egg-close").addEventListener("click", closeGame);
		overlay.querySelector(".rcs-egg-again").addEventListener("click", startRound);

		bindPad();
		window.addEventListener("resize", fit);
		document.addEventListener("keydown", onKey, true);

		fit();
		startRound();
	}

	function closeGame() {
		if (raf) cancelAnimationFrame(raf);
		raf = 0;
		window.removeEventListener("resize", fit);
		document.removeEventListener("keydown", onKey, true);
		if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
		overlay = null;
		canvas = null;
		ctx = null;
		state = null;
	}

	// 底部按钮：按一下动一格，按住连发
	function bindPad() {
		var keys = overlay.querySelectorAll(".rcs-egg-key");
		for (var i = 0; i < keys.length; i++) {
			(function (btn) {
				var act = btn.getAttribute("data-k");
				var hold = 0;
				var timer = 0;
				function fire() {
					doAction(act);
				}
				btn.addEventListener("pointerdown", function (e) {
					e.preventDefault();
					fire();
					hold = setTimeout(function () {
						timer = setInterval(fire, act === "down" ? 70 : 110);
					}, 320);
				});
				function stop() {
					clearTimeout(hold);
					clearInterval(timer);
				}
				btn.addEventListener("pointerup", stop);
				btn.addEventListener("pointercancel", stop);
				btn.addEventListener("pointerleave", stop);
			})(keys[i]);
		}
	}

	function doAction(act) {
		if (!state || state.over) return;
		if (act === "left") shift(-1);
		else if (act === "right") shift(1);
		else if (act === "rotate") rotate();
		else if (act === "down") softDrop();
		else if (act === "drop") hardDrop();
		draw();
	}

	function onKey(e) {
		if (!overlay) return;
		if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			closeGame();
			return;
		}
		if (e.key === "ArrowLeft") {
			e.preventDefault();
			e.stopPropagation();
			doAction("left");
		} else if (e.key === "ArrowRight") {
			e.preventDefault();
			e.stopPropagation();
			doAction("right");
		} else if (e.key === "ArrowUp") {
			e.preventDefault();
			e.stopPropagation();
			doAction("rotate");
		} else if (e.key === "ArrowDown") {
			e.preventDefault();
			e.stopPropagation();
			doAction("down");
		} else if (e.key === " ") {
			e.preventDefault();
			e.stopPropagation();
			doAction("drop");
		}
	}

	/* ---------------- 规则 ---------------- */

	function fit() {
		if (!canvas || !state) return;
		var stage = canvas.parentNode;
		var dpr = window.devicePixelRatio || 1;
		var availW = Math.max(200, stage.clientWidth - 16);
		var availH = Math.max(240, stage.clientHeight - 16);
		var cell = Math.floor(Math.min(availH / ROWS, availW / (COLS + 5)));
		if (cell < 8) cell = 8;
		var w = cell * (COLS + 5);
		var h = cell * ROWS;
		canvas.style.width = w + "px";
		canvas.style.height = h + "px";
		canvas.width = Math.round(w * dpr);
		canvas.height = Math.round(h * dpr);
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		state.cell = cell;
		draw();
	}

	function emptyBoard() {
		var rows = [];
		for (var y = 0; y < ROWS; y++) {
			var row = [];
			for (var x = 0; x < COLS; x++) row.push(0);
			rows.push(row);
		}
		return rows;
	}

	function newPiece() {
		var idx = Math.floor(Math.random() * SHAPES.length);
		var m = SHAPES[idx].map(function (row) {
			return row.slice();
		});
		return { m: m, x: Math.floor((COLS - m[0].length) / 2), y: 0 };
	}

	function startRound() {
		state = { board: emptyBoard(), cur: newPiece(), next: newPiece(), score: 0, lines: 0, level: 1, over: false, dropAcc: 0, cell: 20 };
		overlay.querySelector(".rcs-egg-over").hidden = true;
		updateBar();
		fit();
		if (raf) cancelAnimationFrame(raf);
		last = 0;
		raf = requestAnimationFrame(loop);
	}

	function updateBar() {
		if (!overlay || !state) return;
		overlay.querySelector(".rcs-egg-score").textContent = String(state.score);
		overlay.querySelector(".rcs-egg-level").textContent = state.level + " 级";
	}

	function collide(m, ox, oy) {
		for (var y = 0; y < m.length; y++) {
			for (var x = 0; x < m[y].length; x++) {
				if (!m[y][x]) continue;
				var nx = ox + x;
				var ny = oy + y;
				if (nx < 0 || nx >= COLS || ny >= ROWS) return true;
				if (ny >= 0 && state.board[ny][nx]) return true;
			}
		}
		return false;
	}

	function shift(dx) {
		var c = state.cur;
		if (!collide(c.m, c.x + dx, c.y)) c.x += dx;
	}

	function rotate() {
		var c = state.cur;
		var m = c.m;
		var out = [];
		for (var x = 0; x < m[0].length; x++) {
			var row = [];
			for (var y = m.length - 1; y >= 0; y--) row.push(m[y][x]);
			out.push(row);
		}
		// 简单墙踢：原地不行就往左右各试一格
		var tries = [0, -1, 1, -2, 2];
		for (var i = 0; i < tries.length; i++) {
			if (!collide(out, c.x + tries[i], c.y)) {
				c.m = out;
				c.x += tries[i];
				return;
			}
		}
	}

	function softDrop() {
		var c = state.cur;
		if (!collide(c.m, c.x, c.y + 1)) c.y++;
		else lock();
	}

	function hardDrop() {
		var c = state.cur;
		while (!collide(c.m, c.x, c.y + 1)) c.y++;
		lock();
	}

	function lock() {
		var c = state.cur;
		for (var y = 0; y < c.m.length; y++) {
			for (var x = 0; x < c.m[y].length; x++) {
				if (!c.m[y][x]) continue;
				var ny = c.y + y;
				if (ny < 0) {
					finish();
					return;
				}
				state.board[ny][c.x + x] = c.m[y][x];
			}
		}
		clearLines();
		state.cur = state.next;
		state.next = newPiece();
		if (collide(state.cur.m, state.cur.x, state.cur.y)) finish();
		updateBar();
	}

	function clearLines() {
		var kept = [];
		var cleared = 0;
		for (var y = 0; y < ROWS; y++) {
			var full = true;
			for (var x = 0; x < COLS; x++) {
				if (!state.board[y][x]) {
					full = false;
					break;
				}
			}
			if (full) cleared++;
			else kept.push(state.board[y]);
		}
		while (kept.length < ROWS) {
			var row = [];
			for (var i = 0; i < COLS; i++) row.push(0);
			kept.unshift(row);
		}
		state.board = kept;
		if (cleared) {
			state.score += [0, 100, 300, 600, 1000][cleared] || 1000;
			state.lines += cleared;
			state.level = 1 + Math.floor(state.lines / 8);
			updateBar();
		}
	}

	function finish() {
		state.over = true;
		overlay.querySelector(".rcs-egg-over-text").textContent =
			"堆到顶了，得分 " + state.score + " · 消掉 " + state.lines + " 行";
		overlay.querySelector(".rcs-egg-over").hidden = false;
		draw();
	}

	/* ---------------- 主循环与绘制 ---------------- */

	function loop(ts) {
		if (!state) return;
		var dt = last ? Math.min(50, ts - last) : 16;
		last = ts;
		if (!state.over) {
			var interval = Math.max(90, 780 - (state.level - 1) * 70);
			state.dropAcc += dt;
			if (state.dropAcc >= interval) {
				state.dropAcc = 0;
				softDrop();
			}
			draw();
		}
		raf = requestAnimationFrame(loop);
	}

	function cellRect(cx, cy, color, alpha) {
		var cell = state.cell;
		var x = cx * cell;
		var y = cy * cell;
		ctx.globalAlpha = alpha == null ? 1 : alpha;
		ctx.fillStyle = color;
		ctx.fillRect(x + 1, y + 1, cell - 2, cell - 2);
		ctx.globalAlpha = 1;
		ctx.strokeStyle = "rgba(0,0,0,.35)";
		ctx.lineWidth = 1;
		ctx.strokeRect(x + 1.5, y + 1.5, cell - 3, cell - 3);
	}

	function draw() {
		var s = state;
		if (!s || !ctx) return;
		var cell = s.cell;
		var W = cell * (COLS + 5);
		var H = cell * ROWS;
		ctx.clearRect(0, 0, W, H);

		// 棋盘底
		ctx.fillStyle = "rgba(255,255,255,.028)";
		ctx.fillRect(0, 0, cell * COLS, H);
		ctx.strokeStyle = "rgba(255,255,255,.06)";
		ctx.lineWidth = 1;
		for (var gx = 1; gx < COLS; gx++) {
			ctx.beginPath();
			ctx.moveTo(gx * cell + 0.5, 0);
			ctx.lineTo(gx * cell + 0.5, H);
			ctx.stroke();
		}
		for (var gy = 1; gy < ROWS; gy++) {
			ctx.beginPath();
			ctx.moveTo(0, gy * cell + 0.5);
			ctx.lineTo(cell * COLS, gy * cell + 0.5);
			ctx.stroke();
		}

		// 已固定的方块
		for (var y = 0; y < ROWS; y++) {
			for (var x = 0; x < COLS; x++) {
				var v = s.board[y][x];
				if (v) cellRect(x, y, COLORS[v]);
			}
		}

		if (!s.over && s.cur) {
			var c = s.cur;
			var ghost = c.y;
			while (!collide(c.m, c.x, ghost + 1)) ghost++;
			for (var yy = 0; yy < c.m.length; yy++) {
				for (var xx = 0; xx < c.m[yy].length; xx++) {
					if (!c.m[yy][xx]) continue;
					if (ghost + yy >= 0) cellRect(c.x + xx, ghost + yy, COLORS[c.m[yy][xx]], 0.16);
				}
			}
			for (var y2 = 0; y2 < c.m.length; y2++) {
				for (var x2 = 0; x2 < c.m[y2].length; x2++) {
					if (!c.m[y2][x2]) continue;
					if (c.y + y2 >= 0) cellRect(c.x + x2, c.y + y2, COLORS[c.m[y2][x2]]);
				}
			}
		}

		// 右侧：下一个
		var px = cell * COLS + cell;
		ctx.fillStyle = "rgba(255,255,255,.55)";
		ctx.font = Math.max(10, Math.round(cell * 0.68)) + "px " + getComputedStyle(document.body).fontFamily;
		ctx.textAlign = "left";
		ctx.fillText("下一个", px, cell * 1.1);
		if (s.next) {
			for (var ny = 0; ny < s.next.m.length; ny++) {
				for (var nx = 0; nx < s.next.m[ny].length; nx++) {
					if (!s.next.m[ny][nx]) continue;
					var sx = px + nx * cell;
					var sy = cell * 1.7 + ny * cell;
					ctx.fillStyle = COLORS[s.next.m[ny][nx]];
					ctx.fillRect(sx + 1, sy + 1, cell - 2, cell - 2);
				}
			}
		}
	}
})();
