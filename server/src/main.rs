//! Paletta local server.
//!
//! A deliberately tiny, dependency-free HTTP/1.1 server. It serves the web app
//! (embedded into the binary at compile time) and one small API for saved
//! palettes. All image processing happens in the browser (WebAssembly), so
//! images never leave the machine, not even to this server.
//!
//! Usage: paletta [--port 7878] [--host 127.0.0.1]

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::time::Duration;
use std::{env, fs, thread};

const MAX_HEAD: usize = 16 * 1024;
const MAX_BODY: usize = 1024 * 1024;

struct Asset {
    path: &'static str,
    mime: &'static str,
    body: &'static [u8],
}

macro_rules! asset {
    ($path:literal, $file:literal, $mime:literal) => {
        Asset { path: $path, mime: $mime, body: include_bytes!(concat!("../../web/", $file)) }
    };
}

static ASSETS: &[Asset] = &[
    asset!("/", "index.html", "text/html; charset=utf-8"),
    asset!("/index.html", "index.html", "text/html; charset=utf-8"),
    asset!("/style.css", "style.css", "text/css; charset=utf-8"),
    asset!("/theme-init.js", "theme-init.js", "text/javascript; charset=utf-8"),
    asset!("/app.js", "app.js", "text/javascript; charset=utf-8"),
    asset!("/core.js", "core.js", "text/javascript; charset=utf-8"),
    asset!("/ui.js", "ui.js", "text/javascript; charset=utf-8"),
    asset!("/viewer.js", "viewer.js", "text/javascript; charset=utf-8"),
    asset!("/editor.js", "editor.js", "text/javascript; charset=utf-8"),
    asset!("/palettes.js", "palettes.js", "text/javascript; charset=utf-8"),
    asset!("/background.js", "background.js", "text/javascript; charset=utf-8"),
    asset!("/worker.js", "worker.js", "text/javascript; charset=utf-8"),
    asset!("/loader.js", "loader.js", "text/javascript; charset=utf-8"),
    asset!("/loader-scene.js", "loader-scene.js", "text/javascript; charset=utf-8"),
    asset!("/workers.js", "workers.js", "text/javascript; charset=utf-8"),
    asset!("/paletta_core.wasm", "paletta_core.wasm", "application/wasm"),
    asset!("/fonts/silkscreen-latin.woff2", "fonts/silkscreen-latin.woff2", "font/woff2"),
    asset!("/fonts/jetbrains-mono-latin.woff2", "fonts/jetbrains-mono-latin.woff2", "font/woff2"),
];

const CSP: &str = "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; \
                   script-src 'self' 'wasm-unsafe-eval'; font-src 'self'; connect-src 'self'; \
                   object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

struct Request {
    method: String,
    path: String,
    host: Option<String>,
    origin: Option<String>,
    content_type: Option<String>,
    body: Vec<u8>,
}

fn main() {
    let mut host = "127.0.0.1".to_string();
    let mut port: u16 = env::var("PALETTA_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(7878);
    let mut args = env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--port" | "-p" => port = args.next().and_then(|p| p.parse().ok()).unwrap_or_else(|| usage()),
            "--host" => host = args.next().unwrap_or_else(|| usage()),
            "--help" | "-h" => usage(),
            _ => usage(),
        }
    }

    let listener = TcpListener::bind((host.as_str(), port)).unwrap_or_else(|e| {
        eprintln!("paletta: cannot listen on {host}:{port}: {e}");
        std::process::exit(1);
    });
    let shown = if host == "0.0.0.0" { "localhost" } else { host.as_str() };
    println!("Paletta running at http://{shown}:{port}  (Ctrl+C to stop)");
    println!("Saved palettes: {}", palettes_path().display());
    if !is_loopback(&host) {
        eprintln!("warning: listening on {host}, which may be reachable from other machines");
    }

    for stream in listener.incoming().flatten() {
        thread::spawn(move || {
            let _ = handle(stream);
        });
    }
}

fn usage() -> ! {
    eprintln!("usage: paletta [--port 7878] [--host 127.0.0.1]");
    std::process::exit(2);
}

fn is_loopback(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "localhost" | "::1" | "[::1]")
}

/// Includes IPv4-mapped loopback (::ffff:127.0.0.1).
fn is_loopback_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => v6.is_loopback() || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback()),
    }
}

fn palettes_path() -> PathBuf {
    let base = env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")))
        .unwrap_or_else(|| PathBuf::from("."));
    base.join("paletta").join("palettes.json")
}

