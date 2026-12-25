//! Synthetic catalog, response stream and signer only. No network, system
//! trust store edits, package execution, or user configuration here.
use super::*;

#[test]
fn signed_files_need_the_same_leaf_product_and_exact_versions() {
    let signed = |name: &str, version: &str, certificate: &[u8]| SignedFile {
        certificate: certificate.into(),
        name: name.into(),
        version: version.into(),
    };
    let host = signed("Neko Next Native", "2.0.0", b"leaf-A");
    let installer = signed("Neko Next Native", "2.0.1", b"leaf-A");
    let check =
        |a: &SignedFile, b: &SignedFile| same_product(a, b, Product::Native, "2.0.0", "2.0.1");
    assert_eq!(check(&host, &installer), Ok(()));
    for other in [
        signed("Neko Next Native", "2.0.1", b"leaf-B"),
        signed("Neko Next Native", "2.0.1", b""),
        signed("Neko Next Native", "2.0.1-beta.1", b"leaf-A"),
        signed("Neko Next Tauri", "2.0.1", b"leaf-A"),
    ] {
        assert_eq!(check(&host, &other), Err(Issue::Integrity));
    }
    assert_eq!(check(&installer, &installer), Err(Issue::Integrity));
}

use super::feed::{Body, Feed, RELEASES, Response};
use reqwest::header::{self, HeaderMap};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    cell::{Cell, RefCell},
    collections::VecDeque,
    fs,
    path::Path,
};
use tempfile::tempdir;
use tokio::sync::Notify;

const DATA: &[u8] = b"synthetic installer bytes only";
const CDN: &str = "https://release-assets.githubusercontent.com/github-production-release-asset/1/synthetic?sig=not-logged";
const FIRST: &str = "2.0.0-alpha.1";
const STABLE: Channel = Channel::Stable;

fn digest() -> String {
    format!("{:x}", Sha256::digest(DATA))
}

fn release(product: Product, tag: &str) -> Value {
    let version = tag.strip_prefix('v').unwrap_or(tag);
    json!({
        "tag_name":tag, "draft":false, "prerelease":tag.contains('-'),
        "assets":[{
            "name":product.filename(version), "state":"uploaded", "size":DATA.len(),
            "digest":format!("sha256:{}", digest()), "browser_download_url":product.url(version)
        }]
    })
}

fn portable(product: Product, tag: &str) -> Value {
    let mut record = release(product, tag);
    let entry = &mut record["assets"][0];
    for key in ["name", "browser_download_url"] {
        entry[key] = entry[key].as_str().unwrap().replace(".exe", ".zip").into();
    }
    record
}

fn native(tag: &str) -> Value {
    release(Product::Native, tag)
}

#[test]
fn shared_release_fixtures_choose_identical_versions_for_both_products() {
    #[derive(Deserialize)]
    struct Case {
        channel: Channel,
        current: String,
        tags: Vec<String>,
        expected: Option<String>,
    }
    let cases: Vec<Case> =
        serde_json::from_str(include_str!("../../../../../tests/next/updates.json")).unwrap();
    for product in [Product::Native, Product::Tauri] {
        for case in &cases {
            let data = Value::Array(case.tags.iter().map(|t| release(product, t)).collect());
            let plan = catalog::select(&data, product, case.channel, &case.current).unwrap();
            assert_eq!(plan.next.map(|a| a.version), case.expected);
            let data = Value::Array(case.tags.iter().map(|t| portable(product, t)).collect());
            let manual = catalog::portable_version(&data, product, case.channel, &case.current);
            assert_eq!(manual.unwrap(), case.expected);
        }
    }
}

#[test]
fn manual_catalog_only_offers_complete_matching_archives() {
    let product = Product::Native;
    let latest = |list: &Value| catalog::portable_version(list, product, STABLE, FIRST);
    let zip = portable(product, "v2.0.1");
    let mixed = json!([
        native("v2.0.3"),
        portable(Product::Tauri, "v2.0.4"),
        portable(product, "v3.0.0-beta.1")
    ]);
    assert_eq!(latest(&mixed), Ok(None));
    let both = json!([zip, native("v2.0.3")]);
    assert_eq!(latest(&both), Ok(Some("2.0.1".into())));
    let plan = catalog::select(&both, product, STABLE, FIRST).unwrap();
    assert_eq!(plan.next.unwrap().version, "2.0.3");
    let only = json!([zip]);
    let no_setup = catalog::select(&only, product, STABLE, FIRST).unwrap();
    assert!(no_setup.next.is_none());
    assert_eq!(latest(&json!([zip, zip])), Err(Issue::Integrity));
    let mut duplicate = zip.clone();
    duplicate["assets"] = json!([zip["assets"][0], zip["assets"][0]]);
    assert_eq!(latest(&json!([duplicate])), Err(Issue::Integrity));
    for (key, value) in [
        ("browser_download_url", json!(product.url("2.0.1"))),
        (
            "browser_download_url",
            json!("https://example.org/wrong.zip"),
        ),
        ("size", json!(0)),
        ("digest", json!("sha256:bad")),
        ("state", json!("open")),
    ] {
        let mut bad = zip.clone();
        bad["assets"][0][key] = value;
        let list = json!([bad, portable(product, "v2.0.0")]);
        assert_eq!(latest(&list), Err(Issue::Integrity));
    }
}

