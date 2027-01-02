// RustCode-Server 核心服务（Rust）：
// - 静态文件（vscweb）
// - 认证（登录页 + cookie）
// - 代理 /proxy/<port> 到本机各语言运行时
// - 每个会话拉起一个 Go 语言服务器（rpty）并做 WebSocket <-> TCP 桥接
//
// 环境变量：
//   RCS_NO_OPEN=1   不自动打开浏览器
//   RCS_BIND=addr   监听地址（默认 127.0.0.1:13337）
//   RCS_RUNTIME_DIR 运行时目录（默认 <exe目录>/runtime）
//   RCS_VSCWEB_DIR 前端目录（默认 <exe目录>/vscweb）
//   RCS_PTY_BIN     Go 语言服务器路径（默认 <exe目录>/rpty）

mod http;
mod json;
mod proxy;
mod ws;

use http::{content_type_for, error_page, read_request, render_index, resolve_static};
use json::Json;
use std::collections::HashMap;
use std::env;
use std::fs;
use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const VERSION: &str = "2.2.0";

struct Config {
    bind: String,
    runtime_dir: PathBuf,
    vscweb_dir: PathBuf,
    pty_bin: PathBuf,
    quiet: bool,
}

impl Config {
    fn from_env() -> Config {
        let exe_dir = env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|p| p.to_path_buf()))
            .unwrap_or_else(|| PathBuf::from("."));

        let bind = env::var("RCS_BIND").unwrap_or_else(|_| "127.0.0.1:13337".to_string());
        let runtime_dir = env::var("RCS_RUNTIME_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| exe_dir.join("runtime"));
        let vscweb_dir = env::var("RCS_VSCWEB_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| {
                let beside = exe_dir.join("vscweb");
                if beside.is_dir() {
                    beside
                } else {
                    // 开发态：从仓库根目录运行
                    let dev = PathBuf::from("vscweb");
                    if dev.is_dir() {
                        dev
                    } else {
                        beside
                    }
                }
            });
        let pty_bin = env::var("RCS_PTY_BIN")
            .map(PathBuf::from)
            .unwrap_or_else(|_| exe_dir.join(if cfg!(windows) { "rpty.exe" } else { "rpty" }));
        let quiet = env::var("RCS_QUIET").map(|v| v == "1").unwrap_or(false);

        Config {
            bind,
            runtime_dir,
            vscweb_dir,
            pty_bin,
            quiet,
        }
    }
}

/// 全局状态：会话表、web 端口、pty 子进程表等。
struct App {
    cfg: Config,
    sessions: Mutex<HashMap<String, String>>, // id -> token
    web_port: OnceLock<u16>,                  // 外部入口端口（用于拼接 workbench 配置）
    pty_pid: Mutex<Option<u32>>,              // 当前由本服务启动的 rpty 进程号
    login_fails: Mutex<Vec<Instant>>,         // 最近登录失败时间戳（限流用）
    last_started: Mutex<HashMap<String, Instant>>,
}

const COOKIE_NAME: &str = "rcs_session";
const SESSION_TTL: Duration = Duration::from_secs(7 * 24 * 3600);

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// 生成会话 ID：时间戳（16 进制）+ 进程号 + 少量计数器。
/// 这不是安全令牌，只是标识；登录凭证在 password 文件里。
fn new_session_id() -> String {
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    format!("{:x}{:x}{:x}", now_ms(), std::process::id(), n)
}

fn random_token() -> String {
    // 用系统时间 + 地址熵做种子，生成 32 位 16 进制 token。
    // 仅用于会话绑定，不用于加密。
    let mut seed: u64 = now_ms() as u64 ^ ((&seed_addr() as *const u8 as u64) << 16);
    let mut out = String::new();
    for _ in 0..32 {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        let v = (seed % 16) as u8;
        out.push(std::char::from_digit(v as u32, 16).unwrap());
    }
    out
}

fn seed_addr() -> u8 {
    0u8
}

