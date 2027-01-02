// RustCode-Server :: main.rs
// 职责：提供 vscweb/ 静态资源、提供 /ws/pty（转发到 Go 的 pty WebSocket）、
// 生成并校验本机访问令牌、只监听回环地址。

mod codec;
mod http;
mod fsapi;
mod json;
mod log;
mod proxy;
mod ws;

use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use json::Json;
use log::Logger;

const VERSION: &str = "2.3.0";

struct Config {
    rust_host: String,
    rust_port: u16,
    go_host: String,
    go_port: u16,
    static_root: String,
    shells: Vec<String>,
    default_shell: String,
    env: Vec<(String, String)>,
    token_enabled: bool,
    /// 固定令牌：配置了就永远用这个，不再每次启动随机生成。
    token_fixed: Option<String>,
    /// 允许在内网/公网模式下关闭令牌（危险，需显式打开）。
    allow_insecure_lan: bool,
    /// loopback / lan / any：控制是否允许绑定非回环地址。
    access_mode: String,
    log_path: String,
    /// 桌面模式（--desktop）：首页改为桌面面板 desktop.html，IDE 走 /ide.html
    desktop: bool,
}

impl Config {
    fn go_addr(&self) -> String {
        format!("{}:{}", self.go_host, self.go_port)
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut config_path = String::from("config/rustcode.json");
    let mut desktop_mode = false;
    let mut i = 1;
    while i < args.len() {
        if (args[i] == "-config" || args[i] == "--config") && i + 1 < args.len() {
            config_path = args[i + 1].clone();
            i += 2;
            continue;
        }
        if args[i] == "-desktop" || args[i] == "--desktop" {
            desktop_mode = true;
            i += 1;
            continue;
        }
        i += 1;
    }

    let mut cfg = match load_config(&config_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[rustcode-server] failed to read config: {}", e);
            std::process::exit(2);
        }
    };
    cfg.desktop = desktop_mode;
    if desktop_mode {
        eprintln!("[rustcode-server] desktop mode enabled: / serves the desktop panel (desktop.html), IDE is at /ide.html");
    }

    let logger = match Logger::new(&cfg.log_path) {
        Ok(l) => Arc::new(l),
        Err(e) => {
            eprintln!("[rustcode-server] failed to open log file: {}", e);
            std::process::exit(2);
        }
    };

    let wildcard = cfg.rust_host == "0.0.0.0" || cfg.rust_host == "::";
    match cfg.access_mode.as_str() {
        "loopback" => {
            if !is_loopback(&cfg.rust_host) {
                logger.log(&format!(
                    "refusing to start: with network.mode=loopback, rust.host must be a loopback address (got {})",
                    cfg.rust_host
                ));
                std::process::exit(2);
            }
        }
        "lan" | "any" => {
            if !cfg.token_enabled && !cfg.allow_insecure_lan {
                logger.log("refusing to start: security.token must be enabled when listening beyond loopback");
                logger.log("to intentionally serve the LAN without a token, add \"allow_insecure_lan\": true under security");
                std::process::exit(2);
            }
            if !cfg.token_enabled {
                logger.log("warning: security.token=false and allow_insecure_lan=true — anyone on the same network can open the IDE");
            }
            if cfg.token_fixed.is_some() {
                logger.log("note: using the fixed token from config (security.fixed_token); the URL can be bookmarked");
            }
            logger.log(&format!(
                "warning: network.mode={} is enabled, bound to {} — anyone on the network with the token can open this page",
                cfg.access_mode, cfg.rust_host
            ));
        }
        other => {
            logger.log(&format!(
                "refusing to start: unknown network.mode={} (supported: loopback / lan / any)",
                other
            ));
            std::process::exit(2);
        }
    }

    let token = if cfg.token_enabled {
        Some(match cfg.token_fixed.clone() {
            Some(t) => t,
            None => generate_token(),
        })
    } else {
        None
    };