struct Chunks {
    pending: VecDeque<Result<Vec<u8>, Issue>>,
    pause: Option<Arc<Notify>>,
}

impl Body for Chunks {
    async fn chunk(&mut self) -> Result<Option<impl AsRef<[u8]>>, Issue> {
        if let Some(bytes) = self.pending.pop_front() {
            return bytes.map(Some);
        }
        if let Some(notify) = &self.pause {
            notify.notify_one();
            std::future::pending::<()>().await;
        }
        Ok(None)
    }
}

fn reply(url: &str, status: u16, data: &[u8]) -> Response<Chunks> {
    Response {
        url: url.into(),
        status,
        headers: HeaderMap::from_iter([(
            header::CONTENT_TYPE,
            "application/json; charset=utf-8".parse().unwrap(),
        )]),
        body: Chunks {
            pending: VecDeque::from([Ok(data.to_vec())]),
            pause: None,
        },
    }
}

fn redirect(url: &str, target: &str) -> Response<Chunks> {
    let mut result = reply(url, 302, &[]);
    result
        .headers
        .insert(header::LOCATION, target.parse().unwrap());
    result
}

struct Lab {
    catalog: RefCell<Value>,
    responses: RefCell<VecDeque<Response<Chunks>>>,
    requests: RefCell<Vec<String>>,
    launches: RefCell<Vec<String>>,
    verified: Cell<usize>,
    trusted: Cell<bool>,
    installed: Cell<bool>,
    still_installed: Cell<bool>,
    reject_launch: Cell<bool>,
    pause_verify: Cell<bool>,
    paused: Arc<Notify>,
}

impl Lab {
    fn new() -> Self {
        Self {
            catalog: RefCell::new(json!([native("v2.0.0")])),
            responses: RefCell::default(),
            requests: RefCell::default(),
            launches: RefCell::default(),
            verified: Cell::new(0),
            trusted: Cell::new(true),
            installed: Cell::new(true),
            still_installed: Cell::new(true),
            reject_launch: Cell::new(false),
            pause_verify: Cell::new(false),
            paused: Arc::new(Notify::new()),
        }
    }

    fn queue(&self, value: Response<Chunks>) {
        self.responses.borrow_mut().push_back(value);
    }
}

impl Feed for Lab {
    type Body = Chunks;
    async fn get(&self, url: &str, installer: bool) -> Result<Response<Chunks>, Issue> {
        self.requests.borrow_mut().push(url.to_string());
        assert_eq!(installer, url != RELEASES);
        if let Some(value) = self.responses.borrow_mut().pop_front() {
            return Ok(value);
        }
        if installer {
            Ok(reply(url, 200, DATA))
        } else {
            Ok(reply(
                url,
                200,
                self.catalog.borrow().to_string().as_bytes(),
            ))
        }
    }
}

impl Platform for Lab {
    type Installation = ();

    async fn installed(&self, _: Product, _: &str) -> Result<(), Issue> {
        self.installed.get().then_some(()).ok_or(Issue::Unavailable)
    }

    async fn recheck(&self, _: &()) -> Result<(), Issue> {
        self.still_installed
            .get()
            .then_some(())
            .ok_or(Issue::Unavailable)
    }

    async fn verify(&self, image: Locked, _: &(), _: &str) -> Result<Locked, Issue> {
        assert_eq!(fs::read(&image.path).unwrap(), DATA);
        self.verified.set(self.verified.get() + 1);
        if self.pause_verify.get() {
            self.paused.notify_one();
            std::future::pending::<()>().await;
        }
        require(self.trusted.get())?;
        Ok(image)
    }

    fn launch(&self, image: &Locked, _: &()) -> Result<(), Issue> {
        if self.reject_launch.get() {
            return Err(Issue::Unavailable);
        }
        assert_eq!(fs::read(&image.path).unwrap(), DATA);
        #[cfg(windows)]
        {
            // Exercise the real Windows lock with a private synthetic file.
            assert!(
                fs::OpenOptions::new()
                    .write(true)
                    .open(&image.path)
                    .is_err()
            );
            assert!(fs::rename(&image.path, image.path.with_extension("replaced")).is_err());
        }
        self.launches.borrow_mut().push(
            image
                .path
                .file_name()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
        );
        Ok(())
    }
}

fn native_updater(dir: &Path) -> Updater {
    Updater::new(dir.into(), Runtime::Native)
}

fn cache(dir: &Path) -> PathBuf {
    dir.join("native-updates")
}

fn package(dir: &Path, version: &str) -> PathBuf {
    cache(dir).join(Product::Native.filename(version))
}

