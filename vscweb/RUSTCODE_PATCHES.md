# vscweb/ 修改记录（RUSTCODE_PATCHES）

本文件记录 RustCode-Server 对 VS Code Web 原版产物做的**全部**修改。除本文件列出的内容外，`vscweb/` 是原样使用。

## 0. 基线

| 项目 | 值 |
| --- | --- |
| 来源 | `https://github.com/oranedev-boop/code-web-server`（单 commit `79fea16 add code-oss web files`） |
| 内容 | VS Code Web 的**未压缩、未混淆**构建产物（`out/vs/workbench/workbench.web.main.internal.js`，约 28.7 MB） |
| 上游版本 | `package.json` 中 `code-oss` 版本为 `1.107.0` |
| 许可证 | MIT（VS Code 本体） |

因为是不混淆的构建产物，补丁可以直接打在真实函数体上，不需要重写 VS Code，也不需要额外覆盖一层浮窗终端。

## 1. 修改文件清单

| # | 文件 | 修改方式 | 目的 |
| --- | --- | --- | --- |
| 1 | `vscweb/out/vs/workbench/workbench.web.main.internal.js` | 在 `RemoteTerminalBackendContribution` 构造函数中插入一个 `else` 分支（1 处，3 行） | 在没有 `remoteAuthority` 的纯本地场景下也注册 pty 后端 |
| 2 | `vscweb/out/vs/workbench/workbench.web.main.internal.js` | 在 bundle **末尾**内联 `vscweb/rustcode/rustcode-pty-bridge.js`（约 480 行） | 提供 `RustcodeTerminalBackend` / `RustcodePty`，通过 `/ws/pty` 与 Rust 通信 |
| 3 | `vscweb/rustcode/rustcode-pty-bridge.js` | 新增文件（补丁源码，不直接被浏览器加载） | 上一条的源码，便于审阅与版本管理 |
| 4 | `vscweb/index.html` | 在 workbench 启动脚本后追加两行 `<script>`（`rustcode-vcs.js`、`rustcode-egg.js`） | 挂载源代码管理视图与欢迎页彩蛋 |
| 5 | `vscweb/rustcode/rustcode-vcs.js` | 新增文件（约 970 行，独立脚本，不碰 bundle） | 接管原生 SCM 视图：克隆（git/svn）、提交、打标签、推送/更新、切换仓库、欢迎页克隆入口 |
| 6 | `vscweb/rustcode/rustcode-egg.js` | 新增文件（约 580 行，独立脚本，不碰 bundle） | 欢迎页上画正方形进俄罗斯方块 |

`index.html` 只追加了第 4 行的两条 `<script>`，其余未动。其中的 `{{WORKBENCH_WEB_CONFIGURATION}}` / `{{WORKBENCH_AUTH_SESSION}}` 占位符由 Rust 在返回 HTML 时替换（见 `src-rs/src/http.rs::render_index`）。

## 2. 注入点 1：注册本地 pty 后端

**上游对应文件**：`src/vs/workbench/contrib/terminal/browser/remoteTerminalBackend.ts`（`RemoteTerminalBackendContribution`）
**修改原因**：原版只有在 `connection?.remoteAuthority` 存在时才注册终端后端；纯 Web 本地场景下 `TerminalService` 的 `isProcessSupportRegistered` 为 false，Terminal 标签不可用。

补丁前：

```js
      terminalInstanceService.didRegisterBackend(backend);
    }
  }
};
```

补丁后：

```js
      terminalInstanceService.didRegisterBackend(backend);
    } else {
      __rustcodeRegisterLocalPtyBackend(instantiationService, terminalInstanceService);
    }
  }
};
```

`__rustcodeRegisterLocalPtyBackend` 是内联在 bundle 末尾的函数声明（函数声明会提升，因此可以在此处调用）。它做三件事：

1. `Registry.as(TerminalExtensions.Backend).registerTerminalBackend(backend)`（`remoteAuthority` 为 `undefined`，即注册为本地后端）；
2. `terminalInstanceService.didRegisterBackend(backend)`；
3. `ITerminalService.registerProcessSupport(true)`，打开原版终端支持开关。

## 3. 注入点 2：内联桥接实现

**上游对应文件**：
- `src/vs/workbench/contrib/terminal/common/basePty.ts`（`BasePty`）
- `src/vs/workbench/contrib/terminal/browser/remotePty.ts`（`RemotePty` 的接口形状参考）
- `src/vs/workbench/contrib/terminal/browser/terminalProcessManager.ts`（调用约定参考）