    let addr = format!("{}:{}", cfg.rust_host, cfg.rust_port);
    let listener = match TcpListener::bind(&addr) {
        Ok(l) => l,
        Err(e) => {
            logger.log(&format!("failed to listen on {}: {}", addr, e));
            std::process::exit(2);
        }
    };

    let urls = build_access_urls(&cfg.rust_host, cfg.rust_port, token.as_deref(), wildcard);
    let url = urls.first().cloned().unwrap_or_else(|| "http://127.0.0.1/".to_string());

    logger.log(&format!("RustCode-Server {} listening on {}", VERSION, addr));
    for u in &urls {
        logger.log(&format!("Access URL: {}", u));
    }

    // 通知父进程（Go）已经就绪
    let urls_json: Vec<String> = urls.iter().map(|u| format!("\"{}\"", u)).collect();
    let ready = format!(
        "RUSTCODE_READY {{\"url\":\"{}\",\"urls\":[{}],\"token\":\"{}\",\"addr\":\"{}\"}}",
        url,
        urls_json.join(","),
        token.clone().unwrap_or_default(),
        addr
    );
    println!("{}", ready);
    let _ = std::io::stdout().flush();

    // 父进程退出后 stdin 关闭，本进程随之退出，避免留下孤儿进程。
    thread::spawn(|| {
        let mut buf = [0u8; 256];
        let mut stdin = std::io::stdin();
        loop {
            match stdin.read(&mut buf) {
                Ok(0) => {
                    eprintln!("[rustcode-server] parent process exited, shutting down");
                    std::process::exit(0);
                }
                Ok(_) => {}
                Err(_) => {
                    std::process::exit(0);
                }
            }
        }
    });

    let cfg = Arc::new(cfg);
    let token = Arc::new(token);

    for incoming in listener.incoming() {
        match incoming {
            Ok(stream) => {
                let cfg = cfg.clone();
                let token = token.clone();
                let logger = logger.clone();
                thread::spawn(move || {
                    if let Err(e) = handle_connection(stream, cfg, token, logger.clone()) {
                        logger.log(&format!("connection handler failed: {}", e));
                    }
                });
            }
            Err(e) => logger.log(&format!("accept failed: {}", e)),
        }
    }
}

/// 生成本机可访问的地址列表。绑定通配地址时，枚举本机非回环 IPv4。
fn build_access_urls(host: &str, port: u16, token: Option<&str>, wildcard: bool) -> Vec<String> {
    let suffix = match token {
        Some(t) => format!("/?token={}", t),
        None => "/".to_string(),
    };
    if !wildcard {
        return vec![format!("http://{}:{}{}", host, port, suffix)];
    }

    let mut hosts: Vec<String> = Vec::new();
    if let Ok(sock) = std::net::UdpSocket::bind("0.0.0.0:0") {
        // 不会真的发包，只是让内核选出出口网卡地址。
        if sock.connect("1.1.1.1:80").is_ok() {
            if let Ok(local) = sock.local_addr() {
                let ip = local.ip().to_string();
                if ip != "0.0.0.0" {
                    hosts.push(ip);
                }
            }
        }
    }
    hosts.push("127.0.0.1".to_string());
    hosts.dedup();

    hosts
        .into_iter()
        .map(|h| format!("http://{}:{}{}", h, port, suffix))
        .collect()
}

fn is_loopback(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "::1" | "localhost")
}

fn generate_token() -> String {
    let mut bytes = [0u8; 16];
    if random_bytes(&mut bytes) {
        return bytes.iter().map(|b| format!("{:02x}", b)).collect();
    }
    // 系统熵源不可用时退回时间戳，仍然只在回环地址生效。
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{:032x}", now)
}

/// 平台无关的熵源：Unix 读 /dev/urandom，Windows 调 advapi32!SystemFunction036(RtlGenRandom)。
#[cfg(not(windows))]
fn random_bytes(buf: &mut [u8]) -> bool {
    match fs::File::open("/dev/urandom") {
        Ok(mut f) => f.read_exact(buf).is_ok(),
        Err(_) => false,
    }
}