fn files(dir: &Path) -> Vec<String> {
    fs::read_dir(cache(dir))
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect()
}

async fn download(lab: &Lab, dir: &Path, version: &str) -> Updater {
    let mut updater = native_updater(dir);
    let offered = updater
        .run_with(lab, version, Action::Check, STABLE)
        .await
        .unwrap();
    assert_eq!(offered.phase, Phase::Available);
    let ready = updater
        .run_with(lab, version, Action::Download, STABLE)
        .await
        .unwrap();
    assert_eq!(ready.phase, Phase::Verified);
    assert_eq!(ready.version, offered.version);
    updater
}

#[tokio::test]
async fn manual_checks_only_fetch_the_catalog_and_discard_even_a_verified_plan() {
    let dir = tempdir().unwrap();
    let lab = Lab::new();
    let mut updater = download(&lab, dir.path(), FIRST).await;
    let before = files(dir.path());
    let checks = lab.verified.get();
    lab.requests.borrow_mut().clear();
    lab.installed.set(false);
    lab.catalog.replace(json!([
        portable(Product::Native, "v2.0.0"),
        native("v3.0.0")
    ]));
    for (version, next) in [(FIRST, Some("2.0.0")), ("2.0.0", None)] {
        let state = updater
            .run_with(&lab, version, Action::Check, STABLE)
            .await
            .unwrap();
        assert_eq!(
            state,
            Update {
                phase: Phase::Manual,
                version: next.map(String::from),
                issue: None,
                rollback: false
            }
        );
        assert!(updater.plan.is_none());
    }
    // Even if the next action could prove installation, the manual check
    // conferred no download, install or rollback authority.
    lab.installed.set(true);
    for action in [Action::Download, Action::Install, Action::Rollback] {
        assert_eq!(
            updater.run_with(&lab, FIRST, action, STABLE).await,
            Err(Issue::Unavailable)
        );
    }
    assert_eq!(*lab.requests.borrow(), [RELEASES, RELEASES]);
    assert_eq!(lab.verified.get(), checks);
    assert_eq!(files(dir.path()), before);
    assert!(lab.launches.borrow().is_empty());
}

#[tokio::test]
async fn losing_the_slot_blocks_download_or_handoff_including_the_final_gap() {
    for late in [false, true] {
        let dir = tempdir().unwrap();
        let lab = Lab::new();
        let mut updater = native_updater(dir.path());
        updater
            .run_with(&lab, FIRST, Action::Check, STABLE)
            .await
            .unwrap();
        let eligible = if late {
            &lab.still_installed
        } else {
            &lab.installed
        };
        eligible.set(false);
        assert_eq!(
            updater
                .run_with(&lab, FIRST, Action::Download, STABLE)
                .await,
            Err(Issue::Unavailable)
        );
        assert!(updater.plan.is_none());
        if late {
            assert!(files(dir.path()).is_empty());
        } else {
            assert!(!cache(dir.path()).exists());
            assert_eq!(*lab.requests.borrow(), [RELEASES]);
        }
        eligible.set(true);
        let mut cached = download(&lab, dir.path(), FIRST).await;
        eligible.set(false);
        assert_eq!(
            cached.run_with(&lab, FIRST, Action::Install, STABLE).await,
            Err(Issue::Unavailable)
        );
        assert!(cached.plan.is_none());
        assert!(lab.launches.borrow().is_empty());
        assert_eq!(files(dir.path()), [Product::Native.filename("2.0.0")]);
        let manual = cached
            .run_with(&lab, FIRST, Action::Check, STABLE)
            .await
            .unwrap();
        assert_eq!(manual.phase, Phase::Manual);
        assert!(!manual.rollback && cached.plan.is_none());
    }
}

#[tokio::test]
async fn isolated_binary_never_uses_live_network_and_products_never_mix() {
    let dir = tempdir().unwrap();
    let lab = Lab::new();
    let mut tauri = Updater::new(dir.path().into(), Runtime::Tauri);
    assert_eq!(
        tauri.run(Action::Check, STABLE).await,
        Err(Issue::Unavailable)
    );
    assert_eq!(
        tauri
            .run_with(&lab, FIRST, Action::Check, STABLE)
            .await
            .unwrap()
            .phase,
        Phase::Current
    );
    assert_eq!(
        tauri.run_with(&lab, FIRST, Action::Download, STABLE).await,
        Err(Issue::Unavailable)
    );
    lab.catalog
        .replace(json!([release(Product::Tauri, "v2.0.0")]));
    assert_eq!(
        tauri
            .run_with(&lab, FIRST, Action::Check, STABLE)
            .await
            .unwrap()
            .phase,
        Phase::Available
    );
    assert_eq!(
        tauri
            .run_with(&lab, FIRST, Action::Download, STABLE)
            .await
            .unwrap()
            .phase,
        Phase::Verified
    );
    assert!(
        dir.path()
            .join("tauri-updates/NekoNext-Tauri-2.0.0-win-x64.exe")
            .is_file()
    );
    assert!(!cache(dir.path()).exists());
    assert!(lab.launches.borrow().is_empty());
}

