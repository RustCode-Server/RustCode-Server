import base64, pathlib, re, sys

ic = base64.b64encode(open('/tmp/icon.webp', 'rb').read()).decode()
print('icon b64 len', len(ic))
if len(ic) < 1000:
    print('ERR icon too small'); sys.exit(1)

h = pathlib.Path('docs/index.html')
s = h.read_text(encoding='utf-8')
if 'data:image/webp;base64,' in s:
    print('SKIP already patched'); sys.exit(0)

anchor = '--r:22px;'
if anchor not in s: print('ERR anchor'); sys.exit(1)
s = s.replace(anchor, anchor + '\n    --logo:url("data:image/webp;base64,' + ic + '");', 1)

a2 = '.brand svg{width:38px;height:38px;flex:0 0 auto}'
if a2 not in s: print('ERR a2'); sys.exit(1)
s = s.replace(a2, a2 + '\n  .logo{width:38px;height:38px;border-radius:11px;flex:0 0 auto;background:var(--logo) center/contain no-repeat;box-shadow:0 0 0 1px rgba(255,255,255,.07)}\n  .logo.big{width:64px;height:64px;border-radius:16px}\n  .logo.tiny{width:24px;height:24px;border-radius:7px;opacity:.92}', 1)

a3 = '.brand svg{width:32px;height:32px}'
if a3 not in s: print('ERR a3'); sys.exit(1)
s = s.replace(a3, '.brand svg,.brand .logo{width:32px;height:32px}', 1)

pat = re.compile(r'<svg viewBox="0 0 100 100" aria-hidden="true">.*?</svg>', re.S)
ms = list(pat.finditer(s))
print('logo svg found', len(ms))
if len(ms) != 3: print('ERR logo count'); sys.exit(1)
reps = ['<div class="logo"></div>', '<div class="logo big"></div>', '<div class="logo tiny"></div>']
for m, r in reversed(list(zip(ms, reps))):
    s = s[:m.start()] + r + s[m.end():]

link = '<link rel="icon" type="image/webp" href="data:image/webp;base64,' + ic + '">'
s, n = re.subn(r'<link rel="icon" href="data:image/svg\+xml,[^"]*">', link, s, count=1)
if n != 1: print('ERR favicon', n); sys.exit(1)

h.write_text(s, encoding='utf-8')
print('OK bytes', len(s.encode()), '| div', s.count('<div'), s.count('</div>'), '| logo', s.count('class="logo'))