#[cfg(windows)]
fn random_bytes(buf: &mut [u8]) -> bool {

    // advapi32!SystemFunction036 就是 RtlGenRandom，WinXP 起就有，无需额外链接 bcrypt。
    #[link(name = "advapi32")]
    extern "system" {
        fn SystemFunction036(buffer: *mut u8, length: u32) -> u8;
    }

    if buf.is_empty() {
        return true;
    }
    // SAFETY: buf 是长度合法的可写切片，length 与之匹配。
    unsafe { SystemFunction036(buf.as_mut_ptr(), buf.len() as u32) != 0 }
}

fn load_config(path: &str) -> Result<Config, String> {
    let text = fs::read_to_string(path).map_err(|e| format!("{}: {}", path, e))?;
    let root = json::parse(&text)?;

    let get_str = |obj: &Json, key: &str, default: &str| -> String {
        obj.get(key)
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| default.to_string())
    };
    let get_port = |obj: &Json, key: &str, default: u16| -> u16 {
        obj.get(key)
            .and_then(|v| v.as_i64())
            .map(|v| v as u16)
            .unwrap_or(default)
    };

    let rust = root.get("rust").ok_or("missing \"rust\" config section")?;
    let go = root.get("go").ok_or("missing \"go\" config section")?;

    let static_root = root
        .get("static")
        .and_then(|v| v.as_str())
        .unwrap_or("vscweb")
        .to_string();

    let mut env: Vec<(String, String)> = Vec::new();
    if let Some(terminal) = root.get("terminal") {
        if let Some(env_obj) = terminal.get("env") {
            if let Some(items) = env_obj.as_obj() {
                for (k, v) in items {
                    if let Some(s) = v.as_str() {
                        env.push((k.clone(), s.to_string()));
                    }
                }
            }
        }
    }

    let mut shells: Vec<String> = Vec::new();
    for candidate in ["/bin/bash", "/usr/bin/bash", "/bin/zsh", "/bin/sh", "/usr/bin/fish"] {
        if Path::new(candidate).exists() {
            shells.push(candidate.to_string());
        }
    }
    if shells.is_empty() {
        return Err("no usable shell found on this machine (/bin/bash, /bin/zsh and /bin/sh are all missing)".to_string());
    }
    let default_shell = shells[0].clone();

    let log_path = root
        .get("log")
        .map(|l| get_str(l, "dir", "logs"))
        .unwrap_or_else(|| "logs".to_string());

    let token_enabled = root
        .get("security")
        .and_then(|s| s.get("token"))
        .and_then(|v| v.as_bool())
        .unwrap_or(true);

    let token_fixed = root
        .get("security")
        .and_then(|s| s.get("fixed_token"))
        .and_then(|v| v.as_str())
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());

    let allow_insecure_lan = root
        .get("security")
        .and_then(|s| s.get("allow_insecure_lan"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let access_mode = root
        .get("network")
        .and_then(|n| n.get("mode"))
        .and_then(|v| v.as_str())
        .unwrap_or("loopback")
        .to_string();

    Ok(Config {
        rust_host: get_str(rust, "host", "127.0.0.1"),
        rust_port: get_port(rust, "port", 8765),
        go_host: get_str(go, "host", "127.0.0.1"),
        go_port: get_port(go, "port", 8766),
        static_root,
        shells,
        default_shell,
        env,
        token_enabled,
        token_fixed,
        allow_insecure_lan,
        access_mode,
        log_path: format!("{}/rustcode-server.log", log_path),
        desktop: false,
    })
}

fn handle_connection(
    mut stream: TcpStream,
    cfg: Arc<Config>,
    token: Arc<Option<String>>,
    log: Arc<Logger>,
) -> std::io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(20)))?;
    stream.set_write_timeout(Some(Duration::from_secs(30)))?;
    stream.set_nodelay(true)?;

    let req = match http::read_request(&mut stream)? {
        Some(r) => r,
        None => return Ok(()),
    };

    let path = req.path();
    let head_only = req.method.eq_ignore_ascii_case("HEAD");

    let authorized = is_authorized(&req, token.as_ref().as_ref());
    if !authorized {
        let body = http::error_page(
            "Access token is missing or invalid. Open this page using the full URL with the token printed at startup.",
        );
        return http::write_response(
            &mut stream,
            "403 Forbidden",
            "text/html; charset=utf-8",
            body.as_bytes(),
            &[],
            head_only,
        );
    }

    // /ws/pty：升级为 WebSocket，并转发到 Go
    if path == "/ws/pty" {
        let key = req
            .header("sec-websocket-key")
            .ok_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::InvalidInput, "missing Sec-WebSocket-Key")
            })?
            .to_string();
        stream.set_read_timeout(None)?;
        stream.set_write_timeout(None)?;
        drop(req);
        return proxy::bridge(stream, &key, &cfg.go_addr(), log.clone());
    }

    // /api/env：把服务端环境与可用 shell 交给前端
    if path == "/api/env" {
        let body = build_env_json(&cfg);
        return http::write_response(
            &mut stream,
            "200 OK",
            "application/json; charset=utf-8",
            body.as_bytes(),
            &[("Cache-Control".to_string(), "no-store".to_string())],
            head_only,
        );
    }

    // 内置文件管理器：/api/fs/*（列目录、读、写、新建、重命名、删除）
    if path.starts_with("/api/fs/") {
        return fsapi::handle(&mut stream, &req, &path, head_only);
    }

    // 内置版本控制后端：/api/vcs/* 转发到 Go 侧的 API 端口（go.port + 1）
    if path.starts_with("/api/vcs/") || path.starts_with("/api/run/") {
        return vcs_proxy(&mut stream, &req, &cfg);
    }

    // 静态资源
    let root = PathBuf::from(&cfg.static_root);
    if !root.is_dir() {
        let body = http::error_page(&format!("static directory {} does not exist", cfg.static_root));
        return http::write_response(
            &mut stream,
            "500 Internal Server Error",
            "text/html; charset=utf-8",
            body.as_bytes(),
            &[],
            head_only,
        );
    }

    let mut extra: Vec<(String, String)> = Vec::new();
    if let Some(t) = token.as_ref().as_ref() {
        if req.query_param("token").as_deref() == Some(t.as_str()) {
            extra.push((
                "Set-Cookie".to_string(),
                format!("rustcode_token={}; Path=/; HttpOnly; SameSite=Strict", t),
            ));
        }
    }

    // 桌面模式：/ 返回桌面面板 desktop.html；IDE 本体走 /ide.html
    let index_request = path == "/" || path == "/index.html";
    let ide_request = path == "/ide.html" || path == "/ide";
    if index_request || ide_request {
        extra.push(("Cache-Control".to_string(), "no-store".to_string()));
        if index_request && cfg.desktop {
            let panel = root.join("desktop.html");
            match fs::read(&panel) {
                Ok(body) => {
                    return http::write_response(
                        &mut stream,
                        "200 OK",
                        "text/html; charset=utf-8",
                        &body,
                        &extra,
                        head_only,
                    );
                }
                Err(e) => {
                    let body = http::error_page(&format!("failed to read desktop.html: {}", e));
                    return http::write_response(
                        &mut stream,
                        "500 Internal Server Error",
                        "text/html; charset=utf-8",
                        body.as_bytes(),
                        &extra,
                        head_only,
                    );
                }
            }
        }
        let template = root.join("index.html");
        match http::render_index(&template, &workbench_config_json()) {
            Ok(body) => {
                return http::write_response(
                    &mut stream,
                    "200 OK",
                    "text/html; charset=utf-8",
                    &body,
                    &extra,
                    head_only,
                );
            }
            Err(e) => {
                let body = http::error_page(&format!("failed to read index.html: {}", e));
                return http::write_response(
                    &mut stream,
                    "500 Internal Server Error",
                    "text/html; charset=utf-8",
                    body.as_bytes(),
                    &extra,
                    head_only,
                );
            }
        }
    }

    match http::resolve_static(&root, &path) {
        Some(file) => {
            let https = req
                .header("x-forwarded-proto")
                .map(|v| v.eq_ignore_ascii_case("https"))
                .unwrap_or(false);
            let body = inline_welcome_media(&path, https, fs::read(&file)?);
            let ctype = http::content_type_for(&file);
            extra.push(("Cache-Control".to_string(), "no-cache".to_string()));
            // webview 的 pre 页要注册作用域为 / 的 service worker，缺这个头注册会被拒 → webview 空白
            if path.ends_with("/webview/browser/pre/service-worker.js") {
                extra.push(("Service-Worker-Allowed".to_string(), "/".to_string()));
            }
            http::write_response(&mut stream, "200 OK", ctype, &body, &extra, head_only)
        }
        None => {
            let body = http::error_page("404 Not Found");
            http::write_response(
                &mut stream,
                "404 Not Found",
                "text/html; charset=utf-8",
                body.as_bytes(),
                &extra,
                head_only,
            )
        }
    }
}


