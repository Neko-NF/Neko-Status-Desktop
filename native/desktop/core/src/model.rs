//! Wire model shared with client/shared/model.ts. The window can read Snapshot,
//! never Auth, the machine fingerprint, the raw foreground item or a secret.
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const INTERVALS: [u16; 7] = [5, 10, 15, 30, 60, 120, 300];
pub const LIMITS: [u16; 4] = [0, 15, 30, 60];
pub const DEFAULT_ENDPOINT: &str = "https://nekostatus.koirin.com";
pub const SAMPLE_MS: u64 = 5_000;
pub const HISTORY: usize = 60;
pub const RECEIPTS: usize = 12;

macro_rules! vocabulary {
    ($($ty:ident { $($variant:ident),+ $(,)? })*) => {$(
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
        #[serde(rename_all = "camelCase")]
        pub enum $ty { $($variant),+ }
    )*};
}

vocabulary! {
    Theme { System, Light, Dark }
    Channel { Stable, Beta, Nightly }
    Runtime { Electron, Tauri, Native }
    Stage { Local, Ready, Queued, Sending, Confirmed, Waiting, Limited, Denied, Paused, Expired }
    Legacy { None, Available, Damaged, Imported, Dismissed }
    MigrationSource { Primary, Backup, Other, OtherBackup, Damaged, Missing, Imported }
    Previous { Clear, Running, Configured, Unknown }
    StartupProblem { Other, Unavailable }
    PriorFeature { Activity, Screen, Stream, Diagnostics, Lab, Automatic }
    Issue {
        Offline, Timeout, Unconfirmed, Denied, Limited, Invalid, Storage, Secret,
        Legacy, Unavailable, Busy, Stale, Integrity, Cancelled, SessionMonitor, Internal,
    }
    Frame { Off, Mosaic, Excluded, Unavailable, Retry, Locked }
    Title { Off, Shared, Excluded, Unavailable, Retry, Locked }
    ImageResult { None, Stored, Failed, Unknown }
    Outcome { Pending, Confirmed, Unknown, Rejected }
    Phase { Idle, Checking, Current, Manual, Available, Downloading, Verified, Failed }
    Example { Regular, Notes, Untitled, Private, Unavailable }
    Method { Login, Key }
    Item { Title, Screen, All }
    Page { Home, History, Preferences }
}