#[tokio::test]
async fn explicit_check_download_and_handoff_are_separate_and_single_use() {
    let dir = tempdir().unwrap();
    let lab = Lab::new();
    assert!(lab.requests.borrow().is_empty());
    let mut updater = download(&lab, dir.path(), FIRST).await;
    assert_eq!(
        lab.requests.borrow().as_slice(),
        &[RELEASES, &Product::Native.url("2.0.0")]
    );
    assert!(lab.launches.borrow().is_empty());
    let mut copy = updater.clone();
    updater
        .run_with(&lab, FIRST, Action::Install, STABLE)
        .await
        .unwrap();
    assert_eq!(lab.verified.get(), 2);
    assert_eq!(
        lab.launches.borrow().as_slice(),
        &[Product::Native.filename("2.0.0")]
    );
    assert_eq!(
        copy.run_with(&lab, FIRST, Action::Install, STABLE).await,
        Err(Issue::Cancelled)
    );
    assert_eq!(lab.launches.borrow().len(), 1);
    let bytes = fs::read(cache(dir.path()).join("installed-2.0.0.json")).unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap(),
        json!({"from":FIRST,"to":"2.0.0","digest":digest()})
    );
}

#[test]
fn never_consume_drafts_alpha_nonnumeric_or_wrong_architecture() {
    let mut draft = native("v3.0.0");
    draft["draft"] = json!(true);
    let mut wrongly_tagged = native("v2.1.0");
    wrongly_tagged["prerelease"] = json!(true);
    let mut zip = native("v2.2.0");
    zip["assets"][0]["name"] = json!("NekoNext-Native-2.2.0-win-x64.zip");
    let mut arm = native("v2.3.0");
    arm["assets"][0]["name"] = json!("NekoNext-Native-2.3.0-win-arm64.exe");
    let mut path = native("v2.4.0");
    path["assets"][0]["name"] = json!("../NekoNext-Native-2.4.0-win-x64.exe");
    let data = json!([
        draft,
        wrongly_tagged,
        zip,
        arm,
        path,
        native("v3.0.0-alpha.1"),
        native("v3.0.0-rc.1"),
        native("v65536.0.0"),
        native("v2.0.-1"),
        native("v+2.0.0"),
        native("v2.0.1-beta.123456789"),
        native("v2.0.3-nightly.20260229"),
        native("v2.0.3-nightly.20261301")
    ]);
    let plan = catalog::select(&data, Product::Native, Channel::Nightly, FIRST).unwrap();
    assert!(plan.next.is_none());
    let leap = json!([native("v2.0.0-nightly.20280229")]);
    assert!(
        catalog::select(&leap, Product::Native, Channel::Nightly, FIRST)
            .unwrap()
            .next
            .is_some()
    );
}

#[test]
fn invalid_or_ambiguous_highest_release_cannot_trigger_a_downgrade() {
    let check = |data: Value| {
        assert!(matches!(
            catalog::select(&data, Product::Native, STABLE, FIRST),
            Err(Issue::Integrity)
        ))
    };
    let url = Product::Native.url("2.1.0");
    for (field, value) in [
        ("digest", Value::Null),
        ("digest", json!("sha256:bad")),
        (
            "digest",
            json!(format!("sha256:{}", digest().to_uppercase())),
        ),
        ("state", json!("open")),
        ("size", json!(0)),
        ("size", json!(512 * 1024 * 1024 + 1)),
        ("size", json!(0.5)),
        (
            "browser_download_url",
            json!(format!("{url}?token=not-logged")),
        ),
        (
            "browser_download_url",
            json!(url.replace("github.com", "github.com.invalid")),
        ),
        (
            "browser_download_url",
            json!(url.replace("Neko-NF", "Untrusted")),
        ),
        ("browser_download_url", json!(Product::Native.url("2.0.0"))),
    ] {
        let mut candidate = native("v2.1.0");
        candidate["assets"][0][field] = value;
        check(json!([native("v2.0.0"), candidate]));
    }
    let mut duplicate = native("v2.1.0");
    let asset = duplicate["assets"][0].clone();
    duplicate["assets"].as_array_mut().unwrap().push(asset);
    check(json!([native("v2.0.0"), duplicate]));
    check(json!([native("v2.1.0"), native("v2.1.0")]));
    check(Value::Array(vec![Value::Null; 31]));
    check(json!({}));
}