/// 把 /api/vcs/* 原样转给 Go 的内置版本控制后端，再把响应直通回浏览器。
fn vcs_proxy(stream: &mut TcpStream, req: &http::Request, cfg: &Config) -> std::io::Result<()> {
    let addr = format!("{}:{}", cfg.go_host, cfg.go_port + 1);
    let mut up = match TcpStream::connect(&addr) {
        Ok(c) => c,
        Err(e) => {
            let body = http::error_page(&format!(
                "Built-in version control backend did not respond ({}): {}. Make sure rustcode-go is a current build and is running.",
                addr, e
            ));
            return http::write_response(
                stream,
                "502 Bad Gateway",
                "text/html; charset=utf-8",
                body.as_bytes(),
                &[],
                false,
            );
        }
    };
    up.set_read_timeout(Some(Duration::from_secs(900)))?;
    up.set_write_timeout(Some(Duration::from_secs(900)))?;
    let mut head = String::new();
    head.push_str("GET ");
    head.push_str(&req.target);
    head.push_str(" HTTP/1.1\r\nHost: ");
    head.push_str(&addr);
    head.push_str("\r\nAccept: application/json\r\nConnection: close\r\n\r\n");
    up.write_all(head.as_bytes())?;
    up.flush()?;
    let mut buf = [0u8; 8192];
    loop {
        let n = up.read(&mut buf)?;
        if n == 0 {
            break;
        }
        stream.write_all(&buf[..n])?;
        stream.flush()?;
    }
    Ok(())
}

