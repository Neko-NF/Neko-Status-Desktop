//! Single-writer profile repository for the Rust desktop hosts. A persisted
//! key authenticates a destination; it never restores permission to share.
use crate::{
    model::{DEFAULT_ENDPOINT, Issue, Legacy, MigrationReview, Preferences, PriorFeature},
    validate::{endpoint, validate_preferences, validate_rules},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
};
use zeroize::Zeroizing;

mod files;
mod lease;
mod legacy;
mod structure;
#[cfg(test)]
mod tests;
mod vault;

// Deliberately no Debug or Serialize. Only the private Stored type goes to
// disk. The engine builds the public Snapshot from selected fields.
#[derive(Clone)]
pub struct Profile {
    pub prefs: Preferences,
    pub endpoint: String,
    pub excluded: Vec<String>,
    pub migration: Option<Legacy>,
    pub key: Option<Zeroizing<String>>,
}

impl Default for Profile {
    fn default() -> Self {
        Self {
            prefs: Preferences::default(),
            endpoint: DEFAULT_ENDPOINT.to_owned(),
            excluded: Vec::new(),
            migration: None,
            key: None,
        }
    }
}

pub struct Readout {
    pub profile: Profile,
    pub legacy: Legacy,
    pub prior_features: Vec<PriorFeature>,
    pub warning: bool,
    pub storage_blocked: bool,
    pub locked: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Stored {
    version: u8,
    prefs: Preferences,
    endpoint: String,
    excluded: Vec<String>,
    // Require the named fields even when their value is null.
    #[serde(deserialize_with = "Option::deserialize")]
    migration: Option<Legacy>,
    #[serde(deserialize_with = "Option::deserialize")]
    protected_key: Option<String>,
}

impl Stored {
    fn empty() -> Self {
        Self {
            version: 1,
            prefs: Preferences::default(),
            endpoint: DEFAULT_ENDPOINT.to_owned(),
            excluded: Vec::new(),
            migration: None,
            protected_key: None,
        }
    }

    fn checked(mut self) -> Result<Self, Issue> {
        if self.version != 1
            || !matches!(
                self.migration,
                None | Some(Legacy::Imported | Legacy::Dismissed)
            )
        {
            return Err(Issue::Storage);
        }
        self.endpoint = endpoint(&self.endpoint).map_err(|_| Issue::Storage)?;
        validate_preferences(&self.prefs).map_err(|_| Issue::Storage)?;
        validate_rules(&self.excluded).map_err(|_| Issue::Storage)?;
        Ok(self)
    }