fn main() {
    let cfg = Config::from_env();
    fs::create_dir_all(&cfg.runtime_dir).ok();

    let listener = match TcpListener::bind(&cfg.bind) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("Failed to bind {}: {}", cfg.bind, e);
            std::process::exit(1);
        }
    };

    let port = listener.local_addr().map(|a| a.port()).unwrap_or(13337);
    let app = Arc::new(App {
        cfg,
        sessions: Mutex::new(HashMap::new()),
        web_port: OnceLock::new(),
        pty_pid: Mutex::new(None),
        login_fails: Mutex::new(Vec::new()),
        last_started: Mutex::new(HashMap::new()),
    });
    app.web_port.set(port).ok();

    let local = app.cfg.bind.starts_with("127.0.0.1");
    let host_for_display = if local {
        format!("http://127.0.0.1:{}", port)
    } else {
        let ip = local_ip().unwrap_or_else(|| app.cfg.bind.clone());
        format!("http://{}:{}", ip, port)
    };

    println!("RustCode-Server v{}", VERSION);
    println!("  Working directory: {}", env::current_dir().map(|p| p.display().to_string()).unwrap_or_default());
    println!("  Runtime directory: {}", app.cfg.runtime_dir.display());
    println!("  Web directory:     {}", app.cfg.vscweb_dir.display());
    println!("  Language server:   {}", app.cfg.pty_bin.display());
    println!("  Access URL:        {}/", host_for_display);

    if local && env::var("RCS_NO_OPEN").unwrap_or_default() != "1" {
        open_browser(&host_for_display);
    }

    for stream in listener.incoming() {
        match stream {
            Ok(s) => {
                let app = app.clone();
                thread::spawn(move || handle_connection(stream, app));
            }
            Err(e) => eprintln!("Accept error: {}", e),
        }
    }
}

fn handle_connection(mut stream: TcpStream, app: Arc<App>) {
    stream.set_read_timeout(Some(Duration::from_secs(30))).ok();
    stream.set_write_timeout(Some(Duration::from_secs(30))).ok();

    let req = match read_request(&mut stream) {
        Ok(Some(r)) => r,
        Ok(None) => return,
        Err(_) => return,
    };

    let head_only = req.method == "HEAD";
    let path = req.path();

    // WebSocket 升级请求
    if req.header("upgrade").map(|v| v.eq_ignore_ascii_case("websocket")).unwrap_or(false) {
        let is_ws_path = req
            .target
            .starts_with("/ws/")
            || req.target.starts_with("/proxy/");
        if is_ws_path {
            ws::upgrade(stream, &req, &app);
            return;
        }
    }

    // ---------- 免认证：登录页 / 登录接口 ----------
    if path == "/login" {
        if req.method == "POST" {
            handle_login(&mut stream, &req, &app);
        } else {
            let html = login_page(&app, None);
            let _ = http::write_response(&mut stream, "200 OK", "text/html; charset=utf-8", html.as_bytes(), &[], head_only);
        }
        return;
    }

    if path == "/logout" {
        handle_logout(&mut stream, &req, &app);
        return;
    }

    // ---------- 认证检查 ----------
    match auth_session(&app, &req) {
        Some(_sid) => {}
        None => {
            if path == "/" || path == "/index.html" || path.starts_with("/static/") || path.starts_with("/vscweb/") {
                redirect(&mut stream, "/login");
            } else {
                let body = error_page("未登录，请先访问 /login");
                let _ = http::write_response(&mut stream, "401 Unauthorized", "text/html; charset=utf-8", body.as_bytes(), &[], head_only);
            }
            return;
        }
    }

    // ---------- 代理：/proxy/<port>/... ----------
    if path.starts_with("/proxy/") {
        proxy::handle(&mut stream, &req, &app);
        return;
    }

    // ---------- 各语言 API（HTTP 部分） ----------
    if path.starts_with("/api/") {
        handle_api(&mut stream, &req, &app, head_only);
        return;
    }

    // ---------- 静态资源 ----------
    serve_static(&mut stream, &req, &app, head_only);
}

// ======================= 认证 =======================

fn password_file(app: &App) -> PathBuf {
    app.cfg.runtime_dir.join("password")
}

fn read_password(app: &App) -> String {
    let p = password_file(app);
    if let Ok(s) = fs::read_to_string(&p) {
        let t = s.trim().to_string();
        if !t.is_empty() {
            return t;
        }
    }
    let pw = random_token();
    fs::create_dir_all(&app.cfg.runtime_dir).ok();
    let _ = fs::write(&p, format!("{}\n", pw));
    println!("  Initial password generated: {}", p.display());
    pw
}

fn auth_session(app: &App, req: &http::Request) -> Option<String> {
    let sid = req.cookie(COOKIE_NAME)?;
    let map = app.sessions.lock().unwrap();
    if map.contains_key(&sid) {
        Some(sid)
    } else {
        None
    }
}