**修改原因**：VS Code 的终端流程是 `TerminalProcessManager` → `backend.createProcess(...)` → `IPty`（`onProcessData` / `onProcessReady` / `onProcessExit` / `input` / `resize` / `shutdown`）。只要提供一个形状一致的 `IPty` 与 backend，原版 UI（底部 Panel、Terminal 标签、拆分、关闭、xterm.js）全部照常工作，无需改 UI。

关键点：

- `class RustcodePty extends BasePty`：复用原版属性与事件约定；
- `handleData({ data, trackCommit: true })`：把数据交给原版渲染管线（xterm.js）；
- `resize(cols, rows)`：面板尺寸变化时发 `pty.resize`；
- `shutdown()`：发 `pty.close`；
- 输出使用 `TextDecoder(..., { stream: true })`，跨数据块的 UTF-8 多字节序列不会被截断。

## 4. 如何重新应用 / 回滚

```bash
# 重新应用（幂等，会先移除旧补丁再写入新补丁）
./dist/rustcode-patch

# 完全回滚：重新拉取干净的 vscweb
rm -rf vscweb && git clone --depth 1 https://github.com/oranedev-boop/code-web-server.git vscweb && rm -rf vscweb/.git
```

补丁内容以 `/* RUSTCODE-PATCH-BEGIN` 与 `/* RUSTCODE-PATCH-END */` 包裹，可用 `grep -n "RUSTCODE-PATCH" vscweb/out/vs/workbench/workbench.web.main.internal.js` 快速定位。

## 5. 源代码管理视图（rustcode-vcs.js）

**目标**：把克隆、提交、打标签、推送这些操作放进 VS Code 原生的「源代码管理」视图——活动栏第三个分支图标那一栏，跟原版长在一起，而不是另立浮动面板。

**为什么不改 bundle**：`workbench.web.main.internal.js` 是 28.7 MB 单文件，往里塞业务界面难维护也难回滚。界面做成独立脚本，由 `vscweb/index.html` 末尾一行 `<script src="./rustcode/rustcode-vcs.js">` 挂载，bundle 不受影响。

**挂载方式**：Web 版没有 git 扩展宿主（`vscode.git-base` 激活会失败），但原生 SCM 视图容器是存在的。脚本取 `#workbench.view.scm`，把它内部的 `.monaco-pane-view` 与空态的 `.empty-pane-message-area` 置为 `display:none`，再把 `#rcs-root` 追加进 viewlet，占住原生视图的内容区。VS Code 重绘会换掉节点，所以用 `MutationObserver(document.body, {subtree:true})` 加 400ms 轮询兜底重挂。

**外观**：只用 `--vscode-*` 变量和原生 codicon，不写死颜色和字号。
- 仓库行：`codicon-source-control` + 分支名 + 短提交 + 「切换仓库」(`codicon-repo`) / 「刷新」(`codicon-sync`) 两个图标按钮，第二行是工作目录与远端地址。
- 提交输入框（`Ctrl+Enter` 提交），下面「提交」（`--vscode-button-background` 主按钮）+ 「克隆仓库」（次级）。
- 「更改 N」分组：N 用原生 `.badge` 同步到活动栏图标；标题行右侧是「全部暂存」(`codicon-check-all`)；列表按 `--vscode-gitDecoration-modifiedResourceForeground` 一类变量上色，`M`/`A`/`D`/`U` 各一色，点击复制文件路径。
- 「版本」分组：标签名输入 + 打标签；推送 / 更新、初始化、重载页面；下面是最近的版本。
- 「输出」分组：真实命令的 stdout/stderr，失败时整段标红。
- 三个分组标题都可折叠（`codicon-chevron-down` / `chevron-right`）。

**欢迎页入口**：在 `.gettingStartedContainer .start-container ul` 末尾追加两条和原版同款的原生链接按钮——`Clone Git Repository...` / `Clone SVN Repository...`，`codicon-cloud-download` / `codicon-server` 图标，高度与现有 `New File...` 一致。点击先点活动栏的 SCM 图标切过去，再展开克隆区、预选类型、聚焦 URL。

**真实执行，不是模拟**：复用页面已有的 `/ws/pty`（和终端同一条链路），开一个 id 为 `rustcode-vcs` 的隐藏会话，命令在里面真的跑。后端（Rust/Go）一行未改，分发包结构与 `instscript/install.sh` 都不受影响。默认调用**本机**的 `git` / `svn`，用本机已有的配置与凭据，脚本自身不保存任何 token。

**执行协议**：每条命令包成

```sh
printf "\001B<seq>\001"; ( <cmd> ) 2>&1; printf "\001E<seq>%s\001" "$?"; echo
```

`\001`（SOH）不会出现在正常输出里，前后界桩都能精确匹配，退出码由 `$?` 带回。会话建立后先 `stty -echo` 关回显，读取后再剥掉 ANSI 与控制字符。