fn is_authorized(req: &http::Request, token: Option<&String>) -> bool {
    match token {
        None => true,
        Some(expected) => {
            if let Some(q) = req.query_param("token") {
                if &q == expected {
                    return true;
                }
            }
            if let Some(c) = req.cookie("rustcode_token") {
                if &c == expected {
                    return true;
                }
            }
            false
        }
    }
}

fn build_env_json(cfg: &Config) -> String {
    let mut env_pairs: Vec<String> = Vec::new();
    for (k, v) in &cfg.env {
        env_pairs.push(format!("\"{}\":\"{}\"", escape_json(k), escape_json(v)));
    }
    let shells: Vec<String> = cfg
        .shells
        .iter()
        .map(|s| format!("\"{}\"", escape_json(s)))
        .collect();

    format!(
        "{{\"env\":{{{}}},\"shells\":[{}],\"defaultShell\":\"{}\",\"platform\":\"linux\"}}",
        env_pairs.join(","),
        shells.join(","),
        escape_json(&cfg.default_shell)
    )
}

fn workbench_config_json() -> String {
    // 只放必要字段：产品信息与扩展市场（open-vsx）。不启用 settingsSync，也不配置远端。
    format!(
        "{{\"productConfiguration\":{{\"nameShort\":\"RustCode\",\"nameLong\":\"RustCode-Server\",\
         \"applicationName\":\"rustcode\",\"version\":\"{}\",\"commit\":\"rustcode\",\"quality\":\"stable\",\
         \"extensionsGallery\":{{\"serviceUrl\":\"https://open-vsx.org/vscode/gallery\",\
         \"itemUrl\":\"https://open-vsx.org/vscode/item\",\
         \"resourceUrlTemplate\":\"https://openvsxorg.blob.core.windows.net/resources/{{publisher}}/{{name}}/{{version}}/{{path}}\"}}}}}}",
        VERSION
    )
}