#[tokio::test]
async fn catalog_refuses_redirects_bad_mime_oversize_and_failed_responses() {
    let dir = tempdir().unwrap();
    let mut updater = native_updater(dir.path());
    let lab = Lab::new();
    let mut html = reply(RELEASES, 200, b"[]");
    html.headers
        .insert(header::CONTENT_TYPE, "text/html".parse().unwrap());
    let mut announced = reply(RELEASES, 200, b"[]");
    announced
        .headers
        .insert(header::CONTENT_LENGTH, "2097153".parse().unwrap());
    let mut streamed = reply(RELEASES, 200, b"[]");
    streamed
        .body
        .pending
        .push_back(Ok(vec![b' '; 2 * 1024 * 1024]));
    for (answer, expected) in [
        (html, Issue::Integrity),
        (announced, Issue::Integrity),
        (streamed, Issue::Integrity),
        (reply(RELEASES, 200, b"not JSON"), Issue::Integrity),
        (reply(RELEASES, 200, b"[\"\xff\"]"), Issue::Integrity),
        (reply("wrong-url", 200, b"[]"), Issue::Integrity),
        (redirect(RELEASES, CDN), Issue::Integrity),
        (reply(RELEASES, 403, b"[]"), Issue::Limited),
        (reply(RELEASES, 429, b"[]"), Issue::Limited),
        (reply(RELEASES, 503, b"[]"), Issue::Offline),
    ] {
        lab.queue(answer);
        assert_eq!(
            updater.run_with(&lab, FIRST, Action::Check, STABLE).await,
            Err(expected)
        );
        assert_eq!(lab.requests.take(), [RELEASES]);
        assert!(updater.plan.is_none());
    }
    assert!(!cache(dir.path()).exists());
}

#[tokio::test]
async fn only_one_installer_redirect_and_only_to_the_asset_cdn() {
    let dir = tempdir().unwrap();
    let mut updater = native_updater(dir.path());
    let url = Product::Native.url("2.0.0");
    let lab = Lab::new();
    for target in [
        CDN.replace("https:", "http:"),
        CDN.replace(".com/", ".com.invalid/"),
        CDN.replace(".com/", ".com:443/"),
        CDN.replace(".com/", ".com@invalid/"),
        CDN.replace("/1/", "/../"),
        CDN.replace("/synthetic?", "/%2fdata?"),
        CDN.replace("/synthetic?", "/synthetic/extra?"),
        format!("{CDN}#fragment"),
    ] {
        updater
            .run_with(&lab, FIRST, Action::Check, STABLE)
            .await
            .unwrap();
        lab.queue(redirect(&url, &target));
        assert_eq!(
            updater
                .run_with(&lab, FIRST, Action::Download, STABLE)
                .await,
            Err(Issue::Integrity)
        );
        assert_eq!(lab.requests.take(), [RELEASES, url.as_str()]);
        assert!(files(dir.path()).is_empty());
    }
    updater
        .run_with(&lab, FIRST, Action::Check, STABLE)
        .await
        .unwrap();
    lab.queue(redirect(&url, CDN));
    lab.queue(redirect(CDN, CDN));
    assert_eq!(
        updater
            .run_with(&lab, FIRST, Action::Download, STABLE)
            .await,
        Err(Issue::Integrity)
    );
    assert_eq!(lab.requests.take(), [RELEASES, url.as_str(), CDN]);
    updater
        .run_with(&lab, FIRST, Action::Check, STABLE)
        .await
        .unwrap();
    lab.queue(redirect(&url, CDN));
    lab.queue(reply(CDN, 200, DATA));
    let state = updater
        .run_with(&lab, FIRST, Action::Download, STABLE)
        .await
        .unwrap();
    assert_eq!(state.phase, Phase::Verified);
    assert_eq!(lab.requests.take(), [RELEASES, url.as_str(), CDN]);
    let public = serde_json::to_string(&state).unwrap();
    for secret in ["sig=", "https:", ".exe", "not-logged"] {
        assert!(!public.contains(secret));
    }
}

#[tokio::test]
async fn corrupt_partial_or_untrusted_files_are_never_published() {
    let dir = tempdir().unwrap();
    let mut updater = native_updater(dir.path());
    let url = Product::Native.url("2.0.0");
    let lab = Lab::new();
    let mut broken = reply(&url, 200, &DATA[..4]);
    broken.body.pending.push_back(Err(Issue::Offline));
    let mut size = reply(&url, 200, DATA);
    size.headers
        .insert(header::CONTENT_LENGTH, "12".parse().unwrap());
    for (answer, expected) in [
        (reply(&url, 200, &DATA[..DATA.len() - 1]), Issue::Integrity),
        (reply(&url, 200, &[DATA, DATA].concat()), Issue::Integrity),
        (reply(&url, 200, &[0; DATA.len()]), Issue::Integrity),
        (reply(&url, 206, DATA), Issue::Integrity),
        (broken, Issue::Offline),
        (size, Issue::Integrity),
    ] {
        updater
            .run_with(&lab, FIRST, Action::Check, STABLE)
            .await
            .unwrap();
        lab.queue(answer);
        assert_eq!(
            updater
                .run_with(&lab, FIRST, Action::Download, STABLE)
                .await,
            Err(expected)
        );
        assert!(files(dir.path()).is_empty());
    }
    assert_eq!(lab.verified.get(), 0);
    lab.trusted.set(false);
    updater
        .run_with(&lab, FIRST, Action::Check, STABLE)
        .await
        .unwrap();
    assert_eq!(
        updater
            .run_with(&lab, FIRST, Action::Download, STABLE)
            .await,
        Err(Issue::Integrity)
    );
    assert_eq!(lab.verified.get(), 1);
    assert!(files(dir.path()).is_empty());
    assert!(lab.launches.borrow().is_empty());
}

