//! Discover one complete legacy profile. Only display preferences and
//! case-insensitive exclusions may cross into the new one.
use super::{Profile, files, structure};
use crate::{
    model::{INTERVALS, Issue, Legacy, MigrationReview, MigrationSource, PriorFeature, Theme},
    validate::valid_rule,
};
use serde::de::{Deserialize, Deserializer, IgnoredAny, MapAccess, Visitor};
use serde_json::Value;
use std::{
    collections::HashSet,
    fmt,
    path::{Path, PathBuf},
};
use zeroize::{Zeroize, Zeroizing};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Stamp {
    Missing,
    Unreadable,
    Data(files::Revision),
}

// Only a comparison record of the inspected prefix of the search order.
// A newly repaired primary must invalidate a review of its old backup.
#[derive(Default, PartialEq, Eq)]
pub(super) struct Inspected(Vec<(PathBuf, Stamp)>);

fn inspect(path: &Path) -> (Stamp, Option<Zeroizing<Vec<u8>>>) {
    match files::read(path, files::MAX_LEGACY) {
        Ok(None) => (Stamp::Missing, None),
        Ok(Some(bytes)) => (Stamp::Data(files::revision(&bytes)), Some(bytes)),
        Err(_) => (Stamp::Unreadable, None),
    }
}

impl Inspected {
    pub(super) fn check(&self) -> Result<(), Issue> {
        if self.0.iter().all(|(path, stamp)| inspect(path).0 == *stamp) {
            Ok(())
        } else {
            Err(Issue::Stale)
        }
    }
}

pub(super) struct Scan {
    pub legacy: Legacy,
    pub prior_features: Vec<PriorFeature>,
    pub inspected: Inspected,
    source: MigrationSource,
    theme: Option<Theme>,
    interval: Option<u16>,
    excluded: Vec<String>,
}

impl Scan {
    fn damaged(mut self) -> Self {
        self.source = MigrationSource::Damaged;
        self.legacy = Legacy::Damaged;
        self
    }

    pub(super) fn review(&self, profile: &Profile, review_id: String) -> MigrationReview {
        let present: HashSet<_> = profile.excluded.iter().map(|v| v.to_lowercase()).collect();
        MigrationReview {
            review_id,
            source: if profile.migration == Some(Legacy::Imported) {
                MigrationSource::Imported
            } else {
                self.source
            },
            theme: self.theme.unwrap_or(profile.prefs.theme),
            interval: self.interval.unwrap_or(profile.prefs.interval),
            added: self
                .excluded
                .iter()
                .filter(|v| !present.contains(&v.to_lowercase()))
                .cloned()
                .collect(),
            prior_features: self.prior_features.clone(),
        }
    }
}

fn add_rule(rules: &mut Vec<String>, rule: &str) -> Result<(), Issue> {
    if !valid_rule(rule) {
        return Err(Issue::Legacy);
    }
    let folded = rule.to_lowercase();
    if !rules.iter().any(|name| name.to_lowercase() == folded) {
        if rules.len() >= 64 {
            return Err(Issue::Legacy);
        }
        rules.push(rule.to_owned());
    }
    Ok(())
}

fn rules(value: Value) -> Result<Vec<String>, Issue> {
    let mut result = Vec::new();
    for item in value.as_array().ok_or(Issue::Legacy)? {
        add_rule(&mut result, item.as_str().ok_or(Issue::Legacy)?)?;
    }
    Ok(result)
}

const FEATURES: [PriorFeature; 6] = [
    PriorFeature::Activity,
    PriorFeature::Screen,
    PriorFeature::Stream,
    PriorFeature::Diagnostics,
    PriorFeature::Lab,
    PriorFeature::Automatic,
];

#[derive(Default)]
struct Fields {
    recognized: bool,
    theme: Option<Theme>,
    interval: Option<u16>,
    excluded: Option<Result<Vec<String>, Issue>>,
    enabled: [bool; FEATURES.len()],
}

// Old _secure and streamConfig objects can contain several credentials.
// Record a presence bit only, then wipe parsed string values before dropping.
fn stream(mut value: Value, pointer: &str) -> bool {
    fn wipe(value: &mut Value) {
        match value {
            Value::String(s) => s.zeroize(),
            Value::Array(a) => a.iter_mut().for_each(wipe),
            Value::Object(o) => o.values_mut().for_each(wipe),
            _ => {}
        }
    }
    let found = value
        .pointer(pointer)
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty());
    wipe(&mut value);
    found
}