    fn stage(&self, file: &Path) -> Result<files::Staged, Issue> {
        let mut body = serde_json::to_vec(self).map_err(|_| Issue::Storage)?;
        body.push(b'\n');
        files::Staged::new(file, &body)
    }
}

#[derive(Default)]
struct Loaded {
    stored: Option<Stored>,
    revision: Option<files::Revision>,
    rules: Option<Vec<String>>,
    needs_backup: bool,
    locked: bool,
    write_blocked: bool,
}

fn known_v1(root: &Value) -> bool {
    fn exact(value: &Value, fields: &[&str]) -> bool {
        value.as_object().is_some_and(|object| {
            object.len() == fields.len() && fields.iter().all(|key| object.contains_key(*key))
        })
    }
    root["version"] == 1
        && exact(
            root,
            &[
                "version",
                "prefs",
                "endpoint",
                "excluded",
                "migration",
                "protectedKey",
            ],
        )
        && (root["prefs"].is_null()
            || exact(&root["prefs"], &["theme", "reduced", "interval", "channel"]))
        && (root["protectedKey"].is_null() || root["protectedKey"].is_string())
}

fn load(path: &Path) -> Loaded {
    let bytes = match files::read(path, files::MAX_PROFILE) {
        Ok(None) => return Loaded::default(),
        Ok(Some(data)) => data,
        // Cannot rule out a newer profile, partial read or wrong file type.
        Err(_) => {
            return Loaded {
                write_blocked: true,
                ..Loaded::default()
            };
        }
    };
    let data = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
    let mut loaded = Loaded {
        revision: Some(files::revision(&bytes)),
        ..Loaded::default()
    };
    // An unknown encoding is not evidence of a damaged v1 JSON file.
    if std::str::from_utf8(data).is_err() {
        loaded.write_blocked = true;
        return loaded;
    }
    // A repeated version or protectedKey could mask a newer schema or a
    // credential. Never authorize or overwrite either ambiguous copy.
    match structure::inspect(data) {
        structure::Structure::Checked => {}
        structure::Structure::Damaged => return loaded,
        structure::Structure::Ambiguous => loaded.write_blocked = true,
    }
    if let Ok(mut root) = serde_json::from_slice::<Value>(data) {
        if !root.is_object() {
            // Unknown but valid JSON may still contain user data.
            loaded.write_blocked = true;
            return loaded;
        }
        loaded.write_blocked |= !known_v1(&root);
        let protected = root.get("protectedKey").is_some_and(|v| !v.is_null());
        if !loaded.write_blocked {
            loaded.stored = serde_json::from_slice::<Stored>(data)
                .ok()
                .and_then(|s| s.checked().ok());
            if loaded.stored.is_none() {
                // A bad preference or endpoint cannot authorize a credential.
                // Recover only independently valid restrictions.
                if root["excluded"].is_array() {
                    loaded.rules = serde_json::from_value::<Vec<String>>(root["excluded"].take())
                        .ok()
                        .filter(|rules| validate_rules(rules).is_ok());
                    loaded.write_blocked = loaded.rules.is_none();
                } else {
                    loaded.needs_backup = true;
                }
            }
        }
        loaded.locked = loaded.stored.is_none() && protected;
    }
    loaded
}

type Observed = (Option<files::Revision>, Option<files::Revision>);

// Session-local capability. No profile, names or credentials are retained
// for an abandoned review. The window sees the random identifier only.
struct PendingMigration {
    review_id: String,
    context: u64,
    target: Observed,
    inspected: legacy::Inspected,
}

struct Sources {
    stored: Option<Stored>,
    primary: Option<files::Revision>,
    backup: Option<files::Revision>,
    fallback: bool,
    locked: bool,
    preserve_rules: bool,
    write_blocked: bool,
}

impl Sources {
    fn resolve(main: Loaded, backup: Loaded) -> Self {
        let mut result = Self {
            primary: main.revision,
            backup: backup.revision,
            fallback: main.stored.is_none(),
            locked: main.locked,
            preserve_rules: main.locked && main.rules.is_some(),
            write_blocked: main.write_blocked || backup.write_blocked,
            stored: main.stored,
        };
        // A complete primary is authoritative. Never revive a rule that was
        // intentionally removed just because an old backup still contains it.
        if !result.fallback {
            return result;
        }
        result.write_blocked |=
            backup.needs_backup || (main.needs_backup && backup.stored.is_none());
        result.stored = backup.stored.map(|mut data| {
            data.protected_key = None;
            data
        });
        if !result.write_blocked && (main.rules.is_some() || backup.rules.is_some()) {
            let safe = result.stored.get_or_insert_with(Stored::empty);
            let mut rules = main.rules.unwrap_or_default();
            let mut seen: HashSet<_> = rules.iter().map(|name| name.to_lowercase()).collect();
            for rule in backup.rules.as_ref().unwrap_or(&safe.excluded) {
                if seen.insert(rule.to_lowercase()) {
                    rules.push(rule.clone());
                }
            }
            if validate_rules(&rules).is_ok() {
                safe.excluded = rules;
            } else {
                result.write_blocked = true;
            }
        }
        result
    }