#[tokio::test]
async fn cache_is_rechecked_before_handoff_and_failed_handoffs_leave_no_receipt() {
    let dir = tempdir().unwrap();
    let lab = Lab::new();
    let mut updater = download(&lab, dir.path(), FIRST).await;
    let installer = package(dir.path(), "2.0.0");
    fs::write(&installer, [0; DATA.len()]).unwrap();
    assert_eq!(
        updater.run_with(&lab, FIRST, Action::Install, STABLE).await,
        Err(Issue::Integrity)
    );
    assert_eq!(
        updater.run_with(&lab, FIRST, Action::Install, STABLE).await,
        Err(Issue::Unavailable)
    );
    assert_eq!(
        updater
            .run_with(&lab, FIRST, Action::Check, STABLE)
            .await
            .unwrap()
            .phase,
        Phase::Available
    );
    updater
        .run_with(&lab, FIRST, Action::Download, STABLE)
        .await
        .unwrap();
    lab.reject_launch.set(true);
    assert_eq!(
        updater.run_with(&lab, FIRST, Action::Install, STABLE).await,
        Err(Issue::Unavailable)
    );
    assert_eq!(files(dir.path()), [Product::Native.filename("2.0.0")]);
    let mut resumed = native_updater(dir.path());
    assert_eq!(
        resumed
            .run_with(&lab, FIRST, Action::Check, STABLE)
            .await
            .unwrap()
            .phase,
        Phase::Verified
    );
    assert_eq!(
        resumed
            .run_with(&lab, FIRST, Action::Install, Channel::Beta)
            .await,
        Err(Issue::Stale)
    );
    assert!(lab.launches.borrow().is_empty());
}

#[tokio::test]
async fn receipt_failure_after_launch_does_not_restart_or_report_a_failed_handoff() {
    let dir = tempdir().unwrap();
    let lab = Lab::new();
    let mut updater = download(&lab, dir.path(), FIRST).await;
    fs::create_dir(cache(dir.path()).join("installed-2.0.0.json")).unwrap();
    updater
        .run_with(&lab, FIRST, Action::Install, STABLE)
        .await
        .unwrap();
    assert_eq!(
        updater.run_with(&lab, FIRST, Action::Install, STABLE).await,
        Err(Issue::Cancelled)
    );
    assert_eq!(lab.launches.borrow().len(), 1);
    assert!(files(dir.path()).iter().all(|n| !n.starts_with(".partial")));
}

async fn cancel_at_pause(lab: &Lab, updater: &mut Updater, action: Action) {
    let mut rival = updater.clone();
    let mut operation = Box::pin(updater.run_with(lab, FIRST, action, STABLE));
    tokio::select! {
        _ = lab.paused.notified() => {}
        result = &mut operation => panic!("unexpected completion before cancellation: {result:?}"),
        _ = tokio::time::sleep(Duration::from_secs(3)) => panic!("did not reach pause"),
    }
    assert_eq!(
        rival.run_with(lab, FIRST, Action::Check, STABLE).await,
        Err(Issue::Busy)
    );
    drop(operation);
    assert!(updater.plan.is_none());
    assert!(lab.launches.borrow().is_empty());
}

#[tokio::test]
async fn dropping_download_or_signature_check_cannot_publish_or_launch() {
    let dir = tempdir().unwrap();
    let lab = Lab::new();
    let mut updater = native_updater(dir.path());
    updater
        .run_with(&lab, FIRST, Action::Check, STABLE)
        .await
        .unwrap();
    let mut stalled = reply(&Product::Native.url("2.0.0"), 200, &DATA[..5]);
    stalled.body.pause = Some(Arc::clone(&lab.paused));
    lab.queue(stalled);
    cancel_at_pause(&lab, &mut updater, Action::Download).await;
    assert!(files(dir.path()).is_empty());
    updater
        .run_with(&lab, FIRST, Action::Check, STABLE)
        .await
        .unwrap();
    lab.pause_verify.set(true);
    cancel_at_pause(&lab, &mut updater, Action::Download).await;
    assert!(files(dir.path()).is_empty());
    lab.pause_verify.set(false);
    let mut updater = download(&lab, dir.path(), FIRST).await;
    lab.pause_verify.set(true);
    cancel_at_pause(&lab, &mut updater, Action::Install).await;
    assert_eq!(files(dir.path()), [Product::Native.filename("2.0.0")]);
    lab.pause_verify.set(false);
    assert_eq!(
        updater
            .run_with(&lab, FIRST, Action::Check, STABLE)
            .await
            .unwrap()
            .phase,
        Phase::Verified
    );
}