impl<'de> Deserialize<'de> for Fields {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Inspect;
        impl<'de> Visitor<'de> for Inspect {
            type Value = Fields;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a legacy configuration object")
            }

            fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Fields, M::Error> {
                let mut old = Fields::default();
                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "themeMode" => {
                            old.theme = match map.next_value::<Value>()?.as_str() {
                                Some("auto" | "system") => Some(Theme::System),
                                Some("light") => Some(Theme::Light),
                                Some("dark") => Some(Theme::Dark),
                                _ => None,
                            };
                        }
                        "reportInterval" => {
                            let seconds = map.next_value::<Value>()?.as_f64();
                            old.interval = INTERVALS
                                .into_iter()
                                .find(|n| Some(f64::from(*n)) == seconds);
                        }
                        "privacyRules" => {
                            old.excluded = Some(rules(map.next_value()?));
                        }
                        "enableActivityFeature"
                        | "enableActivityPublishing"
                        | "enableActivitySnapshots"
                        | "enableActivityBackground" => {
                            old.enabled[0] |= map.next_value::<Value>()? == true
                        }
                        "enableScreenshot" => old.enabled[1] |= map.next_value::<Value>()? == true,
                        "enableExperimentalStreamEntry" => {
                            old.enabled[2] |= map.next_value::<Value>()? == true
                        }
                        "streamConfig" => old.enabled[2] |= stream(map.next_value()?, "/streamKey"),
                        "_secure" => {
                            old.enabled[2] |= stream(map.next_value()?, "/values/streamKey")
                        }
                        "diagnosticsImprovementEnabled" => {
                            old.enabled[3] |= map.next_value::<Value>()? == true
                        }
                        "enableExperimentalUiLabEntry" | "enableExperimentalCurveLoaders" => {
                            old.enabled[4] |= map.next_value::<Value>()? == true;
                        }
                        "uiAppearanceProfile" => {
                            old.enabled[4] |= map.next_value::<Value>()? == "quiet"
                        }
                        "enableAutoStart" | "enableAutoServiceStart" => {
                            old.enabled[5] |= map.next_value::<Value>()? == true
                        }
                        "serverMode" | "serverUrlLocal" | "serverUrlProd" | "deviceKey" => {
                            map.next_value::<IgnoredAny>()?;
                        }
                        _ => {
                            map.next_value::<IgnoredAny>()?;
                            continue;
                        }
                    }
                    old.recognized = true;
                }
                Ok(old)
            }
        }
        d.deserialize_map(Inspect)
    }
}

pub(super) fn scan(files: &[PathBuf]) -> Scan {
    let mut found = Scan {
        legacy: Legacy::None,
        prior_features: Vec::new(),
        source: MigrationSource::Missing,
        inspected: Inspected::default(),
        theme: None,
        interval: None,
        excluded: Vec::new(),
    };
    for (index, primary) in files.iter().enumerate() {
        for path in [primary, &files::backup(primary)] {
            // A read failure, oversize file or unknown encoding may conceal
            // newer exclusions. Only readable damage permits backup recovery.
            let (stamp, bytes) = inspect(path);
            found.inspected.0.push((path.clone(), stamp));
            let Some(bytes) = bytes else {
                if stamp == Stamp::Missing {
                    continue;
                }
                return found.damaged();
            };
            let data = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
            if std::str::from_utf8(data).is_err() {
                return found.damaged();
            }
            let parsed = match structure::inspect(data) {
                structure::Structure::Checked => serde_json::from_slice::<Fields>(data).ok(),
                structure::Structure::Damaged => None,
                structure::Structure::Ambiguous => return found.damaged(),
            };
            let Some(old) = parsed.filter(|f| f.recognized) else {
                found = found.damaged();
                continue;
            };
            found.prior_features = FEATURES
                .into_iter()
                .zip(old.enabled)
                .filter_map(|(feature, on)| on.then_some(feature))
                .collect();
            let Ok(excluded) = old.excluded.transpose() else {
                // An older backup can predate a rule. Never downgrade to it
                // or silently move on to another account after a bad list.
                return found.damaged();
            };
            found.excluded = excluded.unwrap_or_default();
            found.theme = old.theme;
            found.interval = old.interval;
            found.legacy = Legacy::Available;
            found.source = match (index == 0, path == primary) {
                (true, true) => MigrationSource::Primary,
                (true, false) => MigrationSource::Backup,
                (false, true) => MigrationSource::Other,
                (false, false) => MigrationSource::OtherBackup,
            };
            return found;
        }
    }
    found
}
