//! Preflight -> fresh capture -> one POST. There is deliberately no spool.
use super::actor::{Actor, Task};
use crate::{
    model::*,
    platform::{self, Desktop},
    privacy::{self, Capture, Collection, Foreground, Thumbnail},
    protocol::ReportReceipt,
    session::Moment,
};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use uuid::Uuid;

pub(super) enum Report {
    Authorized,
    Captured(Collection, Power),
    Received(ReportReceipt),
}

pub(super) type Progress = Result<Report, Fault>;

/// A blocking GDI call cannot be preempted, so cancel before each subsequent
/// system read, drop the worker result and never queue it for the next report.
struct Guarded(Arc<AtomicBool>);
struct CancelOnDrop(Arc<AtomicBool>);
impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Release);
    }
}

impl Capture for Guarded {
    fn locked(&self) -> bool {
        self.0.load(Ordering::Acquire) || Desktop.locked()
    }
    fn foreground(&self, scope: &Scope, first: Option<&Foreground>) -> Option<Foreground> {
        if self.locked() {
            None
        } else {
            Desktop.foreground(scope, first)
        }
    }
    fn thumbnail(&self) -> Result<Thumbnail, Issue> {
        if self.locked() {
            Err(Issue::Unavailable)
        } else {
            Desktop.thumbnail()
        }
    }
}

fn gather(scope: Scope, retry: bool, locked: bool) -> Task<Progress> {
    Box::pin(async move {
        let expensive = scope.screen && !retry && !locked;
        let read = move |source: &dyn Capture| {
            let item = privacy::collect(&scope, source, retry);
            let (ac, battery) = platform::power();
            let away = locked || platform::away();
            Report::Captured(item, Power { ac, battery, away })
        };
        // Only a fresh, authorized screen capture needs the blocking pool.
        if !expensive {
            return Ok(read(&Guarded(Arc::new(AtomicBool::new(locked)))));
        }
        let abort = CancelOnDrop(Arc::new(AtomicBool::new(locked)));
        let worker = Guarded(abort.0.clone());
        let result = tokio::task::spawn_blocking(move || read(&worker)).await;
        drop(abort);
        result.map_err(|_| Issue::Unavailable.into())
    })
}

fn jitter() -> u16 {
    let bytes = Uuid::new_v4();
    u16::from_le_bytes([bytes.as_bytes()[0], bytes.as_bytes()[1]]) % 201 + 900
}

impl Actor<'_> {
    pub(super) fn stop_report(&mut self, time: Moment) {
        if self.report.take().is_some() {
            self.session.interrupted(time);
        }
    }

    pub(super) fn launch_report(&mut self, time: Moment) {
        if self.session.check_previous(platform::previous()).is_err() {
            return;
        }
        let Some(auth) = self.session.auth.clone() else {
            self.session.halt(Stage::Denied);
            return;
        };
        self.session.begin_attempt();
        let Ok(api) = self.api.clone() else {
            self.session
                .failure(Issue::Unavailable.into(), time, jitter());
            return;
        };
        self.report = Some(Box::pin(async move {
            api.authorize(&auth).await?;
            Ok(Report::Authorized)
        }));
    }

    pub(super) fn advance(&mut self, result: Progress, time: Moment) {
        self.report = None;
        if self.session.expire(time) || self.session.state.stage != Stage::Sending {
            return;
        }
        match result {
            Ok(Report::Authorized) => {
                if self.session.check_previous(platform::previous()).is_ok()
                    && !self.session.expire(self.now())
                {
                    self.report = Some(gather(
                        self.session.state.scope.clone(),
                        self.session.retrying(),
                        self.power.locked,
                    ));
                }
            }
            Ok(Report::Captured(item, power)) => {
                // Re-check just before dispatch, including after a failed or
                // rejected capture. A legacy writer may have appeared meanwhile.
                if self.session.check_previous(platform::previous()).is_err() {
                    return;
                }
                let now = self.now();
                if self.session.expire(now) {
                    return;
                }
                let (Some(auth), Ok(api)) = (self.session.auth.clone(), self.api.clone()) else {
                    self.session.halt(Stage::Denied);
                    return;
                };
                if (item.app.is_some() || item.png.is_some())
                    && (self.power.locked || platform::locked())
                {
                    self.session.interrupted(now);
                    return;
                }
                self.session.pending(item.selection, now);
                self.report = Some(Box::pin(async move {
                    api.submit(&auth, &item, power).await.map(Report::Received)
                }));
            }
            Ok(Report::Received(ReportReceipt::Confirmed(image))) => {
                self.session.success(image, time)
            }
            // Halt interrupts the pending receipt, preserving unknown delivery
            // and the last trustworthy acknowledgment without retrying.
            Ok(Report::Received(ReportReceipt::Takeover)) => self.session.halt(Stage::Denied),
            Err(fault) => self.session.failure(fault, time, jitter()),
        }
    }
}