impl Stage {
    pub fn active(self) -> bool {
        matches!(
            self,
            Self::Queued | Self::Sending | Self::Confirmed | Self::Waiting | Self::Limited
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Fault {
    pub issue: Issue,
    pub retry_seconds: Option<u64>,
}
impl From<Issue> for Fault {
    fn from(issue: Issue) -> Self {
        Self {
            issue,
            retry_seconds: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Preferences {
    pub theme: Theme,
    pub reduced: bool,
    pub interval: u16,
    pub channel: Channel,
}
impl Default for Preferences {
    fn default() -> Self {
        Self {
            theme: Theme::System,
            reduced: false,
            interval: 10,
            channel: Channel::Stable,
        }
    }
}

#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Scope {
    pub title: bool,
    pub screen: bool,
    pub excluded: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Sample {
    pub at: u64,
    pub cpu: Option<f64>,
    pub used: Option<u64>,
    pub total: Option<u64>,
    pub ac: Option<bool>,
    pub battery: Option<u8>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Selection {
    pub title: Title,
    pub screen: Frame,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Receipt {
    pub id: u64,
    pub at: u64,
    pub title: Title,
    pub screen: Frame,
    pub outcome: Outcome,
    pub image_result: ImageResult,
    pub acknowledged_at: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Update {
    pub phase: Phase,
    pub version: Option<String>,
    pub issue: Option<Issue>,
    pub rollback: bool,
}
impl Default for Update {
    fn default() -> Self {
        Self {
            phase: Phase::Idle,
            version: None,
            issue: None,
            rollback: false,
        }
    }
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Snapshot {
    pub protocol: u8,
    pub revision: u64,
    pub context: u64,
    pub now: u64,
    pub version: String,
    pub runtime: Runtime,
    pub windows: bool,
    // Absent on existing snapshots and hosts without a registration failure.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub session_monitor_unavailable: bool,
    // Local window status only, never stored or sent to the service.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub tray_unavailable: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub isolated: bool,
    pub device: String,
    pub prefs: Preferences,
    pub startup: bool,
    // Presence of a problem means false cannot be treated as an empty slot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub startup_problem: Option<StartupProblem>,
    pub legacy: Legacy,
    pub previous: Previous,
    pub prior_features: Vec<PriorFeature>,
    pub storage_warning: bool,
    // The profile could not be read at startup. This is distinct from a
    // recoverable save error or a key unavailable under another account.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub storage_blocked: bool,
    pub locked_credential: bool,
    pub paired: bool,
    pub saved: bool,
    pub can_save: bool,
    pub connecting: bool,
    pub endpoint: String,
    pub stage: Stage,
    pub scope: Scope,
    pub until: Option<u64>,
    pub next_at: Option<u64>,
    // Retain the last trusted response for this pairing, even if the next
    // grant does not reach the service. It cannot prove the new grant.
    pub last_ack: Option<u64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub prior_ack: bool,
    // Validation can fail without handing a status body to transport.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub before_report: bool,
    pub issue: Option<Issue>,
    pub receipts: Vec<Receipt>,
    pub samples: Vec<Sample>,
    pub update: Update,
}

// Local, one-shot reply. Never included in snapshots or saved on disk.
#[derive(Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MigrationReview {
    pub review_id: String,
    pub source: MigrationSource,
    pub theme: Theme,
    pub interval: u16,
    pub added: Vec<String>,
    pub prior_features: Vec<PriorFeature>,
}

#[derive(Clone, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Reply {
    pub state: Snapshot,
    pub issue: Option<Issue>,
    pub preview: Option<Selection>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub migration: Option<MigrationReview>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Place {
    pub page: Page,
    pub scroll: u32,
}

// Command never implements Debug or Serialize. Parse via validate::parse so
// that numeric bounds, URL and per-method invariants are checked as well.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PairCommand {
    pub endpoint: String,
    pub method: Method,
    pub user: String,
    pub secret: Zeroizing<String>,
    pub remember: bool,
    pub context: u64,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Command {
    // Struct variants force serde to reject unexpected fields on empty commands.
    Read {},
    Recheck {},
    Pause {},
    Retry {},
    Cancel {},
    Hide {},
    Exit {},
    CheckUpdate {},
    Download {},
    Install {},
    Rollback {},
    Pair(PairCommand),
    AcceptPair {
        context: u64,
    },
    CancelPair {
        context: u64,
    },
    Start {
        scope: Scope,
        minutes: u16,
        context: u64,
    },
    Preview {
        scope: Scope,
        example: Example,
    },
    Rules {
        excluded: Vec<String>,
        context: u64,
    },
    Withdraw {
        item: Item,
        context: u64,
    },
    Forget {
        context: u64,
    },
    Settings {
        prefs: Preferences,
        context: u64,
    },
    Startup {
        enabled: bool,
    },
    ReviewMigration {
        context: u64,
    },
    Migrate {
        apply: bool,
        #[serde(rename = "reviewId")]
        review_id: String,
        context: u64,
    },
}

impl Command {
    pub fn context(&self) -> Option<u64> {
        match self {
            Self::Pair(p) => Some(p.context),
            Self::AcceptPair { context }
            | Self::CancelPair { context }
            | Self::Start { context, .. }
            | Self::Rules { context, .. }
            | Self::Withdraw { context, .. }
            | Self::Forget { context }
            | Self::Settings { context, .. }
            | Self::ReviewMigration { context }
            | Self::Migrate { context, .. } => Some(*context),
            _ => None,
        }
    }
}

#[derive(Clone)]
pub struct Auth {
    pub endpoint: String,
    pub key: Zeroizing<String>,
}

#[derive(Clone)]
pub struct Identity {
    pub device: String,
    pub fingerprint: String,
    pub session: String,
}

#[derive(Clone, Copy, Default)]
pub struct Power {
    pub ac: Option<bool>,
    pub battery: Option<u8>,
    pub away: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ExitSource {
    Tray,
    WindowClose,
}
