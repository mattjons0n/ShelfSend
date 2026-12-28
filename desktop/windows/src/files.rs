//! Where the app keeps its settings, its log and the browser's own data.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::dates;
use crate::server;

const MAX_LOG_BYTES: u64 = 1024 * 1024;

pub fn folder() -> PathBuf {
    std::env::var_os("LOCALAPPDATA")
        .map_or_else(std::env::temp_dir, PathBuf::from)
        .join("ShelfSend")
}

pub fn browser_data() -> PathBuf {
    folder().join("WebView2")
}

pub fn log_file() -> PathBuf {
    folder().join("shelfsend.log")
}

fn server_file() -> PathBuf {
    folder().join("server.txt")
}

pub fn saved_server() -> Option<String> {
    server::parse_address(&fs::read_to_string(server_file()).ok()?).ok()
}

pub fn save_server(origin: &str) -> std::io::Result<()> {
    fs::create_dir_all(folder())?;
    fs::write(server_file(), origin)
}

/// Starts a new log once the old one is large, so it never needs tidying up.
pub fn start_log() {
    let _ = fs::create_dir_all(folder());
    if fs::metadata(log_file()).is_ok_and(|file| file.len() > MAX_LOG_BYTES) {
        let _ = fs::remove_file(log_file());
    }
    log(&format!("ShelfSend for Windows {} started", env!("CARGO_PKG_VERSION")));
}

/// Problems with the log never get in the way of the app.
pub fn log(message: &str) {
    let seconds =
        SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |time| time.as_secs() as i64);
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(log_file()) {
        let _ = writeln!(file, "{}Z {message}", dates::mtp_from_unix(seconds));
    }
}
