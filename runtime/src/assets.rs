//! Loopback origin for WebKit's bundled iOS controller.
use std::{
    ffi::{c_char, CStr},
    fs::File,
    io::{self, BufRead, BufReader, Write},
    net::{TcpListener, TcpStream},
    path::{Component, Path, PathBuf},
    sync::{mpsc::sync_channel, Arc, Mutex},
    thread,
    time::Duration,
};

fn asset_path(root: &Path, uri: &str) -> Option<PathBuf> {
    let path = uri.strip_prefix('/')?.split('?').next()?;
    let path = if path.is_empty() { "index.html" } else { path };
    // Vite emits ASCII hashed asset names. Reject encoded or ambiguous paths.
    if !path
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"/._-".contains(&b))
    {
        return None;
    }
    if !Path::new(path)
        .components()
        .all(|c| matches!(c, Component::Normal(_)))
    {
        return None;
    }
    let file = root.join(path).canonicalize().ok()?;
    (file.starts_with(root) && file.is_file()).then_some(file)
}

fn serve(mut stream: TcpStream, root: &Path, origin: &str) -> io::Result<()> {
    use std::io::Read;
    let _ = stream.set_nodelay(true);
    stream.set_read_timeout(Some(Duration::from_secs(3)))?;
    stream.set_write_timeout(Some(Duration::from_secs(10)))?;
    let mut reader = BufReader::new((&stream).take(8192));
    let mut line = String::new();
    reader.read_line(&mut line)?;
    let mut request = line.split_ascii_whitespace();
    let file = (request.next() == Some("GET"))
        .then(|| asset_path(root, request.next()?))
        .flatten();
    let mut valid_host = false;
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            return Ok(());
        }
        if line == "\r\n" {
            break;
        }
        if let Some((name, value)) = line.trim_end().split_once(':') {
            if name.eq_ignore_ascii_case("host") {
                valid_host = value.trim() == origin;
            }
        }
    }
    let Some(path) = file.filter(|_| valid_host) else {
        return stream.write_all(
            b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
    };
    let mut file = File::open(&path)?;
    let mime = match path.extension().and_then(|s| s.to_str()) {
        Some("html") => "text/html; charset=utf-8",
        Some("js") => "text/javascript",
        Some("css") => "text/css",
        Some("wasm") => "application/wasm",
        Some("png") => "image/png",
        Some("svg") => "image/svg+xml",
        Some("woff2") => "font/woff2",
        Some("webmanifest") => "application/manifest+json",
        _ => "application/octet-stream",
    };
    write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n",file.metadata()?.len())?;
    io::copy(&mut file, &mut stream)?;
    Ok(())
}

/// # Safety
/// root must be a valid NUL-terminated path for the embedded, read-only bundle.
#[no_mangle]
pub unsafe extern "C" fn wpr_start_assets(root: *const c_char, preferred_port: u16) -> u16 {
    if root.is_null() {
        return 0;
    }
    let Ok(path) = CStr::from_ptr(root).to_str() else {
        return 0;
    };
    let Ok(root) = Path::new(path).canonicalize() else {
        return 0;
    };
    if !root.join("index.html").is_file() {
        return 0;
    }
    let Ok(listener) = TcpListener::bind(("127.0.0.1", preferred_port))
        .or_else(|_| TcpListener::bind(("127.0.0.1", 0)))
    else {
        return 0;
    };
    let Ok(addr) = listener.local_addr() else {
        return 0;
    };
    thread::spawn(move || {
        let (tx, rx) = sync_channel::<TcpStream>(12);
        let rx = Arc::new(Mutex::new(rx));
        for _ in 0..3 {
            let (rx, root, origin) = (rx.clone(), root.clone(), addr.to_string());
            thread::spawn(move || loop {
                let stream = rx.lock().unwrap().recv();
                let Ok(stream) = stream else { break };
                let _ = serve(stream, &root, &origin);
            });
        }
        for stream in listener.incoming().flatten() {
            let _ = tx.try_send(stream);
        }
    });
    addr.port()
}
