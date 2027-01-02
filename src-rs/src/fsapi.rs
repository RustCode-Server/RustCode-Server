// /api/fs/*：把服务器端文件系统交给自研文件管理器。
// 只有「列目录 / 读 / 写 / 新建 / 重命名 / 删除」六件事，路径一律要求绝对路径，
// 「..」按组件折叠（不能越过根），不做 chroot：用户明确要求可以从 / 浏览整台机器。

use std::fs;
use std::io;
use std::net::TcpStream;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use crate::http;

const MAX_READ: u64 = 4 * 1024 * 1024;

pub fn handle(
    stream: &mut TcpStream,
    req: &http::Request,
    path: &str,
    head_only: bool,
) -> io::Result<()> {
    let out = match path {
        "/api/fs/roots" => roots(),
        "/api/fs/list" => list(req),
        "/api/fs/stat" => stat(req),
        "/api/fs/read" => read(req),
        "/api/fs/write" => write(req),
        "/api/fs/mkdir" => mkdir(req),
        "/api/fs/move" => move_path(req),
        "/api/fs/remove" => remove(req),
        _ => Err("未知的文件接口".to_string()),
    };

    let body = match out {
        Ok(text) => text,
        Err(e) => format!("{{\"ok\":false,\"error\":{}}}", esc(&e)),
    };

    http::write_response(
        stream,
        "200 OK",
        "application/json; charset=utf-8",
        body.as_bytes(),
        &[("Cache-Control".to_string(), "no-store".to_string())],
        head_only,
    )
}

/* ---------------- 路径与 JSON ---------------- */

fn esc(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 8);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn ok(body: &str) -> Result<String, String> {
    Ok(format!("{{\"ok\":true{}}}", body))
}

/// 把用户给的路径折叠成干净的绝对路径；相对路径与空路径直接拒绝。
fn clean(raw: &str) -> Result<PathBuf, String> {
    let t = raw.trim();
    if t.is_empty() {
        return Err("路径不能为空".to_string());
    }
    if t.contains('\0') {
        return Err("路径里不能有 NUL".to_string());
    }
    let p = Path::new(t);
    if !p.is_absolute() {
        return Err("只接受绝对路径".to_string());
    }
    let mut out = PathBuf::from("/");
    for comp in p.components() {
        match comp {
            Component::RootDir | Component::Prefix(_) => {}
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(seg) => out.push(seg),
        }
    }
    Ok(out)
}

fn q(req: &http::Request, name: &str) -> Result<String, String> {
    req.query_param(name)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| format!("缺少参数 {}", name))
}

fn body_json(req: &http::Request) -> Result<crate::json::Json, String> {
    let text = String::from_utf8(req.body.clone()).map_err(|_| "请求体不是 UTF-8".to_string())?;
    crate::json::parse(&text)
}

fn body_path(req: &http::Request, key: &str) -> Result<PathBuf, String> {
    let j = body_json(req)?;
    let raw = j
        .get(key)
        .and_then(|v| v.as_str())
        .ok_or_else(|| format!("缺少字段 {}", key))?;
    clean(raw)
}

/* ---------------- 查询 ---------------- */

fn roots() -> Result<String, String> {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/".to_string());
    let cwd = std::env::current_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| "/".to_string());
    ok(&format!(
        ",\"root\":\"/\",\"home\":{},\"cwd\":{}",
        esc(&home),
        esc(&cwd)
    ))
}

fn list(req: &http::Request) -> Result<String, String> {
    let dir = clean(&q(req, "path")?)?;
    let meta = fs::metadata(&dir).map_err(|e| format!("读目录失败：{}", e))?;
    if !meta.is_dir() {
        return Err("这个路径不是目录".to_string());
    }

    let mut rows: Vec<(bool, String, u64, i64, String)> = Vec::new();
    let iter = fs::read_dir(&dir).map_err(|e| format!("列目录失败：{}", e))?;
    for item in iter {
        let item = match item {
            Ok(v) => v,
            Err(_) => continue,
        };
        let name = item.file_name().to_string_lossy().to_string();
        if name == "." || name == ".." {
            continue;
        }
        let full = item.path();
        let (is_dir, is_link) = match fs::symlink_metadata(&full) {
            Ok(m) => (m.is_dir(), m.file_type().is_symlink()),
            Err(_) => (false, false),
        };
        let (size, mtime) = match fs::metadata(&full) {
            Ok(m) => (
                if is_dir { 0 } else { m.len() },
                m.modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_secs() as i64)
                    .unwrap_or(0),
            ),
            Err(_) => (0, 0),
        };
        rows.push((
            is_dir,
            name,
            size,
            mtime,
            full.to_string_lossy().to_string(),
        ));
        if rows.len() > 5000 {
            break;
        }
        let _ = is_link;
    }

    rows.sort_by(|a, b| match (a.0, b.0) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.1.to_lowercase().cmp(&b.1.to_lowercase()),
    });

    let parent = dir.parent().map(|p| p.to_string_lossy().to_string());
    let mut body = format!(
        ",\"path\":{},\"parent\":{},\"entries\":[",
        esc(&dir.to_string_lossy()),
        parent
            .as_deref()
            .map(esc)
            .unwrap_or_else(|| "null".to_string())
    );
    for (i, (is_dir, name, size, mtime, full)) in rows.iter().enumerate() {
        if i > 0 {
            body.push(',');
        }
        body.push_str(&format!(
            "{{\"name\":{},\"path\":{},\"dir\":{},\"size\":{},\"mtime\":{}}}",
            esc(name),
            esc(full),
            if *is_dir { "true" } else { "false" },
            size,
            mtime
        ));
    }
    body.push(']');
    ok(&body)
}

