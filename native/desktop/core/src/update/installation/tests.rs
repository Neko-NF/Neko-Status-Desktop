use super::*;
use sha2::{Digest, Sha256};
use tempfile::TempDir;

const VERSION: &str = "2.0.0-alpha.1";

// Mirror the helper's output independently of the reader's filename list.
fn fixture(product: Product) -> (TempDir, PathBuf) {
    #[cfg(not(windows))]
    let dir = tempfile::tempdir().unwrap();
    #[cfg(windows)]
    let dir = {
        // A hosted runner's TEMP may be an 8.3 alias. Use the normalized
        // DOS spelling the shell would have supplied for a real slot.
        let temp = fs::canonicalize(std::env::temp_dir()).unwrap();
        let dos = temp.to_str().unwrap().strip_prefix(r"\\?\").unwrap();
        tempfile::tempdir_in(dos).unwrap()
    };
    let (key, title) = match product {
        Product::Native => ("NekoNextNative", "Neko Next Native"),
        Product::Tauri => ("NekoNextTauri", "Neko Next Tauri"),
    };
    let root = dir.path().join("Programs").join(title);
    fs::create_dir_all(&root).unwrap();
    let exe = format!("{key}.exe");
    let mut marker = format!("neko-package-v1\n{key}\n{VERSION}\n");
    for name in [
        exe.as_str(),
        "LICENSE.txt",
        "THIRD-PARTY-NOTICES.txt",
        "README.txt",
        "FONT-LICENSE.txt",
        "Uninstall.exe",
        ".menu.lnk",
    ] {
        if key == "NekoNextTauri" && name == "FONT-LICENSE.txt" {
            continue;
        }
        fs::write(root.join(name), name).unwrap();
        marker.push_str(&format!("{:x}\n", Sha256::digest(name.as_bytes())));
    }
    fs::write(root.join(".neko-package"), marker).unwrap();
    (dir, root.join(exe))
}

fn inspect(dir: &TempDir, running: &Path, product: Product) -> Result<Installation, Issue> {
    Installation::inspect(
        dir.path(),
        running,
        product,
        VERSION,
        &AtomicBool::new(false),
    )
}

#[test]
fn both_complete_slots_pin_the_exact_host_and_reject_other_locations() {
    for product in [Product::Native, Product::Tauri] {
        let (dir, exe) = fixture(product);
        let held = inspect(&dir, &exe, product).unwrap();
        let mut contents = String::new();
        held.host().unwrap().read_to_string(&mut contents).unwrap();
        assert_eq!(contents, product.executable());
        held.recheck(dir.path(), &exe).unwrap();
        let other = dir.path().join("portable").join(product.executable());
        assert!(inspect(&dir, &other, product).is_err());
        assert!(held.recheck(dir.path(), &other).is_err());
        assert!(held.recheck(&dir.path().join("moved"), &exe).is_err());
        assert!(inspect(&dir, &exe.with_file_name("Renamed.exe"), product).is_err());
        assert!(
            Installation::inspect(dir.path(), &exe, product, "2.0.0", &AtomicBool::new(false))
                .is_err()
        );
        assert!(matches!(
            Installation::inspect(dir.path(), &exe, product, VERSION, &AtomicBool::new(true)),
            Err(Issue::Cancelled)
        ));
        fs::write(exe.with_file_name("extra"), b"unknown").unwrap();
        assert!(held.recheck(dir.path(), &exe).is_err());
        assert!(inspect(&dir, &exe, product).is_err());
        #[cfg(windows)]
        {
            assert!(fs::OpenOptions::new().write(true).open(&exe).is_err());
            assert!(fs::rename(&exe, exe.with_file_name("replacement")).is_err());
        }
        drop(held);
        // No long-lived handle can block the installation helper.
        fs::rename(&exe, exe.with_file_name("replacement")).unwrap();
    }
}

#[test]
fn malformed_receipts_and_changed_payloads_never_identify_an_installation() {
    let (dir, exe) = fixture(Product::Native);
    let path = exe.with_file_name(RECEIPT);
    let valid = fs::read_to_string(&path).unwrap();
    let rejected = || assert!(inspect(&dir, &exe, Product::Native).is_err());
    assert!(inspect(&dir, &exe, Product::Tauri).is_err());
    for malformed in [
        valid.replace("v1", "v2"),
        valid.replace("NekoNextNative", "NekoNextTauri"),
        valid.replace(VERSION, "2.0.0"),
        valid.replace(valid.lines().nth(3).unwrap(), &"0".repeat(64)),
        valid.replace(valid.lines().nth(4).unwrap(), "01234567"),
        valid.trim_end().into(),
        format!("{valid}\n"),
        format!("{valid}{}\n", "0".repeat(64)),
        "x".repeat(2049),
    ] {
        fs::write(&path, malformed).unwrap();
        rejected();
    }
    fs::remove_file(&path).unwrap();
    rejected();
    fs::write(&path, valid).unwrap();
    for name in payload(Product::Native) {
        let file = exe.with_file_name(&name);
        fs::write(&file, "x".repeat(name.len())).unwrap();
        rejected();
        fs::remove_file(&file).unwrap();
        rejected();
        fs::write(&file, name).unwrap();
    }
    assert!(inspect(&dir, &exe, Product::Native).is_ok());
}

#[test]
fn receipts_and_all_members_reject_hard_links() {
    let (dir, exe) = fixture(Product::Tauri);
    for name in payload(Product::Tauri).into_iter().chain([RECEIPT.into()]) {
        let alias = dir.path().join("alias");
        fs::hard_link(exe.with_file_name(name), &alias).unwrap();
        assert!(inspect(&dir, &exe, Product::Tauri).is_err());
        fs::remove_file(alias).unwrap();
    }
}

#[cfg(unix)]
#[test]
fn ancestor_links_file_links_and_same_content_replacements_are_rejected() {
    use std::os::unix::fs::symlink;
    let (dir, exe) = fixture(Product::Native);
    let held = inspect(&dir, &exe, Product::Native).unwrap();
    let saved = dir.path().join("saved");
    fs::rename(&exe, &saved).unwrap();
    fs::copy(&saved, &exe).unwrap();
    assert!(held.recheck(dir.path(), &exe).is_err());
    fs::remove_file(&exe).unwrap();
    symlink(&saved, &exe).unwrap();
    assert!(inspect(&dir, &exe, Product::Native).is_err());
    fs::remove_file(&exe).unwrap();
    fs::rename(&saved, &exe).unwrap();
    let programs = dir.path().join("Programs");
    fs::rename(&programs, &saved).unwrap();
    symlink(&saved, &programs).unwrap();
    assert!(inspect(&dir, &exe, Product::Native).is_err());
    assert!(held.recheck(dir.path(), &exe).is_err());
}

// The verifier supplies the exact two files it just checked on a clean hosted
// machine. Exercise receipt and image locks only. No Live, feed or installer.
#[cfg(windows)]
#[test]
#[ignore = "only scripts/desktop-package/verify.ps1 on a fresh Windows runner"]
fn read_only_hosted_package() {
    use std::{env, ptr::null_mut};
    use windows_sys::Win32::UI::Shell::SHGetFolderPathW;

    let input = |name: &str| env::var(name).expect("missing hosted fixture input");
    assert!(
        input("GITHUB_ACTIONS") == "true"
            && input("RUNNER_ENVIRONMENT") == "github-hosted"
            && input("RUNNER_OS") == "Windows"
            && input("RUNNER_ARCH") == "X64"
    );
    let product = match input("NEKO_TEST_PACKAGE_RUNTIME").as_str() {
        "Native" => Product::Native,
        "Tauri" => Product::Tauri,
        _ => panic!("unexpected package"),
    };
    let digest = input("NEKO_TEST_PACKAGE_SHA256");
    assert!(digest.len() == 64 && digest.bytes().all(|c| c.is_ascii_hexdigit()));
    let installed = PathBuf::from(input("NEKO_TEST_PACKAGE_APP"));
    let temp = PathBuf::from(input("RUNNER_TEMP"));
    let scratch = PathBuf::from(input("NEKO_TEST_PACKAGE_SCRATCH"));
    assert!(temp.is_absolute() && scratch.parent() == Some(temp.as_path()));
    let portable = scratch.join("便携 版").join(product.executable());

    // Resolve the shell folder independently of the .NET path in verify.ps1.
    let mut local = [0u16; 260];
    // SAFETY: MAX_PATH output, no creation, owner or access token.
    let status =
        unsafe { SHGetFolderPathW(null_mut(), 0x1c | 0x4000, null_mut(), 0, local.as_mut_ptr()) };
    assert_eq!(status, 0);
    let end = local.iter().position(|c| *c == 0).unwrap();
    let local = PathBuf::from(String::from_utf16(&local[..end]).unwrap());

    let stop = AtomicBool::new(false);
    let version = crate::model::VERSION;
    let slot = Installation::inspect(&local, &installed, product, version, &stop).unwrap();
    let mut host = slot.host().unwrap();
    let _directory = Cache::open(portable.parent().unwrap(), false).unwrap();
    let mut zip = cache::lock(&portable).unwrap();
    let host_id = cache::identity(&host).unwrap();
    assert_ne!(host_id, cache::identity(&zip).unwrap());
    for file in [&mut host, &mut zip] {
        let size = file.metadata().unwrap().len();
        assert!((1..=FILE_LIMIT).contains(&size));
        cache::verify_bytes(file, size, &digest, &stop).unwrap();
    }
    slot.recheck(&local, &installed).unwrap();
    assert!(location(&local, &portable, product).is_err());
    assert!(Installation::inspect(&local, &portable, product, version, &stop).is_err());
    assert!(slot.recheck(&local, &portable).is_err());
    println!("Verified hosted package layout for {}", product.label());
}
