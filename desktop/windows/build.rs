use std::path::Path;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=shelfsend.ico");
    println!("cargo:rerun-if-changed=generated/bridge.js");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    assert!(
        Path::new("generated/bridge.js").exists(),
        "generated/bridge.js is missing. Run `npm ci && npm run build:windows-bridge` in the repository root first."
    );
    winresource::WindowsResource::new()
        .set_icon("shelfsend.ico")
        .set("ProductName", "ShelfSend")
        .set("FileDescription", "ShelfSend")
        .set("LegalCopyright", "GPL-3.0-or-later")
        .set_manifest(include_str!("shelfsend.manifest"))
        .compile()
        .expect("the Windows icon and version details should compile");
}