fn stat(req: &http::Request) -> Result<String, String> {
    let p = clean(&q(req, "path")?)?;
    let meta = fs::metadata(&p).map_err(|e| format!("读文件信息失败：{}", e))?;
    ok(&format!(
        ",\"path\":{},\"dir\":{},\"size\":{},\"mtime\":{}",
        esc(&p.to_string_lossy()),
        if meta.is_dir() { "true" } else { "false" },
        if meta.is_dir() { 0 } else { meta.len() },
        meta.modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0)
    ))
}

fn read(req: &http::Request) -> Result<String, String> {
    let p = clean(&q(req, "path")?)?;
    let meta = fs::metadata(&p).map_err(|e| format!("读文件失败：{}", e))?;
    if meta.is_dir() {
        return Err("这是一个目录".to_string());
    }
    if meta.len() > MAX_READ {
        return ok(&format!(
            ",\"path\":{},\"size\":{},\"binary\":true,\"reason\":\"文件超过 4MB，不在页面里打开\"",
            esc(&p.to_string_lossy()),
            meta.len()
        ));
    }
    let bytes = fs::read(&p).map_err(|e| format!("读文件失败：{}", e))?;
    // 含 NUL 或不是合法 UTF-8 就当二进制，前端只给大小与提示
    if bytes.contains(&0) {
        return ok(&format!(
            ",\"path\":{},\"size\":{},\"binary\":true,\"reason\":\"二进制文件\"",
            esc(&p.to_string_lossy()),
            bytes.len()
        ));
    }
    match String::from_utf8(bytes) {
        Ok(text) => ok(&format!(
            ",\"path\":{},\"size\":{},\"binary\":false,\"content\":{}",
            esc(&p.to_string_lossy()),
            text.len(),
            esc(&text)
        )),
        Err(_) => ok(&format!(
            ",\"path\":{},\"binary\":true,\"reason\":\"不是 UTF-8 文本\"",
            esc(&p.to_string_lossy())
        )),
    }
}

/* ---------------- 写入 ---------------- */

fn write(req: &http::Request) -> Result<String, String> {
    let j = body_json(req)?;
    let raw = j
        .get("path")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "缺少字段 path".to_string())?;
    let p = clean(raw)?;
    let content = j
        .get("content")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "缺少字段 content".to_string())?;
    if let Some(parent) = p.parent() {
        if !parent.is_dir() {
            return Err(format!("上级目录不存在：{}", parent.to_string_lossy()));
        }
    }
    fs::write(&p, content.as_bytes()).map_err(|e| format!("写入失败：{}", e))?;
    ok(&format!(
        ",\"path\":{},\"size\":{}",
        esc(&p.to_string_lossy()),
        content.as_bytes().len()
    ))
}

fn mkdir(req: &http::Request) -> Result<String, String> {
    let p = body_path(req, "path")?;
    if p.is_dir() {
        return ok(&format!(",\"path\":{},\"existed\":true", esc(&p.to_string_lossy())));
    }
    fs::create_dir(&p).map_err(|e| format!("新建目录失败：{}", e))?;
    ok(&format!(",\"path\":{}", esc(&p.to_string_lossy())))
}

fn move_path(req: &http::Request) -> Result<String, String> {
    let from = body_path(req, "from")?;
    let to = body_path(req, "to")?;
    if !from.exists() {
        return Err("源路径不存在".to_string());
    }
    if to.exists() {
        return Err("目标已存在".to_string());
    }
    fs::rename(&from, &to).map_err(|e| format!("移动失败：{}", e))?;
    ok(&format!(
        ",\"from\":{},\"to\":{}",
        esc(&from.to_string_lossy()),
        esc(&to.to_string_lossy())
    ))
}

fn remove(req: &http::Request) -> Result<String, String> {
    let p = body_path(req, "path")?;
    if p == Path::new("/") {
        return Err("不能删除根目录".to_string());
    }
    let meta = fs::symlink_metadata(&p).map_err(|e| format!("路径不存在：{}", e))?;
    if meta.is_dir() {
        fs::remove_dir(&p).map_err(|e| format!("删除目录失败（目录不为空？）：{}", e))?;
    } else {
        fs::remove_file(&p).map_err(|e| format!("删除文件失败：{}", e))?;
    }
    ok(&format!(",\"path\":{}", esc(&p.to_string_lossy())))
}