    fn observed(&self) -> Observed {
        (self.primary, if self.fallback { self.backup } else { None })
    }
}

pub struct Store {
    file: PathBuf,
    legacy_files: Vec<PathBuf>,
    lease: Option<lease::Lease>,
    vault: Option<Box<dyn vault::Vault>>,
    // A later successful open cannot prove that the caller's in-memory
    // settings came from that file. Retry only with a fresh store/session.
    incomplete: AtomicBool,
    observed: Mutex<Option<Observed>>,
    pending: Mutex<Option<PendingMigration>>,
}

impl Store {
    /// The host provides a dedicated directory. No files or directories
    /// are created merely by inspecting a new or damaged installation.
    pub fn new(folder: PathBuf, legacy_files: Vec<PathBuf>) -> Self {
        Self {
            file: folder.join("profile.v1.json"),
            legacy_files,
            lease: None,
            vault: vault::system(),
            incomplete: AtomicBool::new(false),
            observed: Mutex::new(None),
            pending: Mutex::new(None),
        }
    }

    /// A live host must acquire the profile before inspecting either copy.
    /// Standalone inspection via new() leaves the directory untouched.
    pub(crate) fn open(folder: PathBuf, legacy_files: Vec<PathBuf>) -> Result<Self, Issue> {
        let guard = lease::Lease::acquire(&folder)?;
        let mut store = Self::new(folder, legacy_files);
        store.lease = Some(guard);
        Ok(store)
    }

    pub fn can_save(&self) -> bool {
        self.vault.is_some()
    }

    pub(crate) fn storage_blocked(&self) -> bool {
        self.incomplete.load(Ordering::Acquire)
    }

    fn current(&self, refresh: bool) -> (Readout, Observed) {
        let covered = self
            .lease
            .as_ref()
            .map_or(Ok(true), |guard| guard.covers(&self.file));
        let inspect = |path: &Path| match covered {
            Ok(true) => load(path),
            Ok(false) => Loaded::default(),
            Err(_) => Loaded {
                write_blocked: true,
                ..Loaded::default()
            },
        };
        let copies = Sources::resolve(inspect(&self.file), inspect(&files::backup(&self.file)));
        let target = (copies.primary, copies.backup);
        if copies.write_blocked {
            self.incomplete.store(true, Ordering::Release);
        }
        // A failed migration must not authorize a later write using the
        // older, in-memory snapshot against a newly discovered file.
        match self.observed.lock() {
            Ok(mut stamp) if refresh || stamp.is_none_or(|old| old == copies.observed()) => {
                *stamp = Some(copies.observed());
            }
            _ => self.incomplete.store(true, Ordering::Release),
        }
        let storage_blocked = self.storage_blocked();
        let mut result = Readout {
            profile: Profile::default(),
            legacy: Legacy::None,
            prior_features: Vec::new(),
            warning: storage_blocked
                || (copies.fallback && (copies.primary.is_some() || copies.backup.is_some())),
            storage_blocked,
            locked: copies.locked,
        };
        if !refresh && storage_blocked {
            return (result, target);
        }
        let Some(data) = copies.stored else {
            return (result, target);
        };
        if !copies.fallback
            && let Some(encoded) = &data.protected_key
        {
            match vault::reveal(self.vault.as_deref(), &data.endpoint, encoded) {
                Ok(key) => result.profile.key = Some(key),
                Err(_) => {
                    result.warning = true;
                    result.locked = true;
                }
            }
        }
        result.profile.prefs = data.prefs;
        result.profile.endpoint = data.endpoint;
        result.profile.excluded = data.excluded;
        result.profile.migration = data.migration;
        result.legacy = data.migration.unwrap_or(Legacy::None);
        (result, target)
    }

    fn write_sources(&self, present: bool, expected: Option<Observed>) -> Result<Sources, Issue> {
        let copies = if present {
            Sources::resolve(load(&self.file), load(&files::backup(&self.file)))
        } else {
            Sources::resolve(Loaded::default(), Loaded::default())
        };
        let observed = *self.observed.lock().map_err(|_| Issue::Storage)?;
        if copies.write_blocked || observed.is_some_and(|previous| previous != copies.observed()) {
            if expected.is_some() {
                self.incomplete.store(true, Ordering::Release);
            }
            return Err(Issue::Storage);
        }
        if expected.is_some_and(|prior| prior != (copies.primary, copies.backup)) {
            return Err(Issue::Stale);
        }
        Ok(copies)
    }