#[tokio::test(start_paused = true)]
async fn overall_deadlines_drop_stalled_metadata_and_installer_streams() {
    let dir = tempdir().unwrap();
    let lab = Lab::new();
    let mut updater = native_updater(dir.path());
    for (action, path, seconds) in [
        (Action::Check, RELEASES.to_string(), 60),
        (Action::Download, Product::Native.url("2.0.0"), 300),
    ] {
        if action == Action::Download {
            updater
                .run_with(&lab, FIRST, Action::Check, STABLE)
                .await
                .unwrap();
        }
        let mut pending = reply(&path, 200, b"");
        pending.body.pause = Some(Arc::clone(&lab.paused));
        lab.queue(pending);
        let before = tokio::time::Instant::now();
        assert_eq!(
            updater.run_with(&lab, FIRST, action, STABLE).await,
            Err(Issue::Timeout)
        );
        assert_eq!(before.elapsed().as_secs(), seconds);
        assert!(updater.plan.is_none());
    }
    assert!(files(dir.path()).is_empty());
    assert!(lab.launches.borrow().is_empty());
}

#[tokio::test]
async fn rollback_rechecks_the_marker_catalog_file_and_signature() {
    let dir = tempdir().unwrap();
    let lab = Lab::new();
    let mut first = download(&lab, dir.path(), FIRST).await;
    first
        .run_with(&lab, FIRST, Action::Install, STABLE)
        .await
        .unwrap();
    lab.catalog
        .replace(json!([native("v2.0.0"), native("v2.0.1")]));
    let mut next = download(&lab, dir.path(), "2.0.0").await;
    assert!(next.plan.as_ref().unwrap().previous.is_none());
    next.run_with(&lab, "2.0.0", Action::Install, STABLE)
        .await
        .unwrap();
    let mut current = native_updater(dir.path());
    let now = "2.0.1";
    assert!(
        current
            .run_with(&lab, now, Action::Check, STABLE)
            .await
            .unwrap()
            .rollback
    );
    for eligibility in [&lab.installed, &lab.still_installed] {
        let mut operation = current.clone();
        eligibility.set(false);
        assert_eq!(
            operation
                .run_with(&lab, now, Action::Rollback, STABLE)
                .await,
            Err(Issue::Unavailable)
        );
        assert!(operation.plan.is_none());
        assert_eq!(lab.launches.borrow().len(), 2);
        let state = operation
            .run_with(&lab, now, Action::Check, STABLE)
            .await
            .unwrap();
        assert_eq!(state.phase, Phase::Manual);
        assert!(!state.rollback && operation.plan.is_none());
        eligibility.set(true);
    }
    let receipt = cache(dir.path()).join("installed-2.0.1.json");
    let marker = fs::read(&receipt).unwrap();
    fs::write(&receipt, b"{}").unwrap();
    assert_eq!(
        current.run_with(&lab, now, Action::Rollback, STABLE).await,
        Err(Issue::Integrity)
    );
    assert_eq!(lab.launches.borrow().len(), 2);
    for invalid in [
        json!({"from":"2.0.0", "to":now, "digest":"wrong"}),
        json!({"from":"2.0.0", "to":"3.0.0", "digest":digest()}),
        json!({"from":"2.0.0", "to":now, "digest":digest(), "path":"forbidden"}),
        json!({"from":"1.0.0", "to":now, "digest":digest()}),
    ] {
        fs::write(&receipt, invalid.to_string()).unwrap();
        assert!(
            !current
                .run_with(&lab, now, Action::Check, STABLE)
                .await
                .unwrap()
                .rollback
        );
    }
    fs::write(&receipt, marker).unwrap();
    assert!(
        current
            .run_with(&lab, now, Action::Check, STABLE)
            .await
            .unwrap()
            .rollback
    );
    lab.trusted.set(false);
    assert_eq!(
        current.run_with(&lab, now, Action::Rollback, STABLE).await,
        Err(Issue::Integrity)
    );
    assert_eq!(lab.launches.borrow().len(), 2);
    lab.trusted.set(true);
    assert!(
        current
            .run_with(&lab, now, Action::Check, STABLE)
            .await
            .unwrap()
            .rollback
    );
    current
        .run_with(&lab, now, Action::Rollback, STABLE)
        .await
        .unwrap();
    assert_eq!(
        lab.launches.borrow().last().unwrap(),
        &Product::Native.filename("2.0.0")
    );
    lab.catalog.replace(json!([native("v2.0.1")]));
    let mut fresh = native_updater(dir.path());
    assert!(
        !fresh
            .run_with(&lab, now, Action::Check, STABLE)
            .await
            .unwrap()
            .rollback
    );
}

