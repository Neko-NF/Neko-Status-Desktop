//! Deterministic session transitions. Only an acknowledged upload can advance
//! last_ack. We retain the attempted *categories*, never a payload to resend.
use crate::{
    model::*,
    store::{Profile, Readout},
};
use std::collections::VecDeque;
use zeroize::Zeroizing;

/// A civil timestamp is meaningful in the UI. A monotonic timestamp prevents
/// extending consent by changing the system clock. Sample both at each boundary.
#[derive(Clone, Copy)]
pub(crate) struct Moment {
    pub wall: u64,
    pub mono: u64,
}

pub(crate) struct Session {
    pub state: Snapshot,
    pub profile: Profile,
    pub auth: Option<Auth>,
    // An earlier view can only narrow this exact grant. Theme/interval
    // edits and partial revocations can advance context before UI repaint.
    pub granted_at: Option<u64>,
    next: Option<u64>,
    deadline: Option<u64>,
    attempts: u8,
    serial: u64,
    limits: VecDeque<(String, u64)>,
}

impl Session {
    pub fn new(
        runtime: Runtime,
        device: String,
        can_save: bool,
        startup: Result<bool, StartupProblem>,
        previous: Previous,
        initial: Readout,
    ) -> Self {
        let Readout {
            profile,
            legacy,
            prior_features,
            warning,
            storage_blocked,
            locked,
        } = initial;
        let auth = profile.key.as_ref().map(|key| Auth {
            endpoint: profile.endpoint.clone(),
            key: key.clone(),
        });
        let state = Snapshot {
            protocol: 1,
            revision: 0,
            context: 0,
            now: 0,
            version: VERSION.into(),
            runtime,
            windows: cfg!(windows),
            session_monitor_unavailable: false,
            tray_unavailable: false,
            isolated: crate::platform::test_profile(),
            device,
            previous,
            prefs: profile.prefs,
            startup: startup == Ok(true),
            startup_problem: startup.err(),
            legacy,
            prior_features,
            storage_warning: warning,
            storage_blocked,
            locked_credential: locked,
            paired: auth.is_some(),
            saved: auth.is_some() || locked,
            can_save,
            connecting: false,
            endpoint: profile.endpoint.clone(),
            stage: if auth.is_some() {
                Stage::Ready
            } else {
                Stage::Local
            },
            scope: Scope {
                excluded: profile.excluded.clone(),
                ..Scope::default()
            },
            until: None,
            next_at: None,
            last_ack: None,
            prior_ack: false,
            before_report: false,
            issue: None,
            receipts: Vec::with_capacity(RECEIPTS),
            samples: Vec::with_capacity(HISTORY),
            update: Update::default(),
        };
        Self {
            state,
            profile,
            auth,
            granted_at: None,
            next: None,
            deadline: None,
            attempts: 0,
            serial: 0,
            limits: VecDeque::new(),
        }
    }

    pub fn snapshot(&self, time: Moment) -> Snapshot {
        let mut view = self.state.clone();
        view.now = time.wall;
        let projected = |t: u64| time.wall.saturating_add(t.saturating_sub(time.mono));
        view.next_at = self.next.map(projected);
        if let (Some(max), Some(deadline)) = (view.until, self.deadline) {
            view.until = Some(max.min(projected(deadline)));
        }
        view
    }

    pub fn sample(&mut self, sample: Sample) {
        if self.state.samples.len() == HISTORY {
            self.state.samples.remove(0);
        }
        self.state.samples.push(sample);
    }

    pub fn set_startup(&mut self, reading: Result<bool, StartupProblem>) {
        self.state.startup = reading == Ok(true);
        self.state.startup_problem = reading.err();
    }

    pub fn set_profile(&mut self, profile: Profile) {
        self.state.prefs = profile.prefs;
        self.state.storage_warning = false;
        self.state.scope.excluded.clone_from(&profile.excluded);
        self.profile = profile;
    }

    pub fn paired(&mut self, endpoint: String, key: Zeroizing<String>, remember: bool) {
        self.granted_at = None;
        self.auth = Some(Auth {
            key,
            endpoint: endpoint.clone(),
        });
        self.attempts = 0;
        let s = &mut self.state;
        s.endpoint = endpoint;
        s.paired = true;
        s.saved = remember;
        s.stage = Stage::Ready;
        s.issue = None;
        s.last_ack = None;
        s.prior_ack = false;
        s.before_report = false;
        s.receipts.clear();
        s.context += 1;
    }

    pub fn forget_local(&mut self) {
        self.halt(Stage::Local);
        self.granted_at = None;
        self.auth = None;
        self.profile.key = None;
        self.state.paired = false;
        self.state.scope.screen = false;
        self.state.scope.title = false;
        self.state.receipts.clear();
        self.state.last_ack = None;
        self.state.prior_ack = false;
        self.state.before_report = false;
        self.state.locked_credential = self.state.saved;
    }

    pub fn delay(&self, time: Moment) -> u64 {
        let mut ms = u64::MAX;
        for t in [self.next, self.deadline].into_iter().flatten() {
            ms = ms.min(t.saturating_sub(time.mono));
        }
        if let Some(stop) = self.state.until {
            ms = ms.min(stop.saturating_sub(time.wall));
        }
        ms
    }

    pub fn expire(&mut self, time: Moment) -> bool {
        if self.deadline.is_some_and(|end| end <= time.mono)
            || self.state.until.is_some_and(|end| end <= time.wall)
        {
            self.halt(Stage::Expired);
            true
        } else {
            false
        }
    }