    /// Even ephemeral pairing commits the destination. Check both files
    /// before sending credentials, without creating a profile, decrypting a
    /// key or latching a temporary access failure into the loaded snapshot.
    pub(crate) fn check_pairing(&self, expected: &Profile) -> Result<(), Issue> {
        if self.storage_blocked() {
            return Err(Issue::Storage);
        }
        files::check_targets(&self.file, &self.legacy_files)?;
        let present = files::check_directory(&self.file)?;
        if let Some(guard) = &self.lease
            && !guard.covers(&self.file)?
            && present
        {
            // Linux: the directory appeared since opening. Acquire its
            // lease before inspecting any files; never adopt another owner.
            guard.before_write(&self.file).map_err(|_| Issue::Storage)?;
        }
        let copies = self.write_sources(present, None)?;
        #[cfg(windows)]
        {
            if copies.primary.is_some() {
                files::check_readonly(&self.file)?;
            }
            if copies.backup.is_some() {
                files::check_readonly(&files::backup(&self.file))?;
            }
        }
        if copies.locked
            || copies
                .stored
                .as_ref()
                .is_some_and(|p| p.protected_key.is_some())
        {
            return Err(Issue::Storage);
        }
        // A replacement profile may authorize a different destination or
        // have stricter exclusions. Do not combine two snapshots.
        let matches = if let Some(p) = copies.stored {
            p.endpoint == expected.endpoint
                && p.excluded == expected.excluded
                && p.prefs == expected.prefs
                && p.migration == expected.migration
        } else {
            expected.endpoint == DEFAULT_ENDPOINT
                && expected.excluded.is_empty()
                && expected.prefs == Preferences::default()
                && expected.migration.is_none()
        };
        matches.then_some(()).ok_or(Issue::Storage)
    }

    pub fn read(&self) -> Readout {
        let (mut result, _) = self.current(true);
        if result.profile.migration.is_none() {
            let old = legacy::scan(&self.legacy_files);
            result.legacy = old.legacy;
            result.prior_features = old.prior_features;
        }
        result
    }

    // The engine blocks changes to locked records except explicit forgetting.
    // That path must remain available even without access to the old vault.
    pub fn write(&self, profile: &Profile) -> Result<(), Issue> {
        self.write_if(profile, || Ok(()))
    }

    // A grant may be withdrawn during vault protection, disk checks or
    // staging. Recheck before making either staged file visible. No UI
    // lock is held while waiting for the filesystem.
    pub(crate) fn write_if(
        &self,
        profile: &Profile,
        authorized: impl Fn() -> Result<(), Issue>,
    ) -> Result<(), Issue> {
        self.write_checked(profile, None, authorized)
    }

