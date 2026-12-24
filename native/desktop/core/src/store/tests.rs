use super::*;

#[test]
fn store_can_stay_on_one_actor() {
    fn thread_safe<T: Send + Sync>() {}
    thread_safe::<Store>();
}

use super::vault::Vault;
use crate::model::{Channel, MigrationSource, Theme};
use serde_json::json;
use std::{fs, sync::Mutex};
use tempfile::TempDir;

// This stand-in is an index into an ephemeral in-memory list. A fresh
// instance cannot open old indices. No device or user data is read.
#[derive(Default)]
struct Memory(Mutex<Vec<Zeroizing<Vec<u8>>>>);

impl Vault for Memory {
    fn seal(&self, input: &[u8]) -> Result<Zeroizing<Vec<u8>>, Issue> {
        let mut values = self.0.lock().unwrap();
        values.push(Zeroizing::new(input.to_vec()));
        Ok(Zeroizing::new(values.len().to_le_bytes().to_vec()))
    }
    fn open(&self, input: &[u8]) -> Result<Zeroizing<Vec<u8>>, Issue> {
        let slot = usize::from_le_bytes(input.try_into().map_err(|_| Issue::Secret)?);
        self.0
            .lock()
            .unwrap()
            .get(slot.wrapping_sub(1))
            .cloned()
            .ok_or(Issue::Secret)
    }
}

struct Fixture {
    _root: TempDir,
    folder: PathBuf,
    primary: PathBuf,
    backup: PathBuf,
    old: PathBuf,
    store: Store,
}

fn migrate(store: &Store, apply: bool) -> Result<Profile, Issue> {
    let review = store.review_migration(4)?;
    store.migration(apply, &review.review_id, 4, || Ok(()))
}

fn setup() -> Fixture {
    let root = tempfile::tempdir().unwrap();
    let folder = root.path().join("独立目录");
    let old = root.path().join("neko-config.json");
    let primary = folder.join("profile.v1.json");
    let backup = files::backup(&primary);
    let store = Store {
        file: primary.clone(),
        legacy_files: vec![old.clone()],
        lease: None,
        vault: Some(Box::<Memory>::default()),
        incomplete: AtomicBool::new(false),
        observed: Mutex::new(None),
        pending: Mutex::new(None),
    };
    Fixture {
        _root: root,
        folder,
        primary,
        backup,
        old,
        store,
    }
}

#[test]
fn a_foreign_root_is_not_a_truncated_v1_profile() {
    for backup in [false, true] {
        let f = setup();
        f.store.write(&Profile::default()).unwrap();
        let path = if backup { &f.backup } else { &f.primary };
        let data = br#"[{"excluded":["Private.exe"]}]"#;
        fs::write(path, data).unwrap();
        assert!(f.store.read().storage_blocked);
        assert_eq!(f.store.write(&Profile::default()), Err(Issue::Storage));
        assert_eq!(fs::read(path).unwrap(), data);
    }
}

const KEY: &str = "synthetic-device-key";

fn paired() -> Profile {
    Profile {
        prefs: Preferences {
            theme: Theme::Dark,
            ..Default::default()
        },
        endpoint: "https://device.example".to_owned(),
        excluded: vec!["Private.exe".to_owned()],
        key: Some(Zeroizing::new(KEY.to_owned())),
        migration: None,
    }
}

