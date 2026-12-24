//! Embedded per-user NSIS transaction helper. No arbitrary roots, commands,
//! services or recursive deletion. All data paths come from known folders.
#![windows_subsystem = "windows"]
#![deny(unsafe_op_in_unsafe_fn, clippy::undocumented_unsafe_blocks)]

use std::{
    env,
    fs::{self, OpenOptions},
    io::{Read, Write},
    os::windows::fs::OpenOptionsExt,
    path::{Path, PathBuf},
};

mod registry;
mod windows;
use registry::Record;
use windows::{Mutex, copy_hash, guard, open, shell_folder, unused};

include!(env!("NEKO_BUILD_META"));
const RECEIPT: &str = ".neko-package";
const UNINSTALL: &str = "Uninstall.exe";
const MENU: &str = ".menu.lnk";

// Only the stand-alone fixture built with --cfg test by lab.py can
// interrupt a transaction. Normal installers have no such switch.
#[cfg(test)]
fn checkpoint(label: &str) {
    if env::var("NEKO_PACKAGE_BREAK").as_deref() == Ok(label) {
        std::process::exit(83);
    }
}
#[cfg(not(test))]
#[inline(always)]
fn checkpoint(_: &str) {}

#[repr(i32)]
#[derive(Clone, Copy)]
enum Code {
    Busy = 10,
    Ownership = 11,
    Payload = 12,
    Storage = 13,
    Registry = 14,
    Recovery = 15,
    Location = 16,
}
type Result<T> = std::result::Result<T, Code>;

impl From<std::io::Error> for Code {
    fn from(_: std::io::Error) -> Self {
        Self::Storage
    }
}

fn check(condition: bool, code: Code) -> Result<()> {
    condition.then_some(()).ok_or(code)
}

fn exists(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

fn names() -> impl Iterator<Item = &'static str> {
    INPUTS
        .iter()
        .map(|(name, _)| *name)
        .chain([UNINSTALL, MENU])
}

struct Slot {
    version: String,
    menu: String,
    receipt: String,
    exact_payload: bool,
}

enum Recovered {
    Ready,
    RemovedFresh(Slot),
}

fn inspect(root: &Path, extras: bool) -> Result<Option<Slot>> {
    if !exists(root)? {
        return Ok(None);
    }
    let _held = guard(root, false)?;
    if !extras {
        for entry in fs::read_dir(root)? {
            let name = entry?.file_name();
            check(
                names().chain([RECEIPT]).any(|known| name == known),
                Code::Ownership,
            )?;
        }
    }
    check(exists(&root.join(RECEIPT))?, Code::Ownership)?;
    unused(&root.join(RECEIPT))?;
    let mut receipt = String::new();
    open(&root.join(RECEIPT), 2048)?.read_to_string(&mut receipt)?;
    let mut lines = receipt.lines();
    check(
        lines.next() == Some("neko-package-v1") && lines.next() == Some(KEY),
        Code::Ownership,
    )?;
    let version = lines.next().ok_or(Code::Ownership)?;
    check(
        (5..=64).contains(&version.len())
            && version
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-')),
        Code::Ownership,
    )?;
    let mut menu = String::new();
    let mut exact_payload = true;
    for (index, name) in names().enumerate() {
        let file = root.join(name);
        unused(&file)?;
        let digest = copy_hash(&file, None)?;
        check(lines.next() == Some(digest.as_str()), Code::Ownership)?;
        if let Some((_, expected)) = INPUTS.get(index) {
            exact_payload &= *expected == digest;
        }
        if name == MENU {
            menu = digest;
        }
    }
    check(lines.next().is_none(), Code::Ownership)?;
    Ok(Some(Slot {
        version: version.into(),
        menu,
        receipt: copy_hash(&root.join(RECEIPT), None)?,
        exact_payload,
    }))
}

fn erase(root: &Path) -> Result<()> {
    let held = guard(root, false)?;
    inspect(root, true)?.ok_or(Code::Recovery)?;
    // No wildcard, no recursive remove. An extra file keeps its directory.
    for name in names().chain([RECEIPT]) {
        fs::remove_file(root.join(name))?;
    }
    if fs::read_dir(root)?.next().is_none() {
        drop(held);
        fs::remove_dir(root)?;
    }
    Ok(())
}