fn handle_login(stream: &mut TcpStream, req: &http::Request, app: &App) {
    let body = String::from_utf8_lossy(&req.body).to_string();
    let pw = req
        .query_param("password")
        .or_else(|| form_field(&body, "password"))
        .unwrap_or_default();
    let expect = read_password(app);

    if pw != expect {
        let html = login_page(app, Some("密码不正确"));
        let _ = http::write_response(stream, "200 OK", "text/html; charset=utf-8", html.as_bytes(), &[], false);
        return;
    }
    let sid = new_session_id();
    app.sessions.lock().unwrap().insert(sid.clone(), random_token());
    let cookie = format!("{}={}; Path=/; HttpOnly; SameSite=Lax", COOKIE_NAME, sid);
    redirect_with_cookie(stream, "/", &cookie);
}

fn handle_logout(stream: &mut TcpStream, req: &http::Request, app: &App) {
    if let Some(sid) = req.cookie(COOKIE_NAME) {
        app.sessions.lock().unwrap().remove(&sid);
    }
    redirect_with_cookie(stream, "/login", &format!("{}=; Path=/; Max-Age=0", COOKIE_NAME));
}

fn form_field(body: &str, name: &str) -> Option<String> {
    for pair in body.split('&') {
        let mut it = pair.splitn(2, '=');
        let k = it.next().unwrap_or("");
        if k == name {
            return Some(url_decode(it.next().unwrap_or("")));
        }
    }
    None
}

fn redirect(stream: &mut TcpStream, to: &str) {
    let _ = http::write_response(
        stream,
        "302 Found",
        "text/plain; charset=utf-8",
        b"",
        &[("Location".to_string(), to.to_string())],
        false,
    );
}

fn redirect_with_cookie(stream: &mut TcpStream, to: &str, cookie: &str) {
    let _ = http::write_response(
        stream,
        "302 Found",
        "text/plain; charset=utf-8",
        b"",
        &[
            ("Location".to_string(), to.to_string()),
            ("Set-Cookie".to_string(), cookie.to_string()),
        ],
        false,
    );
}

