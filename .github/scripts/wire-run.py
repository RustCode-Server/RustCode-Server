# 临时接线脚本：给 vcsapi.go / main.rs / index.html 各打一处补丁
import pathlib
import sys


def patch(path, old, new):
    p = pathlib.Path(path)
    s = p.read_text(encoding="utf-8")
    if new in s:
        print("already:", path)
        return
    n = s.count(old)
    if n != 1:
        sys.exit("%s: 期望 1 处，实际 %d 处" % (path, n))
    p.write_text(s.replace(old, new), encoding="utf-8")
    print("patched:", path)


patch(
    "src-go/vcsapi.go",
    '\tmux.HandleFunc("/api/vcs/", handleVCS)',
    '\tmux.HandleFunc("/api/vcs/", handleVCS)\n\tmux.HandleFunc("/api/run/", handleRun)',
)

patch(
    "src-rs/src/main.rs",
    'if path.starts_with("/api/vcs/") {',
    'if path.starts_with("/api/vcs/") || path.starts_with("/api/run/") {',
)

patch(
    "vscweb/index.html",
    '<script src="./rustcode/rustcode-egg.js"></script>',
    '<script src="./rustcode/rustcode-egg.js"></script>\n    <script src="./rustcode/rustcode-run.js"></script>',
)
