use std::{fs, path::Path};

fn main() {
    let web = Path::new("../../../dist/next/web");
    println!("cargo:rerun-if-changed={}", web.display());
    println!("cargo:rerun-if-changed=../../../client/version.json");
    const ALLOWED: [&str; 3] = ["app.css", "app.js", "index.html"];
    let entries =
        fs::read_dir(web).expect("run 'node scripts/next.mjs web' from the repository root");
    for entry in entries {
        let entry = entry.expect("read web package");
        assert!(
            entry.file_type().is_ok_and(|kind| kind.is_file())
                && ALLOWED.contains(&entry.file_name().to_string_lossy().as_ref()),
            "unexpected file in web package"
        );
    }
    for file in ALLOWED {
        assert!(web.join(file).is_file(), "missing {file} in web package");
    }
    let manifest = tauri_build::AppManifest::new().commands(&[
        "request",
        "watch_view",
        "resume_view",
        "remember_view",
        "interactive",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("Tauri build configuration");
}
