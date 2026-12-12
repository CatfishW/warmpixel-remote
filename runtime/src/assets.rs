//! Loopback origin for WebKit's bundled (and signed OTA-updated) iOS controller.
use std::{
    ffi::{c_char, CStr},
    fs::File,
    io::{self, BufRead, BufReader, Write},
    net::{TcpListener, TcpStream},
    path::{Component, Path, PathBuf},
    sync::{mpsc::sync_channel, Arc, Mutex, OnceLock, RwLock},
    thread,
    time::Duration,
};

static ACTIVE_ROOT: OnceLock<Arc<RwLock<PathBuf>>> = OnceLock::new();
static ACTIVE_PORT: Mutex<Option<u16>> = Mutex::new(None);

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

fn serve(mut stream: TcpStream, root_lock: &RwLock<PathBuf>, origin: &str) -> io::Result<()> {
    use std::io::Read;
    let _ = stream.set_nodelay(true);
    stream.set_read_timeout(Some(Duration::from_secs(3)))?;
    stream.set_write_timeout(Some(Duration::from_secs(10)))?;
    let mut reader = BufReader::new((&stream).take(8192));
    let mut line = String::new();
    reader.read_line(&mut line)?;
    let mut request = line.split_ascii_whitespace();
    let root = root_lock.read().unwrap_or_else(|e| e.into_inner()).clone();
    let uri = (request.next() == Some("GET"))
        .then(|| request.next())
        .flatten()
        .map(str::to_string);
    let file = uri.as_deref().and_then(|u| asset_path(&root, u));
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
    let cache = if uri.as_deref().is_some_and(|u| u.starts_with("/assets/")) {
        "public, max-age=31536000, immutable"
    } else {
        "no-store"
    };
    write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nCache-Control: {cache}\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n",file.metadata()?.len())?;
    io::copy(&mut file, &mut stream)?;
    Ok(())
}

/// # Safety
/// root must be a valid NUL-terminated path for the embedded or verified OTA bundle.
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
    let mut started = ACTIVE_PORT.lock().unwrap_or_else(|e| e.into_inner());
    let root_lock = ACTIVE_ROOT
        .get_or_init(|| Arc::new(RwLock::new(root.clone())))
        .clone();
    *root_lock.write().unwrap_or_else(|e| e.into_inner()) = root;
    if let Some(port) = *started {
        return port;
    }
    let Ok(listener) = TcpListener::bind(("127.0.0.1", preferred_port))
        .or_else(|_| TcpListener::bind(("127.0.0.1", 0)))
    else {
        return 0;
    };
    let Ok(addr) = listener.local_addr() else {
        return 0;
    };
    let port = addr.port();
    *started = Some(port);
    drop(started);
    thread::spawn(move || {
        let (tx, rx) = sync_channel::<TcpStream>(12);
        let rx = Arc::new(Mutex::new(rx));
        for _ in 0..3 {
            let (rx, root_lock, origin) = (rx.clone(), root_lock.clone(), addr.to_string());
            thread::spawn(move || loop {
                let stream = rx.lock().unwrap_or_else(|e| e.into_inner()).recv();
                let Ok(stream) = stream else { break };
                let _ = serve(stream, &root_lock, &origin);
            });
        }
        for stream in listener.incoming().flatten() {
            let _ = tx.try_send(stream);
        }
    });
    port
}

/// Atomically switch the live loopback asset server to a verified OTA bundle directory.
/// # Safety
/// root must be a valid NUL-terminated directory path containing index.html.
#[no_mangle]
pub unsafe extern "C" fn wpr_set_assets_root(root: *const c_char) -> i32 {
    if root.is_null() {
        return 0;
    }
    let Ok(path) = CStr::from_ptr(root).to_str() else {
        return 0;
    };
    let Ok(dir) = Path::new(path).canonicalize() else {
        return 0;
    };
    if !dir.join("index.html").is_file() {
        return 0;
    }
    let Some(lock) = ACTIVE_ROOT.get() else {
        return 0;
    };
    *lock.write().unwrap_or_else(|e| e.into_inner()) = dir;
    1
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::CString;
    use std::io::Read;

    fn http_get(port: u16, path: &str) -> String {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let req = format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n");
        s.write_all(req.as_bytes()).unwrap();
        let mut resp = String::new();
        s.read_to_string(&mut resp).unwrap();
        resp
    }

    #[test]
    fn start_assets_is_idempotent_and_switches_root() {
        let base = std::env::temp_dir().join(format!("wpr-assets-test-{}", std::process::id()));
        let dir1 = base.join("v1");
        let dir2 = base.join("v2");
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&dir1).unwrap();
        std::fs::create_dir_all(&dir2).unwrap();
        std::fs::write(dir1.join("index.html"), "hello-v1").unwrap();
        std::fs::write(dir2.join("index.html"), "hello-v2").unwrap();

        let c1 = CString::new(dir1.to_str().unwrap()).unwrap();
        let c2 = CString::new(dir2.to_str().unwrap()).unwrap();
        let p1 = unsafe { wpr_start_assets(c1.as_ptr(), 0) };
        assert!(p1 > 0);
        assert!(http_get(p1, "/").ends_with("hello-v1"));

        // Re-invoking wpr_start_assets (e.g. iOS UIScene reconnect) reuses the exact
        // same loopback listener port and updates the active asset root cleanly.
        let p2 = unsafe { wpr_start_assets(c2.as_ptr(), 0) };
        assert_eq!(p1, p2);
        assert!(http_get(p1, "/").ends_with("hello-v2"));

        assert_eq!(unsafe { wpr_set_assets_root(c1.as_ptr()) }, 1);
        assert!(http_get(p1, "/").ends_with("hello-v1"));

        let _ = std::fs::remove_dir_all(&base);
    }
}