fn stage(source: &Path, path: &Path) -> Result<Slot> {
    fs::create_dir(path)?;
    let mut made = Vec::new();
    let result = (|| {
        let _held = guard(path, false)?;
        let mut marker = format!("neko-package-v1\n{KEY}\n{VERSION}\n");
        for (index, name) in names().enumerate() {
            let file = path.join(name);
            let digest = copy_hash(&source.join(name), Some(&file))?;
            made.push(file);
            if let Some((_, expected)) = INPUTS.get(index) {
                check(*expected == digest, Code::Payload)?;
            }
            marker.push_str(&digest);
            marker.push('\n');
        }
        let file = path.join(RECEIPT);
        let mut receipt = OpenOptions::new()
            .write(true)
            .create_new(true)
            .share_mode(0)
            .open(&file)?;
        made.push(file);
        receipt.write_all(marker.as_bytes())?;
        receipt.sync_all()?;
        drop(receipt);
        let staged = inspect(path, false)?.ok_or(Code::Payload)?;
        check(
            staged.exact_payload && staged.version == VERSION,
            Code::Payload,
        )?;
        Ok(staged)
    })();
    if result.is_err() {
        for file in made {
            let _ = fs::remove_file(file);
        }
        let _ = fs::remove_dir(path);
    }
    result
}

struct Layout {
    root: PathBuf,
    previous: PathBuf,
    pending: PathBuf,
    transaction: PathBuf,
    menu_temp: PathBuf,
    menu: PathBuf,
}

// Preserve absent entries as well as present ones. A repair that fails
// must not recreate a shortcut the owner removed before the installation.
#[derive(Clone, Copy, PartialEq, Eq)]
struct Original {
    menu: bool,
    record: bool,
}

impl Original {
    fn marker(self, new: &Slot, old: Option<&Slot>) -> String {
        let prior = old.map_or("-", |slot| slot.receipt.as_str());
        format!(
            "neko-transaction-v1\n{KEY}\n{}\n{prior}\n{}{}\n",
            new.receipt,
            u8::from(self.menu),
            u8::from(self.record)
        )
    }
}

impl Layout {
    fn new() -> Result<Self> {
        let programs = shell_folder(0x1c)?.join("Programs");
        let menu = shell_folder(0x02)?.join(format!("{PRODUCT}.lnk"));
        Ok(Self {
            root: programs.join(PRODUCT),
            previous: programs.join(format!(".{KEY}-previous")),
            pending: programs.join(format!(".{KEY}-pending")),
            transaction: programs.join(format!(".{KEY}-transaction")),
            menu_temp: menu.with_file_name(format!(".{KEY}-menu.tmp")),
            menu,
        })
    }

    fn record(&self, slot: &Slot) -> Record {
        Record::new(&self.root, &slot.version)
    }

    fn link(&self) -> Result<Option<String>> {
        if exists(&self.menu)? {
            Ok(Some(copy_hash(&self.menu, None)?))
        } else {
            Ok(None)
        }
    }

    fn discard_temp(&self, expected: Option<&str>) -> Result<()> {
        if exists(&self.menu_temp)? {
            unused(&self.menu_temp)?;
            let digest = copy_hash(&self.menu_temp, None)?;
            check(expected == Some(&digest), Code::Recovery)?;
            fs::remove_file(&self.menu_temp)?;
        }
        Ok(())
    }

    fn replace_link(&self, expected: &str, previous: Option<&str>, step: &str) -> Result<()> {
        let actual = copy_hash(&self.root.join(MENU), Some(&self.menu_temp))?;
        let result = (|| {
            check(actual == expected, Code::Ownership)?;
            checkpoint(step);
            check(self.link()?.as_deref() == previous, Code::Ownership)?;
            fs::rename(&self.menu_temp, &self.menu)?;
            Ok(())
        })();
        if result.is_err() {
            self.discard_temp(Some(&actual))?;
        }
        result
    }

    fn original(&self, prior: Option<&Slot>) -> Result<Original> {
        check(!exists(&self.menu_temp)?, Code::Ownership)?;
        let link = self.link()?;
        if link.is_some() {
            check(
                link.as_deref() == prior.map(|old| old.menu.as_str()),
                Code::Ownership,
            )?;
        }
        let record = Record::new(&self.root, VERSION).present()?;
        if record {
            let old = prior.ok_or(Code::Ownership)?;
            check(self.record(old).owned(false)?, Code::Ownership)?;
        }
        Ok(Original {
            menu: link.is_some(),
            record,
        })
    }

    fn complete(&self, new: &Slot) -> Result<bool> {
        Ok(self.record(new).owned(false)? && self.link()?.as_deref() == Some(&new.menu))
    }