    pub fn start(&mut self, scope: Scope, minutes: u16, time: Moment) {
        let span = u64::from(minutes) * 60_000;
        self.deadline = (span > 0).then(|| time.mono.saturating_add(span));
        self.state.until = (span > 0).then(|| time.wall.saturating_add(span));
        self.state.scope = scope;
        self.state.context += 1;
        self.granted_at = Some(self.state.context);
        self.state.prior_ack = self.state.last_ack.is_some();
        self.state.before_report = true;
        self.state.stage = Stage::Queued;
        self.state.issue = None;
        self.queue(0, time);
    }

    pub fn halt(&mut self, stage: Stage) {
        self.interrupt_pending();
        self.state.context += 1;
        self.state.stage = stage;
        self.state.issue = (stage == Stage::Denied).then_some(Issue::Denied);
        self.state.until = None;
        self.deadline = None;
        self.next = None;
    }

    pub fn check_previous(&mut self, previous: Previous) -> Result<(), Issue> {
        self.state.previous = previous;
        if previous != Previous::Clear {
            if self.state.stage.active() {
                self.halt(Stage::Paused);
            }
            self.state.issue = Some(Issue::Legacy);
            return Err(Issue::Legacy);
        }
        if self.state.issue == Some(Issue::Legacy) {
            self.state.issue = None;
        }
        Ok(())
    }

    fn limited_until(&self) -> u64 {
        self.limits
            .iter()
            .find(|(key, _)| key == &self.state.endpoint)
            .map_or(0, |v| v.1)
    }

    fn queue(&mut self, ms: u64, time: Moment) {
        let limit = self.limited_until();
        self.next = Some(limit.max(time.mono.saturating_add(ms)));
        if time.mono < limit {
            self.state.stage = Stage::Limited;
            self.state.issue = Some(Issue::Limited);
        }
    }

    pub fn regular(&mut self, time: Moment) {
        self.queue(u64::from(self.state.prefs.interval) * 1000, time);
    }

    pub fn retry(&mut self, time: Moment) -> Result<(), Issue> {
        if time.mono < self.limited_until() {
            return Err(Issue::Limited);
        }
        if self.state.stage != Stage::Waiting {
            return Err(Issue::Busy);
        }
        self.state.stage = Stage::Queued;
        self.queue(0, time);
        Ok(())
    }

    pub fn due(&self, time: Moment) -> bool {
        self.next.is_some_and(|t| t <= time.mono) && self.state.stage.active()
    }

    pub fn begin_attempt(&mut self) {
        self.next = None;
        self.state.stage = Stage::Sending;
        self.state.before_report = true;
    }

    pub fn retrying(&self) -> bool {
        self.attempts > 0
    }

    pub fn pending(&mut self, selection: Selection, time: Moment) {
        self.serial += 1;
        let r = Receipt {
            id: self.serial,
            at: time.wall,
            acknowledged_at: None,
            outcome: Outcome::Pending,
            title: selection.title,
            screen: selection.screen,
            image_result: if selection.screen == Frame::Mosaic {
                ImageResult::Unknown
            } else {
                ImageResult::None
            },
        };
        if self.state.receipts.len() == RECEIPTS {
            self.state.receipts.pop();
        }
        self.state.before_report = false;
        self.state.receipts.insert(0, r);
    }

    fn active_receipt(&mut self) -> Option<&mut Receipt> {
        self.state
            .receipts
            .first_mut()
            .filter(|r| r.outcome == Outcome::Pending)
    }

    fn interrupt_pending(&mut self) {
        if let Some(r) = self.active_receipt() {
            r.outcome = Outcome::Unknown;
        }
    }

    /// The host has already dropped the IO future. The first new report
    /// skips all optional content and can never reuse a cancelled image.
    pub fn interrupted(&mut self, time: Moment) {
        if self.state.stage != Stage::Sending {
            return;
        }
        self.interrupt_pending();
        self.attempts = self.attempts.max(1);
        self.state.stage = Stage::Queued;
        self.regular(time);
    }

    pub fn success(&mut self, result: ImageResult, time: Moment) {
        let Some(r) = self.active_receipt() else {
            return;
        };
        r.outcome = Outcome::Confirmed;
        r.acknowledged_at = Some(time.wall);
        r.image_result = result;
        self.state.last_ack = Some(time.wall);
        self.state.prior_ack = false;
        self.state.stage = Stage::Confirmed;
        self.state.issue = None;
        self.attempts = 0;
        self.regular(time);
    }

    pub fn failure(&mut self, fault: Fault, time: Moment, jitter_permille: u16) {
        if let Some(r) = self.active_receipt() {
            r.outcome = if matches!(fault.issue, Issue::Denied | Issue::Limited) {
                Outcome::Rejected
            } else {
                Outcome::Unknown
            };
        }
        if fault.issue == Issue::Denied {
            self.halt(Stage::Denied);
            return;
        }
        self.state.stage = Stage::Waiting;
        self.state.issue = Some(fault.issue);
        if fault.issue == Issue::Limited || fault.retry_seconds.is_some() {
            let secs = fault.retry_seconds.unwrap_or(60).clamp(1, 86_400);
            self.limits
                .retain(|(key, until)| key != &self.state.endpoint && *until > time.mono);
            if self.limits.len() >= 16 {
                self.limits.pop_front();
            }
            self.limits.push_back((
                self.state.endpoint.clone(),
                time.mono.saturating_add(secs * 1000),
            ));
        }
        let base = 5000u64 << self.attempts.min(6);
        self.attempts = self.attempts.saturating_add(1);
        let wait = base * u64::from(jitter_permille.clamp(900, 1100)) / 1000;
        self.queue(wait.min(300_000), time);
    }
}

#[cfg(test)]
mod tests;