fn escape_json(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

/// 欢迎页的主题缩略图在 webview 里写成 `<img src="./dark.png">` 这样的相对路径。
/// webview 宿主固定在外域（https），相对路径会被拼成宿主 origin + 本地路径，
/// 于是变成「https 页面取 http://127.0.0.1 的图」，被浏览器混合内容策略拦掉，四张图必然裂。
/// http 直连时把 img 换成同尺寸的骨架卡（表格，靠 HTML 属性出形，不依赖 CSS 与 URL）；
/// 走 https 反代（X-Forwarded-Proto: https）时保留原图，缩略图可正常显示。
fn inline_welcome_media(path: &str, https: bool, body: Vec<u8>) -> Vec<u8> {
    if https || !path.ends_with("workbench.web.main.internal.js") {
        return body;
    }
    let specs: [(&str, &str, &str); 4] = [
        ("dark", "#1f1f1f", "#181818"),
        ("light", "#ffffff", "#f3f3f3"),
        ("dark-hc", "#000000", "#000000"),
        ("light-hc", "#ffffff", "#ffffff"),
    ];
    let mut out = body;
    for (name, bg, chrome) in specs {
        for (w, h) in [(200u32, 150u32), (150u32, 113u32)] {
            let needle = format!("<img width=\"{}\" src=\"./{}.png\"/>", w, name).into_bytes();
            if !contains_bytes(&out, &needle) {
                continue;
            }
            out = replace_bytes(&out, &needle, thumb_card(w, h, bg, chrome).as_bytes());
        }
    }
    out
}

fn thumb_card(w: u32, h: u32, bg: &str, chrome: &str) -> String {
    format!(
        concat!(
            "<table width=\"{w}\" height=\"{h}\" bgcolor=\"{bg}\" border=\"0\" cellpadding=\"0\" ",
            "cellspacing=\"0\" role=\"img\">",
            "<tr><td colspan=\"2\" height=\"13\" bgcolor=\"{chrome}\"></td></tr>",
            "<tr><td colspan=\"2\" height=\"14\" height=\"14\"></td></tr>",
            "<tr><td height=\"6\" width=\"48%\" bgcolor=\"#569cd6\"></td><td></td></tr>",
            "<tr><td colspan=\"2\" height=\"8\"></td></tr>",
            "<tr><td height=\"6\" width=\"66%\" bgcolor=\"#3b3b3b\"></td><td></td></tr>",
            "<tr><td colspan=\"2\" height=\"8\"></td></tr>",
            "<tr><td height=\"6\" width=\"36%\" bgcolor=\"#4ec9b0\"></td><td></td></tr>",
            "<tr><td colspan=\"2\" height=\"8\"></td></tr>",
            "<tr><td height=\"6\" width=\"56%\" bgcolor=\"#3b3b3b\"></td><td></td></tr>",
            "<tr><td colspan=\"2\"></td></tr></table>"
        ),
        w = w,
        h = h,
        bg = bg,
        chrome = chrome
    )
}

fn contains_bytes(hay: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty() && hay.windows(needle.len()).any(|w| w == needle)
}

fn replace_bytes(hay: &[u8], needle: &[u8], with: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(hay.len());
    let mut i = 0usize;
    while i + needle.len() <= hay.len() {
        if &hay[i..i + needle.len()] == needle {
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

