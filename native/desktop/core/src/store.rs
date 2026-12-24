//! Single-writer profile repository for the Rust desktop hosts. A persisted
//! key authenticates a destination; it never restores permission to share.
use crate::{
    model::{DEFAULT_ENDPOINT, Issue, Legacy, Preferences, PriorFeature},
    validate::{endpoint, validate_preferences, validate_rules},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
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
    present: bool,
    locked: bool,
    write_blocked: bool,
}

fn load(path: &Path) -> Loaded {
    let bytes = match files::read(path, files::MAX_PROFILE) {
        Ok(None) => return Loaded::default(),
        Ok(Some(data)) => data,
        // Cannot rule out a newer profile, partial read or wrong file type.
        Err(_) => {
            return Loaded {
                present: true,
                write_blocked: true,
                ..Loaded::default()
            };
        }
    };
    let data = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
    let mut loaded = Loaded {
        present: true,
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
    if let Ok(root) = serde_json::from_slice::<Value>(data) {
        loaded.write_blocked |= root.get("version").is_some_and(|v| v != 1);
        let protected = root.get("protectedKey").is_some_and(|v| !v.is_null());
        // Serde also accepts positional tuples for structs. Require objects
        // at both levels before consuming the checked map.
        if !loaded.write_blocked && root.get("prefs").is_some_and(Value::is_object) {
            loaded.stored = serde_json::from_value::<Stored>(root)
                .ok()
                .and_then(|s| s.checked().ok());
        }
        loaded.locked = loaded.stored.is_none() && protected;
    }
    loaded
}

pub struct Store {
    file: PathBuf,
    legacy_files: Vec<PathBuf>,
    lease: Option<lease::Lease>,
    vault: Option<Box<dyn vault::Vault>>,
    // A later successful open cannot prove that the caller's in-memory
    // settings came from that file. Retry only with a fresh store/session.
    incomplete: AtomicBool,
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

    fn current(&self) -> Readout {
        let covered = self
            .lease
            .as_ref()
            .map_or(Ok(true), |guard| guard.covers(&self.file));
        let inspect = |path: &Path| match covered {
            Ok(true) => load(path),
            Ok(false) => Loaded::default(),
            Err(_) => Loaded {
                present: true,
                write_blocked: true,
                ..Loaded::default()
            },
        };
        let main = inspect(&self.file);
        if main.write_blocked {
            self.incomplete.store(true, Ordering::Release);
        }
        let storage_blocked = self.storage_blocked();
        let mut result = Readout {
            profile: Profile::default(),
            legacy: Legacy::None,
            prior_features: Vec::new(),
            warning: storage_blocked,
            storage_blocked,
            locked: main.locked,
        };
        let fallback = main.stored.is_none();
        let data = if let Some(data) = main.stored {
            data
        } else {
            let backup = inspect(&files::backup(&self.file));
            if backup.write_blocked {
                self.incomplete.store(true, Ordering::Release);
                result.storage_blocked = true;
            }
            result.warning |= main.present || backup.present;
            let Some(data) = backup.stored else {
                return result;
            };
            data
        };
        if !fallback && let Some(encoded) = &data.protected_key {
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
        result
    }

    fn write_sources(&self) -> Result<(Loaded, Loaded), Issue> {
        let main = load(&self.file);
        let backup = load(&files::backup(&self.file));
        if main.write_blocked || backup.write_blocked {
            return Err(Issue::Storage);
        }
        Ok((main, backup))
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
        let (main, backup) = if present {
            self.write_sources()?
        } else {
            (Loaded::default(), Loaded::default())
        };
        #[cfg(windows)]
        {
            if main.present {
                files::check_readonly(&self.file)?;
            }
            if backup.present {
                files::check_readonly(&files::backup(&self.file))?;
            }
        }
        if main.locked
            || main
                .stored
                .as_ref()
                .is_some_and(|p| p.protected_key.is_some())
        {
            return Err(Issue::Storage);
        }
        // A replacement profile may authorize a different destination or
        // have stricter exclusions. Do not combine two snapshots.
        let current = main.stored.or(backup.stored);
        let matches = if let Some(p) = current {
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
        let mut result = self.current();
        if result.profile.migration.is_none() {
            let old = legacy::scan(&self.legacy_files);
            result.warning |= old.warning;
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
        let (main, saved) = self.write_sources()?;
        // Verify the replacement before touching either destination. Never
        // copy raw bytes or a credential, including malformed old backups.
        let replacement = next.stage(&self.file)?;
        let mut recovery = None;
        if main.stored.is_some() || saved.present {
            let mut previous = main.stored.or(saved.stored).unwrap_or_else(|| Stored {
                version: 1,
                prefs: Preferences::default(),
                endpoint: DEFAULT_ENDPOINT.to_owned(),
                excluded: Vec::new(),
                migration: None,
                protected_key: None,
            });
            previous.protected_key = None;
            if previous.excluded != next.excluded {
                // A lock on just the primary can abort the second rename.
                // Stage recovery before changing the backup, so a failed
                // command cannot silently remove existing privacy rules.
                recovery = Some(previous.stage(&backup)?);
            }
            previous.excluded = next.excluded;
            let safe = previous.stage(&backup)?;
            authorized()?;
            safe.commit(&backup)?;
        }
        if let Err(error) = authorized().and_then(|()| replacement.commit(&self.file)) {
            if let Some(restore) = recovery {
                restore.commit(&backup)?;
            }
            return Err(error);
        }
        Ok(())
    }

    pub fn migration(&self, apply: bool) -> Result<Profile, Issue> {
        let Readout {
            mut profile,
            locked,
            ..
        } = self.current();
        if self.storage_blocked() {
            return Err(Issue::Storage);
        }
        if locked {
            return Err(Issue::Secret);
        }
        if profile.migration.is_some() {
            return Ok(profile);
        }
        if apply {
            legacy::scan(&self.legacy_files).apply(&mut profile)?;
        }
        profile.migration = Some(if apply {
            Legacy::Imported
        } else {
            Legacy::Dismissed
        });
        self.write(&profile)?;
        Ok(profile)
    }
}