#[tokio::test]
async fn forged_marker_cannot_skip_the_nearest_published_predecessor() {
    let dir = tempdir().unwrap();
    let lab = Lab::new();
    download(&lab, dir.path(), FIRST).await;
    lab.catalog.replace(json!([
        native("v2.0.0"),
        native("v2.0.1"),
        native("v2.0.2")
    ]));
    let marker = json!({"from":"2.0.0","to":"2.0.2","digest":digest()});
    fs::write(
        cache(dir.path()).join("installed-2.0.2.json"),
        marker.to_string(),
    )
    .unwrap();
    let mut updater = native_updater(dir.path());
    let state = updater
        .run_with(&lab, "2.0.2", Action::Check, STABLE)
        .await
        .unwrap();
    assert!(!state.rollback);
    assert_eq!(
        updater
            .run_with(&lab, "2.0.2", Action::Rollback, STABLE)
            .await,
        Err(Issue::Unavailable)
    );
    assert!(lab.launches.borrow().is_empty());
}

#[tokio::test]
async fn hardlinked_package_or_receipt_cannot_be_trusted() {
    let dir = tempdir().unwrap();
    let lab = Lab::new();
    let mut updater = download(&lab, dir.path(), FIRST).await;
    let package = package(dir.path(), "2.0.0");
    let alias = dir.path().join("untrusted.bin");
    fs::hard_link(&package, &alias).unwrap();
    assert_eq!(
        updater.run_with(&lab, FIRST, Action::Install, STABLE).await,
        Err(Issue::Integrity)
    );
    assert_eq!(fs::read(alias).unwrap(), DATA);
    assert!(lab.launches.borrow().is_empty());
    let transition = Transition {
        from: "2.0.0".into(),
        to: "2.0.1".into(),
        digest: digest(),
    };
    let receipt = cache(dir.path()).join(transition.filename());
    fs::write(&receipt, serde_json::to_vec(&transition).unwrap()).unwrap();
    fs::hard_link(&receipt, dir.path().join("alias.json")).unwrap();
    assert_eq!(
        updater.cache(false).unwrap().confirm(&transition),
        Err(Issue::Integrity)
    );
}

#[cfg(unix)]
#[tokio::test]
async fn symlinked_cache_is_never_followed_on_download() {
    let dir = tempdir().unwrap();
    let external = tempdir().unwrap();
    std::os::unix::fs::symlink(external.path(), cache(dir.path())).unwrap();
    let lab = Lab::new();
    let mut updater = native_updater(dir.path());
    updater
        .run_with(&lab, FIRST, Action::Check, STABLE)
        .await
        .unwrap();
    assert_eq!(
        updater
            .run_with(&lab, FIRST, Action::Download, STABLE)
            .await,
        Err(Issue::Integrity)
    );
    assert_eq!(fs::read_dir(external.path()).unwrap().count(), 0);
    assert_eq!(lab.requests.take(), [RELEASES]);
}

#[cfg(windows)]
#[test]
fn directory_handle_prevents_cache_swaps_on_windows() {
    let dir = tempdir().unwrap();
    let updater = native_updater(dir.path());
    let guard = updater.cache(true).unwrap();
    let moved = dir.path().join("moved");
    assert!(fs::rename(cache(dir.path()), &moved).is_err());
    drop(guard);
    fs::rename(cache(dir.path()), moved).unwrap();
}

#[tokio::test]
async fn cancelled_worker_discards_held_bytes_when_the_system_call_returns() {
    let dir = tempdir().unwrap();
    let cache = native_updater(dir.path()).cache(true).unwrap();
    let mut temp = Staged::new(cache, true).unwrap();
    std::io::Write::write_all(temp.writer().unwrap(), DATA).unwrap();
    temp.seal().unwrap();
    let (started, entered) = tokio::sync::oneshot::channel();
    let (release, blocked) = std::sync::mpsc::channel();
    let (result, observed) = tokio::sync::oneshot::channel();
    let mut work = Box::pin(worker(move |stop| {
        started.send(()).unwrap();
        blocked.recv_timeout(Duration::from_secs(3)).unwrap();
        drop(temp);
        result.send(checkpoint(stop)).unwrap();
        Ok(())
    }));
    tokio::select! {
        status = entered => status.unwrap(),
        _ = &mut work => panic!("worker ended before the simulated system call"),
    };
    assert_eq!(files(dir.path()).len(), 1);
    drop(work);
    release.send(()).unwrap();
    assert_eq!(observed.await.unwrap(), Err(Issue::Cancelled));
    assert!(files(dir.path()).is_empty());
}

#[tokio::test]
async fn a_crash_leftover_never_counts_as_an_installable_release() {
    let dir = tempdir().unwrap();
    let mut updater = native_updater(dir.path());
    let lab = Lab::new();
    let _cache = updater.cache(true).unwrap();
    let orphan = cache(dir.path()).join(".partial-00000000-0000-4000-8000-000000000000.exe");
    fs::write(&orphan, DATA).unwrap();
    let state = updater
        .run_with(&lab, FIRST, Action::Check, STABLE)
        .await
        .unwrap();
    assert_eq!(state.phase, Phase::Available);
    assert_eq!(
        updater.run_with(&lab, FIRST, Action::Install, STABLE).await,
        Err(Issue::Unavailable)
    );
    assert_eq!(fs::read(orphan).unwrap(), DATA);
    assert!(lab.launches.borrow().is_empty());
}