    fn begin(&self, new: &Slot, prior: Option<&Slot>, original: Original) -> Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .share_mode(0)
            .open(&self.transaction)?;
        let marker = original.marker(new, prior);
        let saved = file
            .write_all(marker.as_bytes())
            .and_then(|_| file.sync_all());
        drop(file);
        if let Err(reason) = saved {
            // We created this file and have not moved either installation.
            fs::remove_file(&self.transaction)?;
            return Err(reason.into());
        }
        check(self.journal(new, prior)? == Some(original), Code::Recovery)
    }

    // The receipt fingerprints bind the transaction to both verified trees.
    // An unrelated or damaged marker cannot authorize any recovery action.
    fn journal(&self, new: &Slot, prior: Option<&Slot>) -> Result<Option<Original>> {
        if !exists(&self.transaction)? {
            return Ok(None);
        }
        unused(&self.transaction)?;
        let mut text = String::new();
        open(&self.transaction, 256)?.read_to_string(&mut text)?;
        for menu in [false, true] {
            for record in [false, true] {
                let original = Original { menu, record };
                if (prior.is_some() || !(menu || record)) && text == original.marker(new, prior) {
                    return Ok(Some(original));
                }
            }
        }
        Err(Code::Recovery)
    }

    fn finish(&self, new: &Slot, prior: Option<&Slot>, journal: Option<Original>) -> Result<()> {
        check(self.journal(new, prior)? == journal, Code::Recovery)?;
        if journal.is_some() {
            fs::remove_file(&self.transaction)?;
        }
        Ok(())
    }

    fn rollback(&self, new: &Slot, prior: Option<&Slot>, parked: bool) -> Result<()> {
        let journal = self.journal(new, prior)?;
        let actual = self.link()?;
        let record = self.record(new);
        let present = record.present()?;
        // Older helpers left no marker. Their interrupted upgrade can be
        // recovered from two complete receipts and exact, complete entries.
        // A lone old staging directory never authorizes removing entries.
        check(
            journal.is_some() || prior.is_some() || (!present && actual.is_none()),
            Code::Recovery,
        )?;
        let original = journal.unwrap_or(Original {
            menu: actual.is_some(),
            record: present,
        });
        let old_link = prior.filter(|_| original.menu).map(|old| old.menu.as_str());
        let new_link = actual.as_deref() == Some(&new.menu);
        check(new_link || actual.as_deref() == old_link, Code::Recovery)?;

        let old_record = prior
            .filter(|_| original.record)
            .map(|old| self.record(old));
        let matches_old = match &old_record {
            Some(old) => old.owned(false)?,
            None => false,
        };
        let partial = journal.is_some() && !original.record && new_link;
        check(
            if present {
                matches_old || ((original.record || partial) && record.owned(partial)?)
            } else {
                !original.record
            },
            Code::Recovery,
        )?;

        let interrupted_copy = match journal {
            Some(_) if !parked => Some(new.menu.as_str()),
            Some(_) if new_link => old_link,
            _ => None,
        };
        self.discard_temp(interrupted_copy)?;
        // Keep the incoming receipt available until BOTH external entries
        // are restored. Every rename and restoration below is restartable.
        if !parked {
            fs::rename(&self.root, &self.pending)?;
            checkpoint("rollback-parked");
        }
        if exists(&self.previous)? {
            fs::rename(&self.previous, &self.root)?;
        }
        checkpoint("rollback-files");
        // A partial record is accepted only after the new shortcut is
        // present. Keep that precondition true through a second interruption.
        if let Some(old) = old_record {
            if !matches_old {
                old.write(Some(&record))?;
            }
        } else if present {
            record.remove(partial)?;
        }
        checkpoint("rollback-record");
        if actual.as_deref() != old_link {
            match old_link {
                Some(expected) => {
                    self.replace_link(expected, Some(&new.menu), "rollback-menu-ready")?
                }
                None => {
                    check(self.link()? == actual, Code::Recovery)?;
                    fs::remove_file(&self.menu)?;
                }
            }
        }
        checkpoint("rollback-menu");
        check(self.original(prior)? == original, Code::Recovery)?;
        self.finish(new, prior, journal)?;
        checkpoint("rollback-cleanup");
        erase(&self.pending)
    }

    fn finalize(&self, new: &Slot, prior: Option<&Slot>, journal: Option<Original>) -> Result<()> {
        check(self.complete(new)?, Code::Registry)?;
        self.discard_temp(journal.map(|_| new.menu.as_str()))?;
        self.finish(new, prior, journal)?;
        checkpoint("commit-cleanup");
        if prior.is_some() {
            erase(&self.previous)?;
        }
        Ok(())
    }

    fn recover(&self, force_rollback: bool) -> Result<Recovered> {
        let backup = inspect(&self.previous, false)?;
        let staged = inspect(&self.pending, false)?;
        let marked = exists(&self.transaction)?;
        if backup.is_none() && staged.is_none() && !marked {
            return Ok(Recovered::Ready);
        }
        let live = inspect(&self.root, false)?;
        if let Some(new) = staged {
            check(backup.is_none() || live.is_none(), Code::Recovery)?;
            let prior = backup.or(live);
            self.rollback(&new, prior.as_ref(), true)?;
            if marked && prior.is_none() {
                return Ok(Recovered::RemovedFresh(new));
            }
            return Ok(Recovered::Ready);
        }
        if let Some(new) = live {
            let prior = backup.as_ref();
            if !force_rollback && self.complete(&new)? {
                self.finalize(&new, prior, self.journal(&new, prior)?)?;
                return Ok(Recovered::Ready);
            }
            self.rollback(&new, prior, false)?;
            return Ok(if prior.is_none() {
                Recovered::RemovedFresh(new)
            } else {
                Recovered::Ready
            });
        }
        // Legacy helper interrupted after parking the old root; no live
        // or staged copy remains. Require intact prior entries if present.
        check(!marked && backup.is_some(), Code::Recovery)?;
        self.original(backup.as_ref())?;
        fs::rename(&self.previous, &self.root)?;
        Ok(Recovered::Ready)
    }

    fn install(&self, source: &Path) -> Result<()> {
        self.recover(false).map_err(|_| Code::Recovery)?;
        let prior = inspect(&self.root, false)?;
        let prior = prior.as_ref();
        let original = self.original(prior)?;
        checkpoint("recovered");
        let new = stage(source, &self.pending)?;
        checkpoint("staged");
        self.begin(&new, prior, original)?;
        checkpoint("prepared");
        let commit = (|| {
            if prior.is_some() {
                fs::rename(&self.root, &self.previous).map_err(|_| Code::Busy)?;
                checkpoint("prior-parked");
            }
            fs::rename(&self.pending, &self.root)?;
            checkpoint("new-visible");
            let _held = guard(&self.root, false)?;
            check(self.original(prior)? == original, Code::Ownership)?;
            let old_link = prior.filter(|_| original.menu).map(|old| old.menu.as_str());
            self.replace_link(&new.menu, old_link, "menu-ready")?;
            checkpoint("menu");
            let prior_record = prior
                .filter(|_| original.record)
                .map(|old| self.record(old));
            self.record(&new).write(prior_record.as_ref())?;
            checkpoint("registration");
            #[cfg(test)]
            if env::var("NEKO_PACKAGE_BREAK").is_ok_and(|v| v.starts_with("rollback-")) {
                return Err(Code::Registry);
            }
            check(self.complete(&new)?, Code::Registry)
        })();
        if let Err(reason) = commit {
            self.recover(true).map_err(|_| Code::Recovery)?;
            return Err(reason);
        }
        self.finalize(&new, prior, Some(original))
            .map_err(|_| Code::Recovery)
    }

    fn uninstall(&self) -> Result<()> {
        if let Recovered::RemovedFresh(removed) = self.recover(false).map_err(|_| Code::Recovery)? {
            // Rollback itself removed this interrupted first installation.
            check(
                removed.version == VERSION && removed.exact_payload,
                Code::Ownership,
            )?;
            return registry::clear_startup(&self.root);
        }
        let Some(current) = inspect(&self.root, true)? else {
            return Err(Code::Ownership);
        };
        check(
            current.version == VERSION && current.exact_payload,
            Code::Ownership,
        )?;
        let _held = guard(&self.root, false)?;
        if self.link()?.as_deref() == Some(&current.menu) {
            fs::remove_file(&self.menu)?;
        }
        registry::clear_startup(&self.root)?;
        self.record(&current).remove(false)?;
        drop(_held);
        erase(&self.root)
    }
}