**动作与真实命令**

| 动作 | Git 仓库 | SVN 工作副本 |
| --- | --- | --- |
| 克隆 | `git clone -- <url> <dir>` | `svn checkout <url> <dir>`（先 `command -v svn` 预检） |
| 读取状态 | `git rev-parse` / `status --porcelain=v1 -uall` / `tag --list` / `remote get-url` | `svn info`（`--show-item`）/ `svn status` |
| 提交 | `git add -A` 后 `git commit -m`，未配身份时 `-c user.name/user.email` 兜底 | `svn add --force .` 后 `svn commit -m` |
| 打标签 | `git tag -a <name> -m <name>` | `svn copy <remote> <remote>/tags/<name>` |
| 推送 | `git push --tags` | 变「更新」，执行 `svn update` |
| 初始化 | `git init -q` | 不适用（SVN 用检出） |

**工作目录**：首次连上时取终端 `pwd`（即 `terminal.cwd`）作为基准目录，之后不再被覆盖；克隆完成后把当前仓库目录指向新检出的子目录，并在下一级自动发现含 `.git` / `.svn` 的目录，供「切换仓库」选择。

**边界**：只管工作目录内仓库的内容与版本，不替用户保存凭据；推送要凭据时由用户自行决定是否在终端里输入。缺 `svn` 客户端时直接提示 Termux / Debian 系各自的安装命令。

**回滚**：删掉 `vscweb/rustcode/rustcode-vcs.js`，并移除 `index.html` 里那行 `<script>`；bundle 未受影响，页面回到原生空态。


## 6. 欢迎页彩蛋（rustcode-egg.js）

**玩法**：在欢迎页那一屏（Start / Recent / Walkthroughs 所在页面）按住鼠标或用手指画一个闭合的正方形，直接进一局俄罗斯方块。写代码时不会误触，因为手势只认 `.gettingStartedContainer` 里面。

**手势判定**：不等待 pointerup，在 `pointermove` 里就地判，四条一起满足才触发。

| 条件 | 值 | 目的 |
| --- | --- | --- |
| 轨迹总长 | ≥ 140px | 手一抖不算 |
| 四个方向 | ↑ ↓ ← → 都出现过 | 排除来回直线、圈成圆 |
| 收笔位置 | 距起点 ≤ 26px | 必须闭合 |
| 外框 | 两边均 ≥ 46px，宽高比 0.72–1.4 | 必须接近正方 |

方向不是按单次事件位移判的（指针事件密的时候单步只有几像素，会一个方向都记不到），而是累计位移到 12px 才落一个方向，跟事件频率无关。

**和页面其它操作的冲突**：画到第三个方向时接管 `touchmove`（`preventDefault`），否则手机上画横边会把欢迎页滚走；触发后吞掉紧跟的那一记 `click`，避免手势起点落在 `New File...` 之类按钮上被附带点开；收笔时清掉拖动选中的文字。

**方块规则**：10×20 棋盘，七种方块，旋转是矩阵转置 + 反向行，转不动就做 ±1 / ±2 的墙踢；有幽灵落点、下一个预览、每消 8 行升一级（起始 780ms 一格，每级 -70ms，下限 90ms），计分 100 / 300 / 600 / 1000。

**操作**：键盘 `←` `→` 移动、`↑` 旋转、`↓` 软降、`空格` 落底、`Esc` 退出；触屏底部五个按钮（`←` `↻` `→` `↓` `落底`），按一下走一格，按住 320ms 后连发。

**回滚**：删掉 `vscweb/rustcode/rustcode-egg.js`，并移除 `index.html` 里那行 `<script>`。


## 附：非 bundle 的资产替换

| 文件 | 修改原因 | 对应上游文件 |
| --- | --- | --- |
| `vscweb/favicon.ico` | 换成项目商标，多尺寸 16/32/48/64/128/256 | Code-OSS Web `favicon.ico` |
| `vscweb/code-192.png` | 同上（PWA 图标 + `apple-touch-icon`） | Code-OSS Web `code-192.png` |
| `vscweb/code-512.png` | 同上（PWA 图标） | Code-OSS Web `code-512.png` |
| `vscweb/manifest.json` | `name`/`short_name` 改为 `RustCode-Server`/`RustCode` | Code-OSS Web `manifest.json` |
| `vscweb/rustcode/brand/logo-master.png` | 新增：商标主图（938×938） | 无（本项目自有资源） |

这些文件是**同名覆盖**，`index.html`（`rel="icon"`、`rel="apple-touch-icon"`）与 `manifest.json` 的 `src` 均无需改动，因此不涉及 bundle 内的代码注入。
