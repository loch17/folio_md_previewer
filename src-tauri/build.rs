use std::env;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

fn copy_dir_recursive(src: &Path, dst: &Path) -> io::Result<()> {
    println!("cargo:rerun-if-changed={}", src.display());
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_recursive(&src_path, &dst_path)?;
        } else if file_type.is_file() {
            println!("cargo:rerun-if-changed={}", src_path.display());
            fs::copy(&src_path, &dst_path)?;
        }
    }
    Ok(())
}

fn sync_frontend_dist() -> io::Result<()> {
    // Use runtime CARGO_MANIFEST_DIR (not env!()) so moving the repo with a shared target cache never syncs a stale path.
    let manifest_dir = PathBuf::from(
        env::var_os("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR must be set at build-script runtime"),
    );
    let project_root = manifest_dir.parent().expect("src-tauri must sit inside project root");
    let dist_dir = manifest_dir.join("dist");

    if dist_dir.exists() {
        fs::remove_dir_all(&dist_dir)?;
    }
    fs::create_dir_all(&dist_dir)?;

    for file in ["index.html", "nano.html", "launcher.html", "favicon.svg"] {
        let src = project_root.join(file);
        println!("cargo:rerun-if-changed={}", src.display());
        if src.is_file() {
            fs::copy(&src, dist_dir.join(file))?;
        }
    }

    for dir in ["js", "styles", "vendor"] {
        let src = project_root.join(dir);
        if src.is_dir() {
            copy_dir_recursive(&src, &dist_dir.join(dir))?;
        }
    }

    for icon_file in ["icons/icon.ico", "icons/32x32.png", "icons/128x128.png"] {
        println!("cargo:rerun-if-changed={}", manifest_dir.join(icon_file).display());
    }

    Ok(())
}

fn main() {
    sync_frontend_dist().expect("Failed to sync frontend runtime files into src-tauri/dist");
    tauri_build::build();
}
