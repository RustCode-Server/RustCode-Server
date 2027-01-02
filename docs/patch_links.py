import io

p = 'docs/index.html'
s = io.open(p, encoding='utf-8').read()

pairs = [
    ("var OWNER = 'oranedev-boop', REPO = 'Rust-Code-Server';",
     "var OWNER = 'RustCode-Server', REPO = 'RustCode-Server';"),
    ("https://github.com/oranedev-boop/Rust-Code-Server",
     "https://github.com/RustCode-Server/RustCode-Server"),
    ("{ tag:'v0.10', date:'2026-12-24', ids:OLD2 }",
     "{ tag:'v0.10', date:'2026-12-24', ids:[] }"),
    ("'<span class=\"cnt\">' + (miss ? ids.length + ' / ' + NEW7.length + ' 个文件' : NEW7.length + ' 个文件') + '</span>' +",
     "'<span class=\"cnt\">' + (ids.length === 0 ? '该版未发布资产' : (miss ? ids.length + ' / ' + NEW7.length + ' 个文件' : NEW7.length + ' 个文件')) + '</span>' +"),
    ("仓库里全部 12 个发布版本都在下面，点开任意一版就能直接下到它当时的包。",
     "仓库里全部 12 个 tag 都在下面，其中 11 个版本已经带齐包，点开任意一行就能直接下到它当时的文件。"),
    ("v0.10 只有两个。", "v0.10 只保留了 tag、包未重建。"),
]

for a, b in pairs:
    n = s.count(a)
    print(('OK   ' if n == 1 else 'MISS ') + str(n) + '  ' + a[:46])
    s = s.replace(a, b)

io.open(p, 'w', encoding='utf-8').write(s)
print('oranedev-boop left:', s.count('oranedev-boop'))
print('new repo refs:', s.count('RustCode-Server/RustCode-Server'))