    fn write_checked(
        &self,
        profile: &Profile,
        expected: Option<Observed>,
        authorized: impl Fn() -> Result<(), Issue>,
    ) -> Result<(), Issue> {
        if self.storage_blocked() {
            return Err(Issue::Storage);
        }
        let mut next = Stored {
            version: 1,
            prefs: profile.prefs,
            endpoint: profile.endpoint.clone(),
            excluded: profile.excluded.clone(),
            migration: profile.migration,
            protected_key: None,
        }
        .checked()?;
        if let Some(key) = &profile.key {
            next.protected_key = Some(vault::protect(self.vault.as_deref(), &next.endpoint, key)?);
        }

        files::prepare_folder(&self.file, &self.legacy_files)?;
        if let Some(guard) = &self.lease {
            guard.before_write(&self.file)?;
        }
        let backup = files::backup(&self.file);
        let copies = self.write_sources(true, expected)?;
        if copies.preserve_rules
            && copies
                .stored
                .as_ref()
                .is_none_or(|p| p.excluded != next.excluded)
        {
            return Err(Issue::Storage);
        }
        // Verify the replacement before touching either destination. Never
        // copy raw bytes or a credential, including malformed old backups.
        let replacement = next.stage(&self.file)?;
        let committed = replacement.revision;
        let mut recovery = None;
        let mut saved = copies.backup;
        if copies.stored.is_some() || saved.is_some() {
            let mut previous = copies.stored.unwrap_or_else(Stored::empty);
            previous.protected_key = None;
            if previous.excluded != next.excluded {
                // A lock on just the primary can abort the second rename.
                // Stage recovery before changing the backup, so a failed
                // command cannot silently remove existing privacy rules.
                recovery = Some(previous.stage(&backup)?);
            }
            previous.excluded = next.excluded;
            let safe = previous.stage(&backup)?;
            files::unchanged(&self.file, copies.primary)?;
            files::unchanged(&backup, saved)?;
            authorized()?;
            saved = Some(safe.revision);
            safe.commit(&backup)?;
        }
        let commit = || {
            files::unchanged(&self.file, copies.primary)?;
            files::unchanged(&backup, saved)?;
            authorized()?;
            replacement.commit(&self.file)
        };
        if let Err(error) = commit() {
            if let Some(restore) = recovery {
                files::unchanged(&backup, saved)?;
                restore.commit(&backup)?;
            }
            return Err(error);
        }
        if let Ok(mut stamp) = self.observed.lock()
            && stamp.is_some()
        {
            *stamp = Some((Some(committed), None));
        }
        Ok(())
    }

    fn migration_input(
        &self,
        expected: Option<Observed>,
    ) -> Result<(Profile, Observed, legacy::Scan), Issue> {
        let (current, target) = self.current(false);
        if current.storage_blocked {
            return Err(Issue::Storage);
        }
        if expected.is_some_and(|prior| prior != target) {
            return Err(Issue::Stale);
        }
        if current.locked {
            return Err(Issue::Secret);
        }
        let old = if current.profile.migration == Some(Legacy::Imported) {
            legacy::scan(&[])
        } else {
            legacy::scan(&self.legacy_files)
        };
        Ok((current.profile, target, old))
    }

    pub fn review_migration(&self, context: u64) -> Result<MigrationReview, Issue> {
        let mut pending = self.pending.lock().map_err(|_| Issue::Storage)?;
        *pending = None;
        let (profile, target, old) = self.migration_input(None)?;
        let review = old.review(&profile, uuid::Uuid::new_v4().to_string());
        *pending = Some(PendingMigration {
            review_id: review.review_id.clone(),
            context,
            target,
            inspected: old.inspected,
        });
        Ok(review)
    }

    pub fn migration(
        &self,
        apply: bool,
        review_id: &str,
        context: u64,
        authorized: impl Fn() -> Result<(), Issue>,
    ) -> Result<Profile, Issue> {
        let pending = self
            .pending
            .lock()
            .map_err(|_| Issue::Storage)?
            .take_if(|p| p.review_id == review_id)
            .ok_or(Issue::Stale)?;
        if pending.context != context {
            return Err(Issue::Stale);
        }
        let (mut profile, _, old) = self.migration_input(Some(pending.target))?;
        if old.inspected != pending.inspected {
            return Err(Issue::Stale);
        }
        if profile.migration == Some(Legacy::Imported)
            || (!apply && profile.migration == Some(Legacy::Dismissed))
        {
            return Ok(profile);
        }
        if apply {
            let proposal = old.review(&profile, pending.review_id);
            if old.legacy != Legacy::Available || profile.excluded.len() + proposal.added.len() > 64
            {
                return Err(Issue::Legacy);
            }
            profile.excluded.extend(proposal.added);
            profile.prefs.theme = proposal.theme;
            profile.prefs.interval = proposal.interval;
        }
        profile.migration = Some(if apply {
            Legacy::Imported
        } else {
            Legacy::Dismissed
        });
        self.write_checked(&profile, Some(pending.target), || {
            pending.inspected.check()?;
            authorized()
        })?;
        Ok(profile)
    }
}
