//! Discover one complete legacy profile. Only display preferences and
//! case-insensitive exclusions may cross into the new one.
use super::{Profile, files, structure};
use crate::{
    model::{INTERVALS, Issue, Legacy, PriorFeature, Theme},
    validate::valid_rule,
};
use serde::de::{Deserialize, Deserializer, IgnoredAny, MapAccess, Visitor};
use serde_json::Value;
use std::{fmt, path::PathBuf};
use zeroize::Zeroize;

pub(super) struct Scan {
    pub legacy: Legacy,
    pub prior_features: Vec<PriorFeature>,
    pub warning: bool,
    theme: Option<Theme>,
    interval: Option<u16>,
    excluded: Vec<String>,
}

impl Scan {
    pub(super) fn apply(self, profile: &mut Profile) -> Result<(), Issue> {
        if self.legacy != Legacy::Available {
            return Err(Issue::Legacy);
        }
        for rule in self.excluded {
            add_rule(&mut profile.excluded, &rule)?;
        }
        if let Some(theme) = self.theme {
            profile.prefs.theme = theme;
        }
        if let Some(interval) = self.interval {
            profile.prefs.interval = interval;
        }
        Ok(())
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
        warning: false,
        theme: None,
        interval: None,
        excluded: Vec::new(),
    };
    for primary in files {
        for path in [primary, &files::backup(primary)] {
            let parsed = match files::read(path, files::MAX_LEGACY) {
                Ok(None) => continue,
                Ok(Some(bytes)) => {
                    let data = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
                    match structure::inspect(data) {
                        structure::Structure::Checked => {
                            serde_json::from_slice::<Fields>(data).ok()
                        }
                        structure::Structure::Damaged => None,
                        structure::Structure::Ambiguous => {
                            // A hidden exclusion must not be replaced with an
                            // older backup or a different account's settings.
                            found.warning = true;
                            found.legacy = Legacy::Damaged;
                            return found;
                        }
                    }
                }
                Err(_) => None,
            };
            let Some(old) = parsed.filter(|f| f.recognized) else {
                found.warning = true;
                found.legacy = Legacy::Damaged;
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
                found.legacy = Legacy::Damaged;
                found.warning = true;
                return found;
            };
            found.excluded = excluded.unwrap_or_default();
            found.theme = old.theme;
            found.interval = old.interval;
            found.legacy = Legacy::Available;
            found.warning |= path != primary;
            return found;
        }
    }
    found
}