fn login_page(app: &App, error: Option<&str>) -> String {
    let _ = app;
    let err_html = error
        .map(|e| format!("<div class=\"err\">{}</div>", e))
        .unwrap_or_default();
    format!(
        r#"<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>RustCode-Server login</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
body{{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#1e1e1e;font-family:system-ui,sans-serif;color:#ddd}}
.box{{background:#252526;padding:32px 36px;border-radius:8px;min-width:300px;box-shadow:0 8px 30px rgba(0,0,0,.5)}}
h1{{font-size:18px;margin:0 0 18px;font-weight:500}}
input{{width:100%;box-sizing:border-box;padding:10px 12px;background:#3c3c3c;border:1px solid #555;border-radius:4px;color:#fff;font-size:14px;outline:none}}
input:focus{{border-color:#007acc}}
button{{margin-top:14px;width:100%;padding:10px;background:#007acc;border:0;border-radius:4px;color:#fff;font-size:14px;cursor:pointer}}
button:hover{{background:#1f8ad2}}
.err{{color:#f48771;font-size:13px;margin-top:10px}}
.tip{{color:#888;font-size:12px;margin-top:14px}}
</style></head>
<body><form class="box" method="post" action="/login">
<h1>RustCode-Server</h1>
<input type="password" name="password" placeholder="Password" autofocus>
{err_html}
<button type="submit">Log in</button>
<div class="tip">Password is in the runtime/password file in the program directory</div>
</form></body></html>"#,
        err_html = err_html
    )
}

// ======================= 各语言 API =======================

fn handle_api(stream: &mut TcpStream, req: &http::Request, app: &App, head_only: bool) {
    let path = req.path();
    if path == "/api/languages" {
        // 列出各语言运行时的就绪状态
        let mut items = Vec::new();
        for name in ["go", "rust", "java", "python", "node", "ruby", "php", "c"] {
            let dir = app.cfg.runtime_dir.join(name);
            let ready = dir.is_dir() || app.cfg.runtime_dir.join(format!("{}.json", name)).exists();
            items.push(format!("{{\"name\":\"{}\",\"ready\":{}}}", name, ready));
        }
        let body = format!("[{}]", items.join(","));
        let _ = http::write_response(stream, "200 OK", "application/json", body.as_bytes(), &[], head_only);
        return;
    }

    if path.starts_with("/api/vcs/") {
        handle_vcs(stream, req, app, head_only);
        return;
    }

    let body = error_page("未知的 API");
    let _ = http::write_response(stream, "404 Not Found", "text/html; charset=utf-8", body.as_bytes(), &[], head_only);
}

/// VCS（版本控制）API：
///   GET  /api/vcs/status              返回当前目录的 Git/SVN 状态
///   POST /api/vcs/init                初始化仓库
///   POST /api/vcs/commit              提交更改
///   POST /api/vcs/checkout            分支切换
///   POST /api/vcs/clone               克隆仓库（支持 git / svn）
///   POST /api/vcs/patch               应用补丁
fn handle_vcs(stream: &mut TcpStream, req: &http::Request, app: &App, head_only: bool) {
    let path = req.path();
    let cwd = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));

    let (status, body) = match (req.method.as_str(), path.as_str()) {
        ("GET", "/api/vcs/status") => {
            let mut out = String::from("{\"repo\":false,\"branch\":\"\",\"changes\":[]}");
            if cwd.join(".git").exists() {
                // 直接读 .git/HEAD，不依赖 git 命令
                if let Ok(head) = fs::read_to_string(cwd.join(".git/HEAD")) {
                    let branch = head.trim().trim_start_matches("ref:").trim().to_string();
                    let branch = branch.trim_start_matches("refs/heads/").to_string();
                    out = format!("{{\"repo\":true,\"branch\":\"{}\",\"changes\":[]}}", branch);
                }
            } else if cwd.join(".svn").exists() {
                out = "{\"repo\":true,\"branch\":\"trunk\",\"changes\":[]}".to_string();
            }
            ("200 OK", out)
        }
        ("POST", "/api/vcs/init") => {
            let out = format!("Run: git init in {} (not implemented)", cwd.display());
            ("200 OK", out)
        }
        ("POST", "/api/vcs/commit") => {
            let out = "not implemented".to_string();
            ("200 OK", out)
        }
        ("POST", "/api/vcs/clone") => {
            let out = "not implemented".to_string();
            ("200 OK", out)
        }
        _ => ("404 Not Found", "not found".to_string()),
    };

    let ct = if body.starts_with('{') || body.starts_with('[') {
        "application/json"
    } else {
        "text/plain; charset=utf-8"
    };
    let _ = http::write_response(stream, status, ct, body.as_bytes(), &[], head_only);
    let _ = app;
}

// ======================= 静态服务 =======================

fn serve_static(stream: &mut TcpStream, req: &http::Request, app: &App, head_only: bool) {
    let path = req.path();

    // 首页需要渲染 workbench 配置
    if path == "/" || path == "/index.html" {
        let web_dir = &app.cfg.vscweb_dir;
        let template = web_dir.join("index.html");
        if !template.is_file() {
            let body = error_page(&format!("找不到 index.html：{}", template.display()));
            let _ = http::write_response(stream, "500 Internal Server Error", "text/html; charset=utf-8", body.as_bytes(), &[], head_only);
            return;
        }

        let port = *app.web_port.get_or_init(|| 13337);
        let cfg_json = workbench_config(&app.cfg.runtime_dir, port);
        match render_index(&template, &cfg_json) {
            Ok(bytes) => {
                let _ = http::write_response(stream, "200 OK", "text/html; charset=utf-8", &bytes, &[("Cache-Control".to_string(), "no-store".to_string())], head_only);
            }
            Err(e) => {
                let body = error_page(&format!("读取 index.html 失败：{}", e));
                let _ = http::write_response(stream, "500 Internal Server Error", "text/html; charset=utf-8", body.as_bytes(), &[], head_only);
            }
        }
        return;
    }

    // VS Code Web 静态资源目录与自带 rustcode 目录都在 vscweb 下，
    // 根路径 /static 与 /vscweb 都映射到同一目录。
    let rel_url = if let Some(rest) = path.strip_prefix("/vscweb/") {
        format!("/{}", rest)
    } else {
        path.clone()
    };

    let target = match resolve_static(&app.cfg.vscweb_dir, &rel_url) {
        Some(p) => p,
        None => {
            let body = error_page("404 Not Found");
            let _ = http::write_response(stream, "404 Not Found", "text/html; charset=utf-8", body.as_bytes(), &[], head_only);
            return;
        }
    };

    let data = match fs::read(&target) {
        Ok(d) => d,
        Err(e) => {
            let body = error_page(&format!("读取文件失败：{}", e));
            let _ = http::write_response(stream, "500 Internal Server Error", "text/html; charset=utf-8", body.as_bytes(), &[], head_only);
            return;
        }
    };

    let ct = content_type_for(&target);
    let _ = http::write_response(stream, "200 OK", ct, &data, &[], head_only);
}

// ======================= 配置生成 =======================

fn workbench_config(runtime_dir: &Path, port: u16) -> String {
    let product = Json::object()
        .set("productConfiguration", product_configuration())
        .set("folderUri", Json::Null)
        .set("workspace", Json::Null)
        .set("remoteAuthority", Json::string(format!("127.0.0.1:{}", port)))
        .set("webviewEndpoint", Json::string(format!("/proxy/{}/vscode-webview", 13337)));

    let workbench = Json::object()
        .set("version", Json::string("1.0.0"))
        .set("configurationDefaults", Json::Null)
        .set("productConfiguration", product_configuration())
        .set("webviewEndpoint", Json::string(format!("http://127.0.0.1:{}/proxy/13337/vscode-webview", port)));

    let root = Json::object()
        .set("workbenchWebConfiguration", workbench)
        .set("embedderOriginHash", Json::string("rustcode-server"))
        .set("productConfiguration", product_configuration())
        .set("folderUri", Json::Null);

    let _ = runtime_dir;
    root.to_string()
}

fn product_configuration() -> Json {
    Json::object()
        .set("nameShort", Json::string("RustCode-Server"))
        .set("nameLong", Json::string("RustCode-Server"))
        .set("version", Json::string(VERSION))
        .set("commit", Json::string("rustcode-server"))
        .set("quality", Json::string("stable"))
        .set("extensionsGallery", Json::object())
}

// ======================= 工具函数 =======================

fn url_decode(s: &str) -> String {
    let s = s.replace('+', " ");
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn open_browser(url: &str) {
    #[cfg(target_os = "windows")]
    {
        let _ = Command::new("cmd").args(["/C", "start", url]).spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(url).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = Command::new("xdg-open").arg(url).spawn();
    }
}

/// 获取本机局域网 IP（用于非 127.0.0.1 监听时显示访问地址）。
/// 优先使用 Linux 下的 `hostname -I`，拿不到则退回解析 /proc/net/route。
fn local_ip() -> Option<String> {
    if let Ok(out) = Command::new("hostname").arg("-I").output() {
        if out.status.success() {
            let s = String::from_utf8_lossy(&out.stdout);
            if let Some(first) = s.split_whitespace().next() {
                if first.parse::<std::net::IpAddr>().is_ok() {
                    return Some(first.to_string());
                }
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        if let Ok(route) = fs::read_to_string("/proc/net/route") {
            for line in route.lines().skip(1) {
                let cols: Vec<&str> = line.split_whitespace().collect();
                if cols.len() < 2 || cols[1] != "00000000" {
                    continue;
                }
                if let Ok(hex) = u32::from_str_radix(cols[2], 16) {
                    let bytes = hex.to_le_bytes();
                    return Some(format!("{}.{}.{}.{}", bytes[0], bytes[1], bytes[2], bytes[3]));
                }
            }
        }
    }
    None
}

// 便于在 ws.rs 中引用
pub fn app_token(app: &App) -> String {
    app.sessions
        .lock()
        .unwrap()
        .values()
        .next()
        .cloned()
        .unwrap_or_default()
}

// ======================= 各语言运行时管理（预留） =======================

/// 预留：按语言启动/停止运行时。目前各语言暂时通过 Go 的 rpty 语言服务器提供终端能力。
pub fn runtime_dir_of(app: &App, lang: &str) -> PathBuf {
    app.cfg.runtime_dir.join(lang)
}

/// 预留：把字符串中的子串替换为另一串（补丁 / 重定向用）。
#[allow(dead_code)]
fn replace_bytes(hay: &[u8], needle: &[u8], with: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(hay.len());
    let mut i = 0;
    while i < hay.len() {
        if hay[i..].starts_with(needle) {
            out.extend_from_slice(with);
            i += needle.len();
        } else {
            out.push(hay[i]);
            i += 1;
        }
    }
    out.extend_from_slice(&hay[i..]);
    out
}

