#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
// The parts that don't need Windows are built and tested on every system.
#![cfg_attr(not(windows), allow(dead_code))]

mod dates;
mod protocol;
mod server;

#[cfg(windows)]
mod app;
#[cfg(windows)]
mod files;
#[cfg(windows)]
mod kindle;
#[cfg(windows)]
mod worker;

#[cfg(windows)]
fn main() {
    app::run();
}

#[cfg(not(windows))]
fn main() {
    eprintln!("ShelfSend for Windows only runs on Windows.");
    std::process::exit(1);
}