fn handle(stream: TcpStream) -> std::io::Result<()> {
    let local_peer = stream.peer_addr().is_ok_and(|a| is_loopback_ip(a.ip()));
    stream.set_read_timeout(Some(Duration::from_secs(10)))?;
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut out = stream;
    let req = match read_request(&mut reader) {
        Ok(r) => r,
        Err(status) => return respond(&mut out, status, "text/plain", status.as_bytes(), false),
    };

    let head_only = req.method == "HEAD";
    match (req.method.as_str(), req.path.as_str()) {
        ("GET" | "HEAD", "/api/palettes") => {
            if !local_peer || !same_origin(&req) {
                return respond(&mut out, "403 Forbidden", "text/plain", b"forbidden", head_only);
            }
            let body = fs::read(palettes_path()).unwrap_or_else(|_| b"[]".to_vec());
            respond(&mut out, "200 OK", "application/json", &body, head_only)
        }
        ("PUT", "/api/palettes") => {
            let json = req.content_type.as_deref().is_some_and(|c| c.starts_with("application/json"));
            if !local_peer || !same_origin(&req) || !json {
                return respond(&mut out, "403 Forbidden", "text/plain", b"forbidden", false);
            }
            if !req.body.trim_ascii_start().starts_with(b"[") {
                return respond(&mut out, "400 Bad Request", "text/plain", b"expected a JSON array", false);
            }
            match save_palettes(&req.body) {
                Ok(()) => respond(&mut out, "204 No Content", "text/plain", b"", false),
                Err(e) => {
                    eprintln!("paletta: saving palettes failed: {e}");
                    respond(&mut out, "500 Internal Server Error", "text/plain", b"could not save", false)
                }
            }
        }
        ("GET" | "HEAD", path) => match ASSETS.iter().find(|a| a.path == path) {
            Some(a) => respond(&mut out, "200 OK", a.mime, a.body, head_only),
            None => respond(&mut out, "404 Not Found", "text/plain", b"not found", head_only),
        },
        _ => respond(&mut out, "405 Method Not Allowed", "text/plain", b"method not allowed", false),
    }
}

/// Rejects requests whose Host (or Origin, when present) is not a loopback
/// address. Guards the API against DNS-rebinding and cross-site writes.
fn same_origin(req: &Request) -> bool {
    let Some(host) = req.host.as_deref() else { return false };
    let name = host.rsplit_once(':').map_or(host, |(h, _)| h);
    if !is_loopback(name) {
        return false;
    }
    match req.origin.as_deref() {
        None => true,
        Some(o) => o == format!("http://{host}"),
    }
}

fn save_palettes(body: &[u8]) -> std::io::Result<()> {
    let path = palettes_path();
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, body)?;
    fs::rename(tmp, path)
}

fn read_request(reader: &mut BufReader<TcpStream>) -> Result<Request, &'static str> {
    let mut line = String::new();
    let mut head_len = 0usize;
    let mut read_line = |line: &mut String| -> Result<(), &'static str> {
        line.clear();
        let n = reader.by_ref().take((MAX_HEAD - head_len) as u64 + 1).read_line(line).map_err(|_| "400 Bad Request")?;
        head_len += n;
        if n == 0 || head_len > MAX_HEAD {
            return Err("400 Bad Request");
        }
        Ok(())
    };

    read_line(&mut line)?;
    let mut parts = line.split_whitespace();
    let method = parts.next().ok_or("400 Bad Request")?.to_string();
    let target = parts.next().ok_or("400 Bad Request")?;
    let path = target.split(['?', '#']).next().unwrap_or("/").to_string();

    let (mut host, mut origin, mut content_type, mut length) = (None, None, None, 0usize);
    loop {
        read_line(&mut line)?;
        let l = line.trim_end();
        if l.is_empty() {
            break;
        }
        if let Some((k, v)) = l.split_once(':') {
            let v = v.trim().to_string();
            match k.trim().to_ascii_lowercase().as_str() {
                "host" => host = Some(v),
                "origin" => origin = Some(v),
                "content-type" => content_type = Some(v.to_ascii_lowercase()),
                "content-length" => length = v.parse().map_err(|_| "400 Bad Request")?,
                "transfer-encoding" => return Err("501 Not Implemented"),
                _ => {}
            }
        }
    }
    drop(read_line);

    if length > MAX_BODY {
        return Err("413 Payload Too Large");
    }
    let mut body = vec![0u8; length];
    reader.read_exact(&mut body).map_err(|_| "400 Bad Request")?;
    Ok(Request { method, path, host, origin, content_type, body })
}

fn respond(out: &mut TcpStream, status: &str, mime: &str, body: &[u8], head_only: bool) -> std::io::Result<()> {
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nCache-Control: no-cache\r\n\
         X-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: {CSP}\r\n\
         Connection: close\r\n\r\n",
        body.len()
    );
    out.write_all(head.as_bytes())?;
    if !head_only {
        out.write_all(body)?;
    }
    out.flush()
}