fn json_from(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

#[test]
fn first_read_and_failed_migration_have_no_writes() {
    let f = setup();
    let state = f.store.read();
    assert_eq!(state.profile.endpoint, DEFAULT_ENDPOINT);
    assert_eq!(state.profile.prefs, Preferences::default());
    assert!(state.profile.key.is_none() && state.profile.excluded.is_empty());
    assert!(state.prior_features.is_empty() && !state.warning && !state.locked);
    assert_eq!(state.legacy, Legacy::None);
    assert!(matches!(migrate(&f.store, true), Err(Issue::Legacy)));
    assert!(!f.folder.exists());
}

#[test]
fn all_shared_profiles_migrate_once_and_only_copy_the_allowlist() {
    let cases: Value =
        serde_json::from_str(include_str!("../../../../../tests/next/profiles.json")).unwrap();
    let cases = cases.as_array().unwrap();
    assert!(cases.len() >= 5);
    for case in cases {
        let f = setup();
        let old = serde_json::to_vec(&case["legacy"]).unwrap();
        fs::write(&f.old, &old).unwrap();
        let state = f.store.read();
        assert_eq!(state.legacy, Legacy::Available);
        assert_eq!(
            serde_json::to_value(state.prior_features).unwrap(),
            case["priorFeatures"]
        );
        assert_eq!(state.profile.prefs, Preferences::default());
        assert!(state.profile.key.is_none() && state.profile.excluded.is_empty());
        assert!(!state.warning && !state.locked && !f.folder.exists());

        let p = migrate(&f.store, true).unwrap();
        assert!(p.key.is_none());
        assert_eq!(p.migration, Some(Legacy::Imported));
        assert_eq!(p.endpoint, DEFAULT_ENDPOINT);
        assert_eq!(serde_json::to_value(p.prefs).unwrap(), case["prefs"]);
        assert_eq!(serde_json::to_value(p.excluded).unwrap(), case["excluded"]);
        assert_eq!(
            json_from(&f.primary),
            json!({
                "version":1,"prefs":case["prefs"],"endpoint":DEFAULT_ENDPOINT,
                "excluded":case["excluded"],"migration":"imported","protectedKey":null
            })
        );
        assert_eq!(fs::read(&f.old).unwrap(), old);
        let migrated = f.store.read();
        assert!(migrated.prior_features.is_empty() && !migrated.warning);
        assert_eq!(migrated.legacy, Legacy::Imported);
        let before = fs::read(&f.primary).unwrap();
        fs::write(&f.old, "broken").unwrap();
        assert_eq!(
            migrate(&f.store, false).unwrap().migration,
            Some(Legacy::Imported)
        );
        assert_eq!(
            migrate(&f.store, true).unwrap().migration,
            Some(Legacy::Imported)
        );
        assert_eq!(fs::read(&f.primary).unwrap(), before);
        assert!(!f.backup.exists());
    }
}

#[test]
fn explicit_dismissal_persists_across_restarts() {
    let f = setup();
    let old = br#"{"themeMode":"dark","privacyRules":["Skip.exe"]}"#;
    fs::write(&f.old, old).unwrap();
    migrate(&f.store, false).unwrap();
    let restarted = Store::new(f.folder, vec![f.old.clone()]);
    assert_eq!(restarted.read().legacy, Legacy::Dismissed);
    let review = restarted.review_migration(4).unwrap();
    assert_eq!(review.added, ["Skip.exe"]);
    assert_eq!(restarted.read().legacy, Legacy::Dismissed);
    let p = restarted
        .migration(true, &review.review_id, 4, || Ok(()))
        .unwrap();
    assert_eq!(p.prefs.theme, Theme::Dark);
    assert_eq!(p.excluded, ["Skip.exe"]);
    assert_eq!(fs::read(f.old).unwrap(), old);
}

#[test]
fn migration_review_contains_only_effective_settings_and_new_names() {
    let f = setup();
    f.store.write(&paired()).unwrap();
    let original = fs::read(&f.primary).unwrap();
    fs::write(
        &f.old,
        json!({
            "deviceKey":"synthetic-key","serverUrlProd":"https://synthetic.example",
            "privacyRules":["PRIVATE.EXE","第二.exe","第二.EXE"],"enableScreenshot":true,
            "themeMode":"auto","reportInterval":17,
        })
        .to_string(),
    )
    .unwrap();
    let mut view = f.store.review_migration(12).unwrap();
    assert_eq!(
        uuid::Uuid::parse_str(&view.review_id)
            .unwrap()
            .get_version_num(),
        4
    );
    assert_eq!(
        serde_json::to_value(&view).unwrap(),
        json!({
            "reviewId":view.review_id,"source":"primary","theme":"system",
            "interval":paired().prefs.interval,"added":["第二.exe"],"priorFeatures":["screen"],
        })
    );
    assert_eq!(fs::read(&f.primary).unwrap(), original);
    assert!(!f.backup.exists());
    view.added.clear();
    view.theme = Theme::Light;
    let done = f
        .store
        .migration(true, &view.review_id, 12, || Ok(()))
        .unwrap();
    assert_eq!(done.excluded, ["Private.exe", "第二.exe"]);
    assert_eq!(done.prefs.theme, Theme::System);
    assert!(done.key == paired().key);
    assert_eq!(
        f.store.review_migration(12).unwrap().source,
        MigrationSource::Imported
    );
    assert!(
        !fs::read_to_string(f.primary)
            .unwrap()
            .contains(&view.review_id)
    );
}

#[test]
fn migration_review_requires_the_latest_id_context_and_both_target_copies() {
    let f = setup();
    f.store.write(&Profile::default()).unwrap();
    f.store.write(&Profile::default()).unwrap();
    fs::write(&f.old, r#"{"privacyRules":["Private.exe"]}"#).unwrap();
    let original = fs::read(&f.primary).unwrap();
    let confirm = |id: &str, context| f.store.migration(true, id, context, || Ok(()));
    let prior = f.store.review_migration(7).unwrap();
    let current = f.store.review_migration(7).unwrap();
    assert_ne!(prior.review_id, current.review_id);
    assert!(matches!(confirm(&prior.review_id, 7), Err(Issue::Stale)));
    assert!(matches!(confirm(&current.review_id, 8), Err(Issue::Stale)));
    assert!(matches!(confirm(&current.review_id, 7), Err(Issue::Stale)));
    let edited = f.store.review_migration(7).unwrap();
    f.store
        .write(&Profile {
            excluded: vec!["Recent.exe".into()],
            ..Profile::default()
        })
        .unwrap();
    assert!(matches!(confirm(&edited.review_id, 7), Err(Issue::Stale)));
    assert!(!f.store.storage_blocked());
    f.store.write(&Profile::default()).unwrap();
    for path in [&f.backup, &f.primary] {
        let view = f.store.review_migration(7).unwrap();
        let mut changed = fs::read(path).unwrap();
        changed.push(b' ');
        fs::write(path, &changed).unwrap();
        let expected = if path == &f.backup {
            Issue::Stale
        } else {
            Issue::Storage
        };
        assert_eq!(confirm(&view.review_id, 7).err(), Some(expected));
        assert_eq!(f.store.storage_blocked(), path == &f.primary);
        assert_eq!(fs::read(path).unwrap(), changed);
        if path == &f.backup {
            assert_eq!(fs::read(&f.primary).unwrap(), original);
        }
    }
}

#[test]
fn migration_review_rejects_new_higher_priority_files_or_changed_source_bytes() {
    let mut f = setup();
    let other = f.old.with_extension("other");
    f.store.legacy_files.push(other.clone());
    let old = r#"{"privacyRules":["Private.exe"]}"#;
    let confirm = |id: &str, apply| f.store.migration(apply, id, 8, || Ok(()));
    assert_eq!(
        f.store.review_migration(8).unwrap().source,
        MigrationSource::Missing
    );
    for (path, source) in [
        (files::backup(&other), MigrationSource::OtherBackup),
        (other, MigrationSource::Other),
        (files::backup(&f.old), MigrationSource::Backup),
        (f.old.clone(), MigrationSource::Primary),
    ] {
        let prior = f.store.review_migration(8).unwrap();
        fs::write(&path, old).unwrap();
        assert!(matches!(
            confirm(&prior.review_id, false),
            Err(Issue::Stale)
        ));
        let view = f.store.review_migration(8).unwrap();
        assert_eq!(view.source, source);
        fs::write(&path, old.replace("Private", "Revised")).unwrap();
        assert!(matches!(confirm(&view.review_id, true), Err(Issue::Stale)));
        fs::write(path, old).unwrap();
    }
    let view = f.store.review_migration(8).unwrap();
    fs::write(&f.old, "{").unwrap();
    assert!(matches!(confirm(&view.review_id, true), Err(Issue::Stale)));
    assert!(!f.folder.exists());
}

#[test]
fn migration_rechecks_source_and_authorization_before_each_rename() {
    for change_source in [true, false] {
        let f = setup();
        f.store.write(&paired()).unwrap();
        f.store.write(&paired()).unwrap();
        fs::write(&f.old, r#"{"privacyRules":["Other.exe"]}"#).unwrap();
        let before = fs::read(&f.primary).unwrap();
        let review = f.store.review_migration(3).unwrap();
        let calls = std::cell::Cell::new(0);
        let commit = || {
            f.store.migration(true, &review.review_id, 3, || {
                calls.set(calls.get() + 1);
                if change_source {
                    fs::write(&f.old, r#"{"privacyRules":[]}"#).unwrap();
                } else if calls.get() == 2 {
                    return Err(Issue::Cancelled);
                }
                Ok(())
            })
        };
        let issue = if change_source {
            Issue::Stale
        } else {
            Issue::Cancelled
        };
        assert_eq!(commit().err(), Some(issue));
        assert_eq!(calls.get(), if change_source { 1 } else { 2 });
        assert!(matches!(commit(), Err(Issue::Stale)));
        assert_eq!(fs::read(&f.primary).unwrap(), before);
        assert_eq!(json_from(&f.backup)["excluded"], json!(paired().excluded));
    }
}

#[test]
fn legacy_backup_not_another_account_and_no_repair_on_read() {
    let mut f = setup();
    let broken = b"{\"themeMode\":";
    fs::write(&f.old, broken).unwrap();
    let backup = files::backup(&f.old);
    let good =
        "\u{feff}{\"themeMode\":\"light\",\"privacyRules\":[\"第一.exe\"],\"deviceKey\":\"old\"}";
    fs::write(&backup, good).unwrap();
    let second = f.old.with_extension("other");
    fs::write(
        &second,
        r#"{"themeMode":"dark","privacyRules":["Other.exe"]}"#,
    )
    .unwrap();
    f.store.legacy_files.push(second);
    let found = f.store.read();
    assert_eq!(found.legacy, Legacy::Available);
    assert!(!found.warning);
    assert_eq!(
        f.store.review_migration(4).unwrap().source,
        MigrationSource::Backup
    );
    let p = migrate(&f.store, true).unwrap();
    assert_eq!(p.prefs.theme, Theme::Light);
    assert_eq!(p.excluded, ["第一.exe"]);
    assert!(p.key.is_none());
    assert_eq!(fs::read(f.old).unwrap(), broken);
    assert_eq!(fs::read_to_string(backup).unwrap(), good);
}

fn reject_unreadable_legacy(data: Option<&[u8]>) {
    for fallback in [false, true] {
        let mut f = setup();
        let second = f.old.with_extension("other");
        let backup = files::backup(&f.old);
        let weak = r#"{"privacyRules":[],"enableScreenshot":true}"#;
        let strict = r#"{"privacyRules":["Private.exe"]}"#;
        fs::write(&second, weak).unwrap();
        f.store.legacy_files.push(second.clone());
        fs::write(&f.old, if fallback { "{" } else { strict }).unwrap();
        fs::write(&backup, if fallback { strict } else { weak }).unwrap();
        assert_eq!(f.store.read().legacy, Legacy::Available);
        let target = if fallback { &backup } else { &f.old };
        if let Some(bytes) = data {
            fs::write(target, bytes).unwrap();
        } else {
            // A portable read error, including when tests run as root.
            fs::remove_file(target).unwrap();
            fs::create_dir(target).unwrap();
        }
        let state = f.store.read();
        assert_eq!(state.legacy, Legacy::Damaged);
        assert!(!state.warning && !state.storage_blocked && state.prior_features.is_empty());
        assert_eq!(
            f.store.review_migration(4).unwrap().source,
            MigrationSource::Damaged
        );
        assert!(matches!(migrate(&f.store, true), Err(Issue::Legacy)));
        assert!(!f.folder.exists());
        if let Some(bytes) = data {
            assert!(fs::read(target).unwrap() == bytes);
        } else {
            fs::remove_dir(target).unwrap();
        }
        assert_eq!(fs::read_to_string(second).unwrap(), weak);
        fs::write(target, strict).unwrap();
        assert_eq!(migrate(&f.store, true).unwrap().excluded, ["Private.exe"]);
    }
}

#[test]
fn legacy_read_error_blocks_weaker_backup_or_another_account() {
    reject_unreadable_legacy(None);
}

#[test]
fn oversized_legacy_blocks_weaker_backup_or_another_account() {
    let mut bytes = br#"{"privacyRules":["Private.exe"]}"#.to_vec();
    bytes.resize(files::MAX_LEGACY + 1, b' ');
    reject_unreadable_legacy(Some(&bytes));
}

#[test]
fn invalid_utf8_legacy_blocks_weaker_backup_or_another_account() {
    reject_unreadable_legacy(Some(b"{\"privacyRules\":[\"Private.exe\"]}\xff"));
}

fn names() -> Vec<String> {
    (0..64).map(|i| format!("program{i}.exe")).collect()
}

#[test]
fn malformed_unknown_oversized_or_non_utf8_legacy_is_never_imported() {
    for data in [
        b"{".to_vec(),b"[]".to_vec(),br#"{"orphan":true}"#.to_vec(),
        b"{\"themeMode\":\"dark\",\"other\":\"\xff\"}".to_vec(),
        br#"{"themeMode":"dark","other":""#.iter().chain(vec![b'a';files::MAX_LEGACY].iter()).chain(b"\"}").copied().collect()
    ] {
        let f=setup();
        fs::write(&f.old,&data).unwrap();
        let state=f.store.read();
        assert_eq!(state.legacy,Legacy::Damaged);
        assert!(!state.warning);
        assert_eq!(f.store.review_migration(4).unwrap().source, MigrationSource::Damaged);
        assert!(matches!(migrate(&f.store, true),Err(Issue::Legacy)));
        assert!(!f.primary.exists());
        assert_eq!(migrate(&f.store, false).unwrap().migration,Some(Legacy::Dismissed));
        assert_eq!(fs::read(f.old).unwrap(),data);
    }
}

#[test]
fn invalid_or_ambiguous_rules_block_fallback_to_weaker_backup() {
    let mut overflow = names();
    overflow.push("Extra.exe".to_owned());
    for doc in [
        r#"{"privacyRules":["One.exe","bad/path.exe"]}"#.to_owned(),
        r#"{"privacyRules":null}"#.to_owned(),
        r#"{"privacyRules":[5]}"#.to_owned(),
        r#"{"privacyRules":"Error.exe"}"#.to_owned(),
        r#"{"privacyRules":["One.exe"],"privacyRules":[]}"#.to_owned(),
        json!({"privacyRules":overflow}).to_string(),
    ] {
        let f = setup();
        fs::write(&f.old, &doc).unwrap();
        fs::write(files::backup(&f.old), r#"{"privacyRules":[]}"#).unwrap();
        assert_eq!(f.store.read().legacy, Legacy::Damaged);
        assert!(matches!(migrate(&f.store, true), Err(Issue::Legacy)));
        assert!(!f.folder.exists());
    }
}

#[test]
fn duplicate_legacy_members_or_excessive_structure_stop_the_entire_search() {
    for doc in [
        r#"{"privacyRules":["Private.exe"],"\u0070rivacyRules":[]}"#.to_owned(),
        r#"{"privacyRules":["Private.exe"],"privacyRules":[],"themeMode":"dark""#.to_owned(),
        r#"{"themeMode":"dark","th\u0065meMode":"light"}"#.to_owned(),
        r#"{"_secure":{"values":{"streamKey":"synthetic","stream\u004bey":null}}}"#.to_owned(),
        r#"{"themeMode":"dark","other":[{"🚀":1,"\ud83d\ude80":2}]}"#.to_owned(),
        format!(
            r#"{{"themeMode":"dark","deep":{}0{}}}"#,
            "[".repeat(512),
            "]".repeat(512)
        ),
        format!(
            r#"{{"themeMode":"dark","wide":[{}0]}}"#,
            "0,".repeat(65_536)
        ),
    ] {
        let weak = r#"{"privacyRules":[]}"#;
        for (main, backup) in [(doc.as_str(), weak), ("{", doc.as_str())] {
            let mut f = setup();
            let other = f.old.with_extension("second");
            fs::write(&other, weak).unwrap();
            f.store.legacy_files.push(other);
            fs::write(&f.old, main).unwrap();
            fs::write(files::backup(&f.old), backup).unwrap();
            let state = f.store.read();
            assert_eq!(state.legacy, Legacy::Damaged);
            assert!(!state.warning && state.prior_features.is_empty());
            assert_eq!(
                f.store.review_migration(4).unwrap().source,
                MigrationSource::Damaged
            );
            assert!(matches!(migrate(&f.store, true), Err(Issue::Legacy)));
            assert!(!f.folder.exists());
            assert_eq!(fs::read_to_string(&f.old).unwrap(), main);
            assert_eq!(fs::read_to_string(files::backup(&f.old)).unwrap(), backup);
        }
    }
}

#[test]
fn legacy_names_are_local_to_each_object_and_string_contents_are_not_keys() {
    let f = setup();
    let doc = r#"{
        "\u0070rivacyRules":["Private.exe"],
        "nested":[{"privacyRules":[]},{"privacyRules":"},\"privacyRules\":[\\]"}],
        "streamConfig":{"streamKey":null},
        "_secure":{"values":{"streamKey":"synthetic"}},
        "other":[true,false,null,-2,3,0.25,"international"]
    }"#;
    fs::write(&f.old, format!("\u{feff}{doc}")).unwrap();
    let state = f.store.read();
    assert!(!state.warning);
    assert_eq!(state.legacy, Legacy::Available);
    assert_eq!(state.prior_features, [PriorFeature::Stream]);
    assert_eq!(migrate(&f.store, true).unwrap().excluded, ["Private.exe"]);
}

#[test]
fn import_combines_restrictions_and_preserves_destination_key_channel_and_motion() {
    let f = setup();
    let mut p = paired();
    p.prefs.channel = Channel::Beta;
    p.prefs.reduced = true;
    f.store.write(&p).unwrap();
    fs::write(
        &f.old,
        json!({
            "themeMode":"light","reportInterval":60,
            "serverUrlProd":"https://legacy.example","deviceKey":"stale",
            "updateChannel":"nightly","privacyRules":["private.EXE","Second.exe"],
        })
        .to_string(),
    )
    .unwrap();
    migrate(&f.store, true).unwrap();
    let after = f.store.read().profile;
    assert_eq!(
        after.prefs,
        Preferences {
            theme: Theme::Light,
            interval: 60,
            ..p.prefs
        }
    );
    assert_eq!(after.excluded, ["Private.exe", "Second.exe"]);
    assert_eq!(after.endpoint, p.endpoint);
    assert!(after.key == p.key);
}

#[test]
fn union_overflow_fails_without_discarding_a_rule_or_overwriting_the_profile() {
    let f = setup();
    f.store.write(&paired()).unwrap();
    let before = fs::read(&f.primary).unwrap();
    fs::write(&f.old, json!({"privacyRules":names()}).to_string()).unwrap();
    assert_eq!(f.store.review_migration(4).unwrap().added.len(), 64);
    assert!(matches!(migrate(&f.store, true), Err(Issue::Legacy)));
    assert_eq!(fs::read(&f.primary).unwrap(), before);
    assert!(!f.backup.exists());
}

#[test]
fn key_is_bound_to_the_normalized_destination_including_port_and_origin_boundary() {
    let f = setup();
    let mut p = paired();
    p.endpoint = "https://DEVICE.example:443/".to_owned();
    f.store.write(&p).unwrap();
    let state = f.store.read();
    assert!(state.profile.key == p.key && !state.locked && !state.warning);
    assert_eq!(state.profile.endpoint, "https://device.example");
    let mut stored = json_from(&f.primary);
    assert!(!stored.to_string().contains(KEY));
    for origin in [
        "https://changed.example",
        "https://device.example:9443",
        "https://device.exam",
    ] {
        stored["endpoint"] = json!(origin);
        fs::write(&f.primary, stored.to_string()).unwrap();
        let changed = f.store.read();
        assert!(changed.profile.key.is_none() && changed.warning && changed.locked);
    }
}

#[test]
fn missing_vault_is_not_an_instruction_to_forget() {
    let mut f = setup();
    f.store.write(&paired()).unwrap();
    let before = fs::read(&f.primary).unwrap();
    fs::write(&f.old, r#"{"themeMode":"system"}"#).unwrap();
    f.store.vault = None;
    assert!(!f.store.can_save());
    let state = f.store.read();
    assert!(state.profile.key.is_none() && state.locked && state.warning);
    for apply in [true, false] {
        assert!(matches!(migrate(&f.store, apply), Err(Issue::Secret)));
    }
    assert_eq!(f.store.write(&paired()), Err(Issue::Secret));
    assert_eq!(fs::read(f.primary).unwrap(), before);
    assert!(!f.backup.exists());
}

#[test]
fn explicit_forget_works_without_the_vault_and_has_no_recovery_credential() {
    let mut f = setup();
    f.store.write(&paired()).unwrap();
    f.store.vault = None;
    f.store
        .write(&Profile {
            key: None,
            ..paired()
        })
        .unwrap();
    for path in [&f.primary, &f.backup] {
        assert_eq!(json_from(path).get("protectedKey"), Some(&Value::Null));
    }
    assert_eq!(fs::read_dir(&f.folder).unwrap().count(), 2);
    assert!(!f.store.read().locked);
    fs::write(&f.primary, "truncated").unwrap();
    let state = f.store.read();
    assert!(state.profile.key.is_none() && !state.locked && state.warning);
    assert_eq!(state.profile.excluded, ["Private.exe"]);
    assert_eq!(fs::read_to_string(f.primary).unwrap(), "truncated");
}

struct NoCalls;
impl Vault for NoCalls {
    fn seal(&self, _: &[u8]) -> Result<Zeroizing<Vec<u8>>, Issue> {
        panic!("unexpected seal")
    }
    fn open(&self, _: &[u8]) -> Result<Zeroizing<Vec<u8>>, Issue> {
        panic!("unexpected open")
    }
}

#[test]
fn stale_backup_with_a_key_is_never_decrypted_even_when_primary_is_missing() {
    let mut f = setup();
    f.store.write(&paired()).unwrap();
    fs::rename(&f.primary, &f.backup).unwrap();
    f.store.vault = Some(Box::new(NoCalls));
    let state = f.store.read();
    assert!(state.profile.key.is_none() && state.warning);
    assert_eq!(state.profile.prefs.theme, Theme::Dark);
}

#[test]
fn non_utf8_profiles_block_replacement_but_truncated_utf8_allows_explicit_recovery() {
    for fallback in [false, true] {
        let f = setup();
        f.store.write(&paired()).unwrap();
        let good = fs::read(&f.primary).unwrap();
        let bad = b"{\xff";
        let primary = if fallback { b"{".as_slice() } else { bad };
        let backup = if fallback { bad.as_slice() } else { &good };
        fs::write(&f.primary, primary).unwrap();
        fs::write(&f.backup, backup).unwrap();
        let expected = if fallback {
            Profile::default()
        } else {
            Profile {
                key: None,
                ..paired()
            }
        };
        assert_eq!(f.store.check_pairing(&expected), Err(Issue::Storage));
        assert_eq!(f.store.write(&expected), Err(Issue::Storage));
        let state = f.store.read();
        assert!(state.warning && state.storage_blocked && state.profile.key.is_none());
        assert_eq!(state.profile.excluded, expected.excluded);
        assert!(matches!(migrate(&f.store, false), Err(Issue::Storage)));
        assert_eq!(fs::read(&f.primary).unwrap(), primary);
        assert_eq!(fs::read(&f.backup).unwrap(), backup);

        fs::write(&f.primary, b"{").unwrap();
        fs::write(&f.backup, good).unwrap();
        assert_eq!(f.store.write(&Profile::default()), Err(Issue::Storage));
        let reopened = Store::new(f.folder, vec![]);
        assert!(!reopened.read().storage_blocked);
        let recovered = migrate(&reopened, false).unwrap();
        assert!(recovered.key.is_none());
        assert_eq!(recovered.excluded, ["Private.exe"]);
        assert_eq!(recovered.migration, Some(Legacy::Dismissed));
        assert_eq!(json_from(&f.backup)["protectedKey"], Value::Null);
    }
}

#[test]
fn ambiguous_primaries_cannot_authorize_a_key_or_replace_either_copy() {
    for prefix in [
        r#"{"version":2,"#,
        r#"{"\u0065xcluded":["Extra.exe"],"#,
        r#"{"protected\u004bey":null,"#,
        r#"{"endpoint":"https://other.example","#,
        r#"{"prefs":{"theme":"light","th\u0065me":"dark"},"#,
    ] {
        let mut f = setup();
        f.store.write(&paired()).unwrap();
        let backup = fs::read_to_string(&f.primary).unwrap();
        fs::write(&f.backup, &backup).unwrap();
        let ambiguous = backup.replacen('{', prefix, 1);
        fs::write(&f.primary, &ambiguous).unwrap();
        f.store.vault = Some(Box::new(NoCalls));
        let state = f.store.read();
        assert!(state.warning && state.storage_blocked && state.locked);
        assert!(state.profile.key.is_none());
        assert_eq!(state.profile.excluded, ["Private.exe"]);
        assert_eq!(f.store.check_pairing(&state.profile), Err(Issue::Storage));
        assert_eq!(f.store.write(&Profile::default()), Err(Issue::Storage));
        assert!(matches!(migrate(&f.store, false), Err(Issue::Storage)));
        assert_eq!(fs::read_to_string(&f.primary).unwrap(), ambiguous);
        assert_eq!(fs::read_to_string(&f.backup).unwrap(), backup);
    }
}

#[test]
fn duplicate_fields_discovered_after_a_clean_read_block_preflight_and_writes() {
    for backup in [false, true] {
        for field in [
            r#"{"version":2,"#,
            r#"{"protectedKey":"synthetic","#,
            r#"{"excluded":["Private.exe"],"#,
            r#""prefs":{"th\u0065me":"dark","#,
        ] {
            let f = setup();
            f.store.write(&Profile::default()).unwrap();
            let expected = f.store.read().profile;
            f.store.check_pairing(&expected).unwrap();
            let original = fs::read_to_string(&f.primary).unwrap();
            let from = if field.starts_with('{') {
                "{"
            } else {
                r#""prefs":{"#
            };
            let ambiguous = original.replacen(from, field, 1);
            assert_ne!(ambiguous, original);
            let path = if backup { &f.backup } else { &f.primary };
            fs::write(path, &ambiguous).unwrap();
            assert_eq!(f.store.check_pairing(&expected), Err(Issue::Storage));
            assert_eq!(f.store.write(&expected), Err(Issue::Storage));
            assert_eq!(fs::read_to_string(path).unwrap(), ambiguous);
            if backup {
                assert_eq!(fs::read_to_string(&f.primary).unwrap(), original);
                fs::write(&f.primary, r#"{"version":"#).unwrap();
            }
            let state = f.store.read();
            assert!(state.warning && state.storage_blocked && state.profile.key.is_none());
            assert!(matches!(migrate(&f.store, false), Err(Issue::Storage)));
            assert_eq!(fs::read_to_string(path).unwrap(), ambiguous);
        }
    }
}

#[test]
fn malformed_primary_with_protected_field_stays_locked_after_recovery() {
    let f = setup();
    f.store.write(&Profile::default()).unwrap();
    f.store.write(&paired()).unwrap();
    let mut damaged = json_from(&f.primary);
    damaged["excluded"] = json!("invalid");
    fs::write(&f.primary, damaged.to_string()).unwrap();
    let state = f.store.read();
    assert!(state.profile.key.is_none() && state.warning && state.locked);
    assert!(matches!(migrate(&f.store, false), Err(Issue::Secret)));
    f.store.write(&Profile::default()).unwrap();
    assert!(!f.store.read().locked);
}

#[test]
fn forgetting_a_key_recovers_v1_rules_without_using_damaged_settings() {
    for origin in [false, true] {
        let mut f = setup();
        f.store.write(&paired()).unwrap();
        let mut data = json_from(&f.primary);
        if origin {
            data["endpoint"] = json!("http://invalid.example");
        } else {
            data["prefs"]["theme"] = json!("future");
        }
        fs::write(&f.primary, data.to_string()).unwrap();
        f.store.vault = Some(Box::new(NoCalls));
        let state = f.store.read();
        assert!(state.warning && state.locked && !state.storage_blocked);
        assert!(state.profile.key.is_none());
        assert_eq!(state.profile.excluded, ["Private.exe"]);
        assert_eq!(state.profile.prefs, Preferences::default());
        assert_eq!(state.profile.endpoint, DEFAULT_ENDPOINT);
        assert!(matches!(migrate(&f.store, false), Err(Issue::Secret)));
        assert_eq!(f.store.check_pairing(&state.profile), Err(Issue::Storage));
        assert_eq!(f.store.write(&Profile::default()), Err(Issue::Storage));
        assert_eq!(fs::read_to_string(&f.primary).unwrap(), data.to_string());
        f.store.write(&state.profile).unwrap();
        for file in [&f.primary, &f.backup] {
            let clean = json_from(file);
            assert_eq!(clean["excluded"], json!(["Private.exe"]));
            assert_eq!(clean["protectedKey"], Value::Null);
        }
        assert!(!f.store.read().locked);
    }
}

#[test]
fn recovery_only_merges_fallback_rules_and_never_revives_intentional_deletions() {
    let f = setup();
    f.store
        .write(&Profile {
            key: None,
            ..paired()
        })
        .unwrap();
    let mut main = json_from(&f.primary);
    main["excluded"] = json!(["Private.exe", "É.exe"]);
    let longest = "😀".repeat(62) + ".exe";
    let mut backup = main.clone();
    backup["excluded"] = json!(["private.EXE", "é.EXE", "第二.exe", longest]);
    fs::write(&f.backup, backup.to_string()).unwrap();
    main["prefs"]["theme"] = json!("future");
    fs::write(&f.primary, main.to_string()).unwrap();
    let state = f.store.read();
    assert!(state.warning && !state.locked && !state.storage_blocked);
    let mut profile = state.profile;
    assert_eq!(
        profile.excluded,
        ["Private.exe", "É.exe", "第二.exe", &longest]
    );
    f.store.check_pairing(&profile).unwrap();
    f.store.write(&profile).unwrap();
    profile.excluded.clear();
    f.store.write(&profile).unwrap();
    assert_eq!(json_from(&f.backup)["excluded"], json!([]));
    fs::write(&f.backup, backup.to_string()).unwrap();
    assert!(f.store.read().profile.excluded.is_empty());
    f.store.write(&Profile::default()).unwrap();
    assert_eq!(json_from(&f.backup)["excluded"], json!([]));
}

#[test]
fn unknown_settings_or_unrecoverable_rules_preserve_both_files() {
    for damage in [
        "root",
        "preference",
        "invalid rule",
        "invisible rule",
        "long rule",
        "overflow",
    ] {
        let f = setup();
        f.store.write(&paired()).unwrap();
        let mut main = json_from(&f.primary);
        let mut backup = main.clone();
        backup["excluded"] = json!(names());
        match damage {
            "root" => main["extra"] = json!(true),
            "preference" => main["prefs"]["extra"] = json!(true),
            "invalid rule" => main["excluded"] = json!(["Private.exe", "bad/path.exe"]),
            "invisible rule" => main["excluded"] = json!(["Private.exe", "Notes\u{200b}.exe"]),
            "long rule" => main["excluded"] = json!(["Private.exe", "😀".repeat(62) + "a.exe"]),
            _ => main["prefs"]["theme"] = json!("future"),
        }
        fs::write(&f.primary, main.to_string()).unwrap();
        fs::write(&f.backup, backup.to_string()).unwrap();
        let state = f.store.read();
        assert!(state.warning && state.storage_blocked && state.locked);
        assert!(state.profile.key.is_none());
        assert_eq!(f.store.write(&state.profile), Err(Issue::Storage));
        assert!(matches!(migrate(&f.store, false), Err(Issue::Storage)));
        assert_eq!(fs::read_to_string(&f.primary).unwrap(), main.to_string());
        assert_eq!(fs::read_to_string(&f.backup).unwrap(), backup.to_string());
    }
}

#[test]
fn future_backup_settings_block_replacement_without_overriding_the_healthy_primary() {
    let f = setup();
    f.store.write(&Profile::default()).unwrap();
    let good = fs::read(&f.primary).unwrap();
    let mut newer = json_from(&f.primary);
    newer["prefs"]["future"] = json!(true);
    newer["excluded"] = json!(["Old.exe"]);
    fs::write(&f.backup, newer.to_string()).unwrap();
    let state = f.store.read();
    assert!(state.storage_blocked && state.warning && state.profile.excluded.is_empty());
    assert_eq!(f.store.write(&state.profile), Err(Issue::Storage));
    assert_eq!(fs::read(&f.primary).unwrap(), good);
    assert_eq!(fs::read_to_string(&f.backup).unwrap(), newer.to_string());
}

#[test]
fn stale_recovery_cannot_replace_a_new_primary_or_changed_backup() {
    for fallback in [false, true] {
        let f = setup();
        f.store.write(&paired()).unwrap();
        let mut main = json_from(&f.primary);
        let mut backup = main.clone();
        backup["protectedKey"] = Value::Null;
        main["prefs"]["theme"] = json!("future");
        fs::write(&f.primary, main.to_string()).unwrap();
        fs::write(&f.backup, backup.to_string()).unwrap();
        let state = f.store.read();
        let changed = if fallback { &mut backup } else { &mut main };
        changed["excluded"] = json!(["Private.exe", "Recent.exe"]);
        let file = if fallback { &f.backup } else { &f.primary };
        fs::write(file, changed.to_string()).unwrap();
        assert_eq!(f.store.write(&state.profile), Err(Issue::Storage));
        assert!(matches!(migrate(&f.store, false), Err(Issue::Storage)));
        assert_eq!(f.store.write(&state.profile), Err(Issue::Storage));
        assert_eq!(fs::read_to_string(&f.primary).unwrap(), main.to_string());
        assert_eq!(fs::read_to_string(&f.backup).unwrap(), backup.to_string());
    }
}

#[test]
fn a_primary_changed_during_staging_is_not_overwritten_by_the_pending_edit() {
    let f = setup();
    f.store.write(&paired()).unwrap();
    f.store.write(&paired()).unwrap();
    let mut profile = f.store.read().profile;
    profile.excluded.clear();
    let mut next = json_from(&f.primary);
    next["excluded"] = json!(["Private.exe", "Recent.exe"]);
    let checks = std::cell::Cell::new(0);
    let result = f.store.write_if(&profile, || {
        checks.set(checks.get() + 1);
        if checks.get() == 1 {
            fs::write(&f.primary, next.to_string()).unwrap();
        }
        Ok(())
    });
    assert_eq!(result, Err(Issue::Storage));
    assert_eq!(fs::read_to_string(&f.primary).unwrap(), next.to_string());
    assert_eq!(json_from(&f.backup)["excluded"], json!(["Private.exe"]));
}

#[test]
fn old_public_preferences_backup_has_current_exclusions_and_no_key() {
    let f = setup();
    f.store.write(&paired()).unwrap();
    let mut latest = paired();
    latest.prefs.theme = Theme::Light;
    latest.excluded.push("Mail.exe".to_owned());
    f.store.write(&latest).unwrap();
    fs::write(&f.primary, "{").unwrap();
    let state = f.store.read();
    assert_eq!(state.profile.prefs.theme, Theme::Dark);
    assert_eq!(state.profile.excluded, latest.excluded);
    assert!(state.profile.key.is_none() && state.warning);
    assert_eq!(json_from(&f.backup)["protectedKey"], Value::Null);
}

#[test]
fn forgetting_also_replaces_a_malformed_backup_with_an_old_credential() {
    let f = setup();
    f.store.write(&paired()).unwrap();
    let mut stale = json_from(&f.primary);
    stale["prefs"] = Value::Null;
    fs::write(&f.primary, "invalid").unwrap();
    fs::write(&f.backup, stale.to_string()).unwrap();
    f.store.write(&Profile::default()).unwrap();
    assert_eq!(json_from(&f.backup).get("protectedKey"), Some(&Value::Null));
    assert!(f.store.read().profile.key.is_none());
}

#[test]
fn incompatible_schema_or_unknown_authority_is_never_used() {
    let f = setup();
    f.store.write(&paired()).unwrap();
    let original = json_from(&f.primary);
    for (field, bad) in [
        ("enableScreenshot", json!(true)),
        ("prefs", json!(["dark", false, 10, "stable"])),
        ("migration", json!("available")),
        ("protectedKey", json!("not a valid handle")),
        ("excluded", json!(["App.exe", "app.exe"])),
        ("endpoint", json!("http://external.example")),
    ] {
        let mut altered = original.clone();
        altered[field] = bad;
        fs::write(&f.primary, altered.to_string()).unwrap();
        let state = f.store.read();
        assert!(state.warning && state.profile.key.is_none() && state.locked);
    }
    for field in ["migration", "protectedKey"] {
        let mut altered = original.clone();
        altered.as_object_mut().unwrap().remove(field);
        fs::write(&f.primary, altered.to_string()).unwrap();
        assert!(f.store.read().warning);
    }
    let duplicate = original.to_string().replacen('{', r#"{"excluded":[],"#, 1);
    fs::write(&f.primary, duplicate).unwrap();
    assert!(f.store.read().locked);
}

#[test]
fn settings_and_key_validation_precede_directory_creation() {
    let f = setup();
    for invalid in [
        Profile {
            endpoint: "http://external.example".to_owned(),
            ..paired()
        },
        Profile {
            prefs: Preferences {
                interval: 0,
                ..Preferences::default()
            },
            ..paired()
        },
        Profile {
            excluded: vec!["bad/file.exe".into()],
            ..paired()
        },
        Profile {
            excluded: vec!["Foo.exe".into(), "foo.EXE".into()],
            ..paired()
        },
        Profile {
            migration: Some(Legacy::Available),
            ..paired()
        },
    ] {
        assert_eq!(f.store.write(&invalid), Err(Issue::Storage));
    }
    for key in ["".to_owned(), "bad\nkey".to_owned(), "x".repeat(2049)] {
        assert_eq!(
            f.store.write(&Profile {
                key: Some(Zeroizing::new(key)),
                ..paired()
            }),
            Err(Issue::Secret)
        );
    }
    assert!(!f.folder.exists());
}

#[derive(Clone, Copy)]
enum BadVault {
    Plaintext,
    Empty,
    Mismatch,
    Failure,
}
impl Vault for BadVault {
    fn seal(&self, input: &[u8]) -> Result<Zeroizing<Vec<u8>>, Issue> {
        Ok(Zeroizing::new(match self {
            Self::Plaintext => input.to_owned(),
            Self::Empty => vec![],
            Self::Mismatch => vec![1],
            Self::Failure => return Err(Issue::Secret),
        }))
    }
    fn open(&self, input: &[u8]) -> Result<Zeroizing<Vec<u8>>, Issue> {
        Ok(Zeroizing::new(input.to_vec()))
    }
}

#[test]
fn provider_failures_never_write_plaintext_or_mutate_a_valid_record() {
    let mut f = setup();
    f.store.write(&paired()).unwrap();
    let before = fs::read(&f.primary).unwrap();
    for vault in [
        BadVault::Plaintext,
        BadVault::Empty,
        BadVault::Mismatch,
        BadVault::Failure,
    ] {
        f.store.vault = Some(Box::new(vault));
        assert_eq!(f.store.write(&paired()), Err(Issue::Secret));
        assert_eq!(fs::read(&f.primary).unwrap(), before);
        assert!(f.store.read().locked);
        assert!(!f.backup.exists());
    }
}

#[test]
fn pairing_preflight_does_not_touch_a_new_profile_or_open_a_replacement_key() {
    let mut f = setup();
    let initial = f.store.read();
    assert!(!initial.storage_blocked);
    f.store.check_pairing(&initial.profile).unwrap();
    assert!(!f.folder.exists());

    let profile = Profile {
        key: None,
        ..paired()
    };
    f.store.write(&profile).unwrap();
    assert_eq!(f.store.check_pairing(&initial.profile), Err(Issue::Storage));
    f.store.check_pairing(&profile).unwrap();
    f.store.write(&paired()).unwrap();
    f.store.vault = Some(Box::new(NoCalls));
    let original = fs::read(&f.primary).unwrap();
    assert_eq!(f.store.check_pairing(&profile), Err(Issue::Storage));
    assert_eq!(fs::read(&f.primary).unwrap(), original);
    assert!(!f.store.storage_blocked());
}

#[cfg(windows)]
#[test]
fn pairing_preflight_refuses_readonly_targets_until_they_are_repaired() {
    let f = setup();
    let profile = Profile::default();
    f.store.write(&profile).unwrap();
    f.store.write(&profile).unwrap();
    for target in [&f.primary, &f.backup] {
        let original = fs::metadata(target).unwrap().permissions();
        let mut readonly = original.clone();
        readonly.set_readonly(true);
        fs::set_permissions(target, readonly).unwrap();
        let result = f.store.check_pairing(&profile);
        fs::set_permissions(target, original).unwrap();
        assert_eq!(result, Err(Issue::Storage));
        f.store.check_pairing(&profile).unwrap();
    }
}

#[test]
fn future_schema_in_either_file_and_oversized_documents_block_downgrade() {
    for future in [
        r#"{"version":2,"options":{"new":true}}"#.to_owned(),
        json!({"version":3,"tail":"x".repeat(files::MAX_PROFILE)}).to_string(),
    ] {
        for backup in [true, false] {
            let f = setup();
            f.store.write(&paired()).unwrap();
            let target = if backup { &f.backup } else { &f.primary };
            fs::write(target, &future).unwrap();
            let before = fs::read(&f.primary).unwrap();
            if !backup {
                let state = f.store.read();
                assert!(state.warning && state.storage_blocked);
            }
            assert_eq!(f.store.write(&Profile::default()), Err(Issue::Storage));
            assert_eq!(fs::read_to_string(target).unwrap(), future);
            assert_eq!(fs::read(&f.primary).unwrap(), before);
        }
    }
}

#[test]
fn temporarily_unreadable_source_never_turns_defaults_into_a_replacement() {
    for fallback in [false, true] {
        let f = setup();
        f.store.write(&paired()).unwrap();
        f.store.write(&paired()).unwrap();
        if fallback {
            fs::write(&f.primary, "{").unwrap();
        }
        let before = fs::read(&f.primary).unwrap();
        let backup = fs::read(&f.backup).unwrap();
        // Portable I/O failure even on an elevated CI user that ignores chmod.
        let path = if fallback { &f.backup } else { &f.primary };
        let saved = f.folder.join("preserved");
        fs::rename(path, &saved).unwrap();
        fs::create_dir(path).unwrap();
        let mut view = f.store.read();
        let live = Store::open(f.folder.clone(), vec![]).unwrap();
        assert!(live.read().warning);
        assert!(view.warning && view.storage_blocked && view.profile.key.is_none());
        fs::remove_dir(path).unwrap();
        fs::rename(&saved, path).unwrap();
        view.profile.prefs.theme = Theme::Light;
        assert_eq!(f.store.check_pairing(&view.profile), Err(Issue::Storage));
        assert_eq!(f.store.write(&view.profile), Err(Issue::Storage));
        assert!(matches!(migrate(&f.store, false), Err(Issue::Storage)));
        assert_eq!(live.write(&view.profile), Err(Issue::Storage));
        assert!(matches!(migrate(&live, false), Err(Issue::Storage)));
        drop(live);
        assert!(f.store.read().warning);
        assert_eq!(fs::read(&f.primary).unwrap(), before);
        assert_eq!(fs::read(&f.backup).unwrap(), backup);
        let fresh = Store::open(f.folder.clone(), Vec::new()).unwrap();
        assert_eq!(fresh.read().profile.excluded, paired().excluded);
        assert_eq!(fs::read_dir(&f.folder).unwrap().count(), 2);
    }
}

#[test]
fn backup_wrong_type_cannot_destroy_primary_or_leave_staging_files() {
    let f = setup();
    f.store.write(&paired()).unwrap();
    let before = fs::read(&f.primary).unwrap();
    fs::create_dir(&f.backup).unwrap();
    assert_eq!(f.store.write(&Profile::default()), Err(Issue::Storage));
    assert_eq!(fs::read(&f.primary).unwrap(), before);
    assert_eq!(fs::read_dir(&f.folder).unwrap().count(), 2);
    assert!(f.store.read().profile.key == paired().key);
}

#[test]
fn interrupted_stages_and_failed_rename_do_not_touch_a_valid_profile() {
    let f = setup();
    f.store.write(&paired()).unwrap();
    let before = fs::read(&f.primary).unwrap();
    let staged = files::Staged::new(&f.primary, b"ignored").unwrap();
    assert!(f.store.read().profile.key == paired().key);
    drop(staged);
    let next = files::Staged::new(&f.primary, b"ignored").unwrap();
    assert_eq!(next.commit(&f.folder), Err(Issue::Storage));
    assert_eq!(fs::read(&f.primary).unwrap(), before);
    assert_eq!(fs::read_dir(&f.folder).unwrap().count(), 1);
}

#[test]
fn refuse_collisions_with_old_files_or_aliases_even_on_dismissal() {
    let mut f = setup();
    fs::create_dir(&f.folder).unwrap();
    fs::create_dir(f.folder.join("alias")).unwrap();
    let old = r#"{"themeMode":"dark"}"#;
    fs::write(&f.primary, old).unwrap();
    for path in [
        f.primary.clone(),
        f.backup.clone(),
        f.folder.join("PROFILE.V1.JSON"),
        f.folder.join("alias").join("..").join("profile.v1.json"),
    ] {
        f.store.legacy_files = vec![path];
        assert_eq!(
            f.store.check_pairing(&Profile::default()),
            Err(Issue::Storage)
        );
        assert!(matches!(migrate(&f.store, false), Err(Issue::Storage)));
        assert_eq!(fs::read_to_string(&f.primary).unwrap(), old);
        assert!(!f.backup.exists());
    }
}

#[cfg(unix)]
#[test]
fn no_symlink_following_or_world_readable_settings() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let f = setup();
    f.store.write(&paired()).unwrap();
    assert_eq!(
        fs::metadata(&f.folder).unwrap().permissions().mode() & 0o077,
        0
    );
    assert_eq!(
        fs::metadata(&f.primary).unwrap().permissions().mode() & 0o077,
        0
    );
    let other = f.folder.join("other");
    fs::rename(&f.primary, &other).unwrap();
    symlink(&other, &f.primary).unwrap();
    let state = f.store.read();
    assert!(state.warning && state.profile.key.is_none());
    assert_eq!(f.store.write(&Profile::default()), Err(Issue::Storage));
    assert!(fs::symlink_metadata(&f.primary).unwrap().is_symlink());
}

#[cfg(not(windows))]
#[test]
fn unsupported_platform_has_no_fallback_to_plaintext() {
    let f = setup();
    let store = Store::new(f.folder.clone(), Vec::new());
    assert!(!store.can_save());
    assert_eq!(store.write(&paired()), Err(Issue::Secret));
    assert!(!f.folder.exists());
    store.write(&Profile::default()).unwrap();
    assert!(json_from(&f.primary)["protectedKey"].is_null());
}

#[cfg(windows)]
#[test]
fn windows_dpapi_roundtrip_binding_and_corrupt_bytes() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let f = setup();
    let store = Store::new(f.folder.clone(), Vec::new());
    assert!(store.can_save());
    let mut p = paired();
    p.key = Some(Zeroizing::new("k".repeat(2048)));
    store.write(&p).unwrap();
    let restart = Store::new(f.folder, Vec::new());
    assert!(restart.read().profile.key == p.key);
    let mut data = json_from(&f.primary);
    assert!(!data.to_string().contains(&"k".repeat(2048)));
    data["endpoint"] = json!("https://another.example");
    fs::write(&f.primary, data.to_string()).unwrap();
    assert!(restart.read().locked);
    data["endpoint"] = json!(p.endpoint);
    let mut ciphertext = STANDARD
        .decode(data["protectedKey"].as_str().unwrap())
        .unwrap();
    ciphertext.truncate(ciphertext.len() / 2);
    data["protectedKey"] = json!(STANDARD.encode(ciphertext));
    fs::write(&f.primary, data.to_string()).unwrap();
    assert!(restart.read().locked);
    restart.write(&Profile::default()).unwrap();
    assert!(!restart.read().locked);
    assert!(json_from(&f.backup)["protectedKey"].is_null());
}

#[cfg(windows)]
#[test]
fn windows_locked_destination_keeps_previous_primary() {
    use std::{fs::OpenOptions, os::windows::fs::OpenOptionsExt};
    use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;
    for damaged in [false, true] {
        let f = setup();
        f.store.write(&paired()).unwrap();
        f.store.write(&paired()).unwrap();
        if damaged {
            fs::write(&f.primary, "invalid").unwrap();
        }
        let before = fs::read(&f.primary).unwrap();
        let lock = OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(&f.primary)
            .unwrap();
        assert_eq!(f.store.write(&Profile::default()), Err(Issue::Storage));
        drop(lock);
        assert_eq!(fs::read(&f.primary).unwrap(), before);
        let current = f.store.read();
        assert_eq!(current.warning, damaged);
        assert_eq!(current.profile.excluded, ["Private.exe"]);
        assert_eq!(current.profile.key.is_none(), damaged);
        assert_eq!(json_from(&f.backup)["excluded"], json!(["Private.exe"]));
        assert!(json_from(&f.backup)["protectedKey"].is_null());
        assert_eq!(fs::read_dir(&f.folder).unwrap().count(), 2);
    }
}

#[test]
fn live_lease_covers_missing_aliases_and_both_profile_replacements() {
    let root = tempfile::tempdir().unwrap();
    let folder = root.path().join("Neko 共享 配置");
    let alias = root.path().join("existing/../Neko 共享 配置");
    fs::create_dir(root.path().join("existing")).unwrap();
    let owner = Store::open(folder.clone(), vec![]).unwrap();
    assert!(!owner.read().warning && !folder.exists());
    assert!(matches!(
        Store::open(alias.clone(), vec![]),
        Err(Issue::Busy)
    ));
    let other = Store::open(root.path().join("separate"), vec![]).unwrap();
    assert!(!other.read().warning && !root.path().join("separate").exists());

    let mut profile = Profile::default();
    owner.write(&profile).unwrap();
    profile.excluded = vec!["Private.exe".into()];
    owner.write(&profile).unwrap();
    assert!(matches!(
        Store::open(alias.clone(), vec![]),
        Err(Issue::Busy)
    ));
    #[cfg(windows)]
    assert!(matches!(
        Store::open(root.path().join("NEKO 共享 配置"), vec![]),
        Err(Issue::Busy)
    ));
    assert_eq!(fs::read_dir(&folder).unwrap().count(), 2);
    drop(owner);
    let restored = Store::open(alias, vec![]).unwrap().read();
    assert!(!restored.warning && restored.profile.key.is_none());
    assert_eq!(restored.profile.excluded, ["Private.exe"]);
}

#[cfg(target_os = "linux")]
#[test]
fn readonly_directory_is_exclusive_without_writes_and_cannot_be_swapped() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let root = tempfile::tempdir().unwrap();
    let folder = root.path().join("owner");
    let alias = root.path().join("alias");
    fs::create_dir(&folder).unwrap();
    symlink(&folder, &alias).unwrap();
    fs::set_permissions(&folder, fs::Permissions::from_mode(0o500)).unwrap();
    let owner = Store::open(alias, vec![]).unwrap();
    assert!(matches!(
        Store::open(folder.clone(), vec![]),
        Err(Issue::Busy)
    ));
    assert!(matches!(
        fs::File::open(&folder).unwrap().try_lock(),
        Err(fs::TryLockError::WouldBlock)
    ));
    assert!(!owner.read().warning);
    assert_eq!(fs::read_dir(&folder).unwrap().count(), 0);
    fs::set_permissions(&folder, fs::Permissions::from_mode(0o700)).unwrap();
    fs::rename(&folder, root.path().join("prior")).unwrap();
    fs::create_dir(&folder).unwrap();
    let unexpected = folder.join("profile.v1.json");
    fs::write(&unexpected, b"not the leased profile").unwrap();
    assert_eq!(owner.write(&Profile::default()), Err(Issue::Storage));
    assert!(owner.read().warning);
    assert_eq!(fs::read(&unexpected).unwrap(), b"not the leased profile");
}

#[cfg(target_os = "linux")]
#[test]
fn first_save_never_overwrites_a_profile_created_in_another_namespace() {
    for file in ["profile.v1.json", "profile.v1.json.bak"] {
        let root = tempfile::tempdir().unwrap();
        let folder = root.path().join("next");
        let owner = Store::open(folder.clone(), vec![]).unwrap();
        assert!(!owner.read().warning && !folder.exists());
        // A different network namespace has its own abstract names. Directly
        // exercise its shared filesystem lock without requiring privileges.
        fs::create_dir(&folder).unwrap();
        let other = fs::File::open(&folder).unwrap();
        other.try_lock().unwrap();
        assert!(matches!(owner.write(&Profile::default()), Err(Issue::Busy)));
        let prior = folder.join(file);
        fs::write(&prior, b"newer contents").unwrap();
        drop(other);
        for _ in 0..2 {
            assert_eq!(owner.write(&Profile::default()), Err(Issue::Storage));
        }
        assert_eq!(fs::read(&prior).unwrap(), b"newer contents");
        assert_eq!(fs::read_dir(folder).unwrap().count(), 1);
    }
}
