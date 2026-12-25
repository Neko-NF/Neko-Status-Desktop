//! Only asset names generated for this product can become executable paths.
use std::collections::BTreeMap;

use chrono::NaiveDate;
use serde_json::Value;

use super::{Channel, Issue, Product, require};

const DOWNLOADS: &str = "https://github.com/Neko-NF/Neko-Status-Desktop/releases/download";
const MAX_PACKAGE: u64 = 512 * 1024 * 1024;

#[derive(Clone)]
pub(super) struct Artifact {
    pub version: String,
    pub size: u64,
    pub digest: String,
}

impl Product {
    pub(super) fn filename(self, version: &str) -> String {
        format!("NekoNext-{}-{version}-win-x64.exe", self.label())
    }

    pub(super) fn url(self, version: &str) -> String {
        format!("{DOWNLOADS}/v{version}/{}", self.filename(version))
    }
}

#[derive(Ord, PartialOrd, Eq, PartialEq)]
enum Track {
    Alpha(u32),
    Nightly(NaiveDate),
    Beta(u32),
    Stable,
}

#[derive(Ord, PartialOrd, Eq, PartialEq)]
struct Rank(u16, u16, u16, Track);

fn decimal(part: &str, limit: usize) -> bool {
    !part.is_empty()
        && part.len() <= limit
        && (part == "0" || !part.starts_with('0'))
        && part.bytes().all(|b| b.is_ascii_digit())
}

fn rank(version: &str, local: bool) -> Option<Rank> {
    let (core, track) = if let Some((core, suffix)) = version.split_once('-') {
        let (name, number) = suffix.split_once('.')?;
        if !decimal(number, 8) || number == "0" {
            return None;
        }
        let track = match name {
            "alpha" if local => Track::Alpha(number.parse().ok()?),
            "nightly" if number.len() == 8 => {
                Track::Nightly(NaiveDate::parse_from_str(number, "%Y%m%d").ok()?)
            }
            "beta" => Track::Beta(number.parse().ok()?),
            _ => return None,
        };
        (core, track)
    } else {
        (version, Track::Stable)
    };
    let mut parts = core.split('.');
    let mut parse = || {
        let part = parts.next()?;
        decimal(part, 5).then(|| part.parse::<u16>().ok()).flatten()
    };
    let order = Rank(parse()?, parse()?, parse()?, track);
    parts.next().is_none().then_some(order)
}

pub(super) struct Catalog {
    pub next: Option<Artifact>,
    pub previous: Option<Artifact>,
    pub current: Option<Artifact>,
}

struct Candidate<'a> {
    version: &'a str,
    asset: &'a Value,
    duplicate: bool,
    url: String,
}

impl Candidate<'_> {
    fn artifact(&self) -> Result<Artifact, Issue> {
        let item = self.asset;
        require(!self.duplicate && item["state"] == "uploaded")?;
        require(item["browser_download_url"] == self.url)?;
        let size = item["size"].as_u64().ok_or(Issue::Integrity)?;
        require((1..=MAX_PACKAGE).contains(&size))?;
        let digest = item["digest"]
            .as_str()
            .and_then(|s| s.strip_prefix("sha256:"))
            .ok_or(Issue::Integrity)?;
        require(
            digest.len() == 64
                && digest
                    .bytes()
                    .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')),
        )?;
        Ok(Artifact {
            version: self.version.into(),
            size,
            digest: digest.into(),
        })
    }
}

enum Package {
    Installer,
    Portable,
}

// A manual check returns only a version label, never an installer or rollback plan.
pub(super) fn portable_version(
    data: &Value,
    product: Product,
    channel: Channel,
    version: &str,
) -> Result<Option<String>, Issue> {
    let list = select_for(data, product, channel, version, Package::Portable)?;
    Ok(list.next.map(|asset| asset.version))
}

pub(super) fn select(
    data: &Value,
    product: Product,
    channel: Channel,
    version: &str,
) -> Result<Catalog, Issue> {
    select_for(data, product, channel, version, Package::Installer)
}

fn select_for(
    data: &Value,
    product: Product,
    channel: Channel,
    version: &str,
    format: Package,
) -> Result<Catalog, Issue> {
    let current = rank(version, true).ok_or(Issue::Integrity)?;
    let releases = data.as_array().ok_or(Issue::Integrity)?;
    require(releases.len() <= 30)?;
    let mut candidates = BTreeMap::new();
    for release in releases {
        let Some(tag) = release["tag_name"]
            .as_str()
            .and_then(|s| s.strip_prefix('v'))
        else {
            continue;
        };
        if release["draft"] != false || release["prerelease"] != tag.contains('-') {
            continue;
        }
        let Some(order) = rank(tag, false) else {
            continue;
        };
        let eligible = match channel {
            Channel::Stable => matches!(order.3, Track::Stable),
            Channel::Beta => matches!(order.3, Track::Stable | Track::Beta(_)),
            Channel::Nightly => true,
        };
        if !eligible {
            continue;
        }
        let Some(assets) = release["assets"].as_array() else {
            continue;
        };
        let expected = match format {
            Package::Installer => product.filename(tag),
            Package::Portable => format!("NekoNext-{}-{tag}-win-x64.zip", product.label()),
        };
        let mut matches = assets.iter().filter(|a| a["name"] == expected);
        if let Some(asset) = matches.next() {
            let candidate = Candidate {
                version: tag,
                asset,
                duplicate: matches.next().is_some(),
                url: format!("{DOWNLOADS}/v{tag}/{expected}"),
            };
            require(candidates.insert(order, candidate).is_none())?;
        }
    }
    // A broken newest release must not silently select a different version.
    // A broken older entry only removes the rollback offer.
    let next = candidates
        .last_key_value()
        .filter(|(r, _)| *r > &current)
        .map(|(_, item)| item.artifact())
        .transpose()?;
    let current_asset = candidates
        .get(&current)
        .and_then(|item| item.artifact().ok());
    let previous = candidates
        .range(..current)
        .next_back()
        .and_then(|(_, item)| item.artifact().ok());
    Ok(Catalog {
        next,
        current: current_asset,
        previous,
    })
}