fn run() -> Result<()> {
    let mut args = env::args_os().skip(1);
    let mode = args.next().ok_or(Code::Location)?;
    let requested = PathBuf::from(args.next().ok_or(Code::Location)?);
    check(args.next().is_none(), Code::Location)?;
    let install = mode == "install";
    check(install || mode == "uninstall", Code::Location)?;
    let _setup = Mutex::acquire(r"Local\NekoNextSetup-v2", 0)?;
    // The running client releases this lock during coordinated update exit.
    let _app = Mutex::acquire(r"Local\NekoDesktopNext-v2", 6000)?;
    let paths = Layout::new()?;
    check(requested == paths.root, Code::Location)?;
    let _programs = guard(paths.root.parent().ok_or(Code::Location)?, install)?;
    let _menu = guard(paths.menu.parent().ok_or(Code::Location)?, install)?;
    if install {
        let binary = env::current_exe()?;
        let source = binary.parent().ok_or(Code::Location)?;
        let _source = guard(source, false)?;
        paths.install(source)
    } else {
        paths.uninstall()
    }
}

fn main() {
    #[cfg(test)]
    if !env::var("NEKO_DISPOSABLE_PACKAGE").is_ok_and(|id| {
        id.starts_with("neko-package-")
            && fs::read_to_string(r"C:\neko-private-package-test").is_ok_and(|text| text == id)
    }) {
        std::process::exit(84);
    }
    if let Err(code) = run() {
        std::process::exit(code as i32);
    }
}
