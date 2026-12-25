use super::{report::Progress, *};
use crate::{
    protocol::Protocol,
    session::{Moment, Session},
    store::Store,
    update::Updater,
};
use std::{
    future::{Future, pending},
    pin::Pin,
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use zeroize::Zeroizing;

pub(super) enum Payload {
    Preview(Selection),
    Migration(MigrationReview),
}

pub(super) type Task<T> = Pin<Box<dyn Future<Output = T>>>;
pub(super) struct Operation<T> {
    pub work: Task<T>,
    pub answer: Answer,
}
pub(super) struct Linked {
    pub origin: String,
    pub key: Zeroizing<String>,
    pub remember: bool,
}

// A successful preflight is not consent to save a key. Keep only the
// resulting device credential for one short, cancellable confirmation.
pub(super) struct Confirmation {
    pub link: Linked,
    deadline: Moment,
}

impl Confirmation {
    pub fn new(link: Linked, now: Moment) -> Self {
        Self {
            link,
            deadline: Moment {
                mono: now.mono.saturating_add(20_000),
                wall: now.wall.saturating_add(20_000),
            },
        }
    }

    pub fn remaining(&self, now: Moment) -> u64 {
        self.deadline
            .mono
            .saturating_sub(now.mono)
            .min(self.deadline.wall.saturating_sub(now.wall))
    }
}
type Paired = Result<Linked, Issue>;
type Updated = Result<(Updater, Update), Issue>;

pub(super) struct Actor<'a> {
    pub session: Session,
    pub store: Store,
    pub api: Result<Protocol, Issue>,
    pub power: Control,
    pub signals: watch::Receiver<Control>,
    // The inclusive context range separated solely by window dismissals.
    // This permits pending privacy reductions, never a new grant.
    pub dismissed: Option<(u64, u64)>,
    pub report: Option<Task<Progress>>,
    pub pairing: Option<Operation<Paired>>,
    pub confirmation: Option<Confirmation>,
    pub updating: Option<Operation<Updated>>,
    pub updater: Updater,
    pub handoff: bool,
    pub notify: &'a dyn Fn(Event),
    pub folder: PathBuf,
    start: Instant,
    sample_at: u64,
    sampler: platform::Sampler,
    state: watch::Sender<Arc<Snapshot>>,
}

async fn operation<T>(op: &mut Option<Operation<T>>) -> T {
    match op {
        Some(job) => job.work.as_mut().await,
        None => pending().await,
    }
}

async fn report(slot: &mut Option<Task<Progress>>) -> Progress {
    match slot {
        Some(f) => f.await,
        None => pending().await,
    }
}

fn wall() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

enum Wake {
    Control(Control),
    Request(Request),
    Deadline,
    Report(Progress),
    Paired(Paired),
    Updated(Updated),
    Disconnected,
}

pub(super) async fn run(
    runtime: Runtime,
    paths: Paths,
    started: blocking::SyncSender<Result<Client, Issue>>,
    notify: &dyn Fn(Event),
) -> bool {
    let start = Instant::now();
    let store = match Store::open(paths.folder.clone(), paths.legacy) {
        Ok(store) => store,
        Err(issue) => {
            let _ = started.send(Err(issue));
            return false;
        }
    };
    let identity = platform::identity();
    let mut session = Session::new(
        runtime,
        identity.device.clone(),
        store.can_save(),
        platform::startup_status(),
        platform::previous(),
        store.read(),
    );
    let mut sampler = platform::Sampler::default();
    let first = wall();
    let point = sampler.sample(first);
    marker(if point.cpu.is_some() && point.used.is_some() {
        b'S'
    } else {
        b's'
    });
    session.sample(point);
    let (state, watcher) = watch::channel(Arc::new(session.snapshot(Moment {
        wall: first,
        mono: 0,
    })));
    let (inbox, rx) = mpsc::channel(40);
    let (control, signals) = watch::channel(Control::default());
    let mut owner = Actor {
        api: Protocol::new(identity),
        store,
        start,
        notify,
        session,
        sample_at: SAMPLE_MS,
        sampler,
        state,
        power: Control::default(),
        signals,
        dismissed: None,
        report: None,
        pairing: None,
        confirmation: None,
        updating: None,
        updater: Updater::new(paths.folder.clone(), runtime),
        handoff: false,
        folder: paths.folder,
    };
    if started
        .send(Ok(Client {
            inbox,
            control,
            state: watcher,
        }))
        .is_err()
    {
        return false;
    }
    owner.listen(rx).await;
    marker(b'Q');
    true
}

impl Actor<'_> {
    pub fn now(&self) -> Moment {
        Moment {
            wall: wall(),
            mono: self.start.elapsed().as_millis() as u64,
        }
    }

    pub fn publish(&mut self) {
        self.session.state.revision += 1;
        let snapshot = Arc::new(self.session.snapshot(self.now()));
        self.state.send_replace(snapshot.clone());
        (self.notify)(Event::Changed(snapshot));
    }

    pub(super) fn respond(&self, answer: Answer, result: Result<Option<Payload>, Issue>) {
        let (issue, preview, migration) = match result {
            Err(error) => (Some(error), None, None),
            Ok(Some(Payload::Preview(selection))) => (None, Some(selection), None),
            Ok(Some(Payload::Migration(review))) => (None, None, Some(review)),
            Ok(None) => (None, None, None),
        };
        let reply = Reply {
            state: self.session.snapshot(self.now()),
            issue,
            preview,
            migration,
        };
        let _ = answer.send(reply);
    }

    pub fn expire(&mut self, now: Moment) -> bool {
        let expired = self
            .confirmation
            .as_ref()
            .is_some_and(|held| held.remaining(now) == 0);
        if expired {
            self.cancel_pair();
        }
        if self.session.expire(now) {
            self.report = None;
            true
        } else {
            expired
        }
    }

    pub(super) fn observe_monitor(&mut self, control: Control) {
        if !control.session_monitor_unavailable || self.session.state.session_monitor_unavailable {
            return;
        }
        // Registration runs before opening the first form. Also fence any
        // work already in flight if failure arrives during an operation.
        self.session.state.session_monitor_unavailable = true;
        self.cancel_pair();
        if self.session.state.stage.active() {
            self.report = None;
            self.session.halt(Stage::Paused);
        }
        if self.updating.is_some() {
            self.clear_update();
        }
    }

    fn tick(&mut self, now: Moment, allow_network: bool) {
        let mut changed = self.expire(now);
        if !self.power.asleep && self.sample_at <= now.mono {
            // Never replay missed ticks after suspend or a prolonged OS call.
            self.sample_at = now.mono.saturating_add(SAMPLE_MS);
            let point = self.sampler.sample(now.wall);
            marker(if point.cpu.is_some() && point.used.is_some() {
                b'S'
            } else {
                b's'
            });
            self.session.sample(point);
            changed = true;
        }
        if allow_network && self.report.is_none() && self.session.due(now) {
            self.launch_report(now);
            changed = true;
        }
        if changed {
            self.publish();
        }
    }

    fn observe_control(&mut self, current: Control, now: Moment) {
        if self.power == current || current.quitting {
            return;
        }
        let interrupted = self.power.interrupts != current.interrupts;
        let dismissed = self.power.dismissals != current.dismissals;
        self.observe_monitor(current);
        // A tray dismissal alone must leave an authorized POST untouched.
        // A coalesced lock/unlock, on the other hand, must drop the capture.
        if interrupted || self.power.asleep != current.asleep || self.power.locked != current.locked
        {
            self.stop_report(now);
        }
        if interrupted || dismissed {
            self.discard_drafts();
        } else {
            self.cancel_pair();
        }
        if interrupted {
            (self.notify)(Event::Hide);
        }
        if self.power.resumes != current.resumes && !current.asleep {
            self.sample_at = 0;
            self.sampler = platform::Sampler::default();
        }
        self.power = current;
        self.publish();
    }

    async fn listen(&mut self, mut inbox: mpsc::Receiver<Request>) {
        let source = loop {
            let now = self.now();
            self.tick(
                now,
                !self.power.asleep
                    && inbox.is_empty()
                    && !self.signals.has_changed().unwrap_or(true),
            );
            let now = self.now();
            let delay = self
                .session
                .delay(now)
                .min(
                    self.confirmation
                        .as_ref()
                        .map_or(u64::MAX, |held| held.remaining(now)),
                )
                .min(self.sample_at.saturating_sub(now.mono));
            // No interval tasks or background polling. A bounded FIFO keeps
            // command order, and suspend/shutdown take precedence over IO.
            let event = tokio::select! {
                biased;
                signal=self.signals.changed()=>if signal.is_ok(){Wake::Control(*self.signals.borrow_and_update())}else{Wake::Disconnected},
                item=inbox.recv()=>item.map_or(Wake::Disconnected,Wake::Request),
                _=tokio::time::sleep(Duration::from_millis(delay)), if !self.power.asleep => Wake::Deadline,
                item=report(&mut self.report), if !self.power.asleep => Wake::Report(item),
                paired=operation(&mut self.pairing)=>Wake::Paired(paired),
                updated=operation(&mut self.updating)=>Wake::Updated(updated),
            };
            let now = self.now();
            if self.expire(now) {
                self.publish();
            }
            match event {
                Wake::Disconnected => break None,
                Wake::Control(control) => {
                    if control.quitting {
                        break control.source;
                    }
                    self.observe_control(control, now);
                }
                Wake::Request(input) => {
                    // Copy before publishing. An observer may submit a control
                    // signal synchronously from its notification callback.
                    let current = *self.signals.borrow();
                    // A control change may race the selection of an inbox
                    // item. Consume the boundary before validating its form.
                    self.observe_control(current, now);
                    if self.request(input, current) {
                        break Some(ExitSource::WindowClose);
                    }
                }
                Wake::Deadline => {}
                Wake::Report(result) => {
                    if self.report.is_some() {
                        self.advance(result, now);
                        self.publish();
                    }
                }
                Wake::Paired(outcome) => self.finish_pair(outcome),
                Wake::Updated(outcome) => {
                    if self.finish_update(outcome) {
                        break None;
                    }
                }
            }
        };
        inbox.close();
        // A failed registration and quit can coalesce. Keep the old context
        // until accepted reductions have drained, and never send a lifecycle.
        self.session.state.session_monitor_unavailable =
            self.signals.borrow().session_monitor_unavailable;
        self.shutdown(source, &mut inbox).await;
    }

    async fn shutdown(&mut self, source: Option<ExitSource>, inbox: &mut mpsc::Receiver<Request>) {
        let context = self.session.state.context;
        self.report = None;
        self.cancel_pair();
        self.clear_update();
        let revoked = self.drain_privacy(inbox, context).await;
        let allowed = !self.session.state.session_monitor_unavailable
            && !self.expire(self.now())
            && self.session.state.stage.active()
            && !revoked;
        if self.session.state.stage.active() {
            self.session.halt(Stage::Paused);
        }
        let auth = self.session.auth.take();
        self.session.profile.key = None;
        self.publish();
        if allowed && let (Some(source), Some(auth), Ok(api)) = (source, auth, &self.api) {
            // The session-scoped exit is never retried. OS shutdown, switching
            // versions, and closing a paused application send no notification.
            let _ =
                tokio::time::timeout(Duration::from_millis(1500), api.exit(&auth, source)).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::{TempDir, tempdir};

    // Keep the clocks and update future local. No desktop, service or
    // outgoing network request is used to exercise the exact deadline.
    fn idle() -> (TempDir, Actor<'static>) {
        let home = tempdir().unwrap();
        let folder = home.path().to_owned();
        let store = Store::new(folder.clone(), vec![]);
        let session = Session::new(
            Runtime::Tauri,
            "Fixture".into(),
            false,
            Ok(false),
            Previous::Clear,
            store.read(),
        );
        let (state, _) = watch::channel(Arc::new(session.state.clone()));
        let owner = Actor {
            session,
            store,
            api: Err(Issue::Unavailable),
            power: Control::default(),
            signals: watch::channel(Control::default()).1,
            dismissed: None,
            report: None,
            pairing: None,
            confirmation: None,
            updating: None,
            updater: Updater::new(folder.clone(), Runtime::Tauri),
            handoff: false,
            notify: &|_| {},
            folder,
            start: Instant::now(),
            sample_at: SAMPLE_MS,
            sampler: platform::Sampler::default(),
            state,
        };
        (home, owner)
    }

    fn hold(owner: &mut Actor<'_>, now: Moment) {
        owner.session.state.connecting = true;
        owner.confirmation = Some(Confirmation::new(
            Linked {
                origin: "https://example.invalid".into(),
                key: Zeroizing::new("fixture-key".into()),
                remember: true,
            },
            now,
        ));
    }

    fn dispatch(owner: &mut Actor<'_>, command: Command, admission: Option<u64>) -> Reply {
        let (answer, mut response) = oneshot::channel();
        let current = owner.power;
        assert!(!owner.request(
            Request {
                command,
                answer,
                admission
            },
            current
        ));
        response.try_recv().unwrap()
    }

    fn inbox(owner: &mut Actor<'_>) -> (Client, mpsc::Receiver<Request>) {
        let (inbox, rx) = mpsc::channel(40);
        let (control, signals) = watch::channel(Control::default());
        owner.signals = signals;
        owner.publish();
        (
            Client {
                inbox,
                control,
                state: owner.state.subscribe(),
            },
            rx,
        )
    }

    fn paired(owner: &mut Actor<'_>) {
        owner.session.state.windows = true;
        owner.session.paired(
            "https://example.invalid".into(),
            Zeroizing::new("fixture".into()),
            false,
        );
    }

    fn grant(context: u64) -> Command {
        Command::Start {
            context,
            scope: Scope {
                title: true,
                screen: true,
                excluded: vec![],
            },
            minutes: 15,
        }
    }

    #[tokio::test]
    async fn neither_queued_nor_late_grants_survive_dismissal_or_a_coalesced_lock() {
        for boundary in ["hide", "minimize", "lock-unlock", "suspend-resume", "full"] {
            for stage in [Stage::Ready, Stage::Paused] {
                let (_home, mut owner) = idle();
                paired(&mut owner);
                if stage == Stage::Paused {
                    owner.session.halt(stage);
                }
                let (c, rx) = inbox(&mut owner);
                let intent = async {
                    let context = c.latest().context;
                    // One request is already enqueued. The other is still
                    // in renderer IPC and will be submitted after reopening.
                    let queued = c.submit(grant(context)).unwrap();
                    match boundary {
                        "hide" => drop(c.submit(Command::Hide {}).unwrap()),
                        "minimize" => c.dismiss(),
                        "lock-unlock" => {
                            c.lock(true);
                            c.lock(false);
                        }
                        "suspend-resume" => {
                            c.suspend(true);
                            c.suspend(false);
                        }
                        "full" => {
                            for _ in 1..40 {
                                drop(c.submit(Command::Cancel {}).unwrap());
                            }
                            assert!(matches!(c.submit(Command::Hide {}), Err(Issue::Busy)));
                        }
                        _ => unreachable!(),
                    }
                    let first = queued.await.unwrap();
                    let late = c.request(grant(context)).await.unwrap();
                    for reply in [first, late] {
                        assert_eq!(reply.issue, Some(Issue::Stale), "{boundary}");
                        assert_eq!(reply.state.stage, stage, "{boundary}");
                        assert!(reply.state.paired && reply.state.context > context);
                        assert!(!reply.state.scope.title && !reply.state.scope.screen);
                    }
                    c.quit(None);
                };
                tokio::join!(owner.listen(rx), intent);
            }
        }
    }

    #[test]
    fn only_a_power_interrupt_drops_an_authorized_in_flight_report() {
        let (_home, mut owner) = idle();
        paired(&mut owner);
        owner.session.start(Scope::default(), 15, owner.now());
        let context = owner.session.state.context;
        owner.report = Some(Box::pin(pending()));
        let dismissed = Control {
            dismissals: 1,
            ..Default::default()
        };
        owner.observe_control(dismissed, owner.now());
        assert!(owner.report.is_some() && owner.session.state.stage.active());
        assert_eq!(owner.session.state.context, context);
        owner.observe_control(
            Control {
                interrupts: 1,
                ..dismissed
            },
            owner.now(),
        );
        assert!(owner.report.is_none());
        let stop = dispatch(&mut owner, Command::Pause {}, None);
        assert!(stop.issue.is_none() && stop.state.stage == Stage::Paused);
    }

    #[tokio::test]
    async fn dismissals_allow_pending_reductions_only_for_the_same_device() {
        for shutdown in [false, true] {
            let (_home, mut owner) = idle();
            paired(&mut owner);
            let context = owner.session.state.context;
            let (c, mut rx) = inbox(&mut owner);
            for _ in 0..2 {
                c.dismiss();
                let latest = *c.control.borrow();
                owner.observe_control(latest, owner.now());
            }
            let withdrawal = c
                .submit(Command::Withdraw {
                    item: Item::Screen,
                    context,
                })
                .unwrap();
            let forget = c.submit(Command::Forget { context }).unwrap();
            if shutdown {
                rx.close();
                let current = owner.session.state.context;
                assert!(owner.drain_privacy(&mut rx, current).await);
            } else {
                for _ in 0..2 {
                    assert!(!owner.request(rx.try_recv().unwrap(), owner.power));
                }
            }
            assert_eq!(withdrawal.await.unwrap().issue, None);
            let forgotten = forget.await.unwrap();
            assert!(forgotten.issue.is_none() && !forgotten.state.paired);
            paired(&mut owner);
            let stale = dispatch(&mut owner, Command::Forget { context }, Some(0));
            assert!(stale.issue == Some(Issue::Stale) && stale.state.paired);
        }
    }

    #[test]
    fn a_validation_response_cannot_create_a_confirmation_after_dismissal() {
        let (_home, mut owner) = idle();
        let (c, _rx) = inbox(&mut owner);
        let (answer, mut pending_reply) = oneshot::channel();
        owner.session.state.connecting = true;
        owner.pairing = Some(Operation {
            work: Box::pin(pending()),
            answer,
        });
        c.dismiss();
        owner.finish_pair(Ok(Linked {
            origin: "https://example.invalid".into(),
            key: Zeroizing::new("fixture".into()),
            remember: false,
        }));
        let reply = pending_reply.try_recv().unwrap();
        assert_eq!(reply.issue, Some(Issue::Cancelled));
        assert!(owner.confirmation.is_none() && !reply.state.connecting && !reply.state.paired);
    }

    #[test]
    fn revocation_between_renames_keeps_both_copies_of_the_privacy_rules() {
        use std::{cell::Cell, fs};
        let (home, mut owner) = idle();
        let (c, _rx) = inbox(&mut owner);
        let mut profile = owner.session.profile.clone();
        profile.excluded = vec!["Private.exe".into()];
        owner.store.write(&profile).unwrap();
        owner.store.write(&profile).unwrap();
        let copies = || {
            ["profile.v1.json", "profile.v1.json.bak"]
                .map(|name| fs::read(home.path().join(name)).unwrap())
        };
        let before = copies();
        profile.excluded.clear();
        let checks = Cell::new(0);
        let result = owner.store.write_if(&profile, || {
            checks.set(checks.get() + 1);
            if checks.get() == 2 {
                c.dismiss();
            }
            owner.signals.borrow().permits(owner.power)
        });
        assert_eq!(result, Err(Issue::Cancelled));
        assert_eq!(checks.get(), 2);
        assert_eq!(copies(), before);
        assert_eq!(fs::read_dir(home.path()).unwrap().count(), 2);
    }

    #[test]
    fn a_dismissal_during_preflight_blocks_final_grant_and_staged_pair_save() {
        for accepting in [false, true] {
            let (home, mut owner) = idle();
            let command = if accepting {
                let now = owner.now();
                hold(&mut owner, now);
                owner.confirmation.as_mut().unwrap().link.remember = false;
                Command::AcceptPair { context: 0 }
            } else {
                paired(&mut owner);
                grant(owner.session.state.context)
            };
            let (c, _rx) = inbox(&mut owner);
            c.dismiss();
            // Simulate the signal arriving after request admission. The
            // final check must read the live signal, not the copied one.
            let reply = dispatch(&mut owner, command, Some(0));
            assert_eq!(reply.issue, Some(Issue::Cancelled));
            assert!(!reply.state.stage.active() && !reply.state.connecting);
            assert_eq!(reply.state.paired, !accepting);
            assert!(owner.confirmation.is_none());
            assert!(!home.path().join("profile.v1.json").exists());
        }
    }

    #[test]
    fn session_monitor_failure_precedes_the_first_read_even_if_the_inbox_woke_first() {
        let (_home, mut owner) = idle();
        let unavailable = Control {
            session_monitor_unavailable: true,
            ..Control::default()
        };
        for command in [Command::Read {}, Command::Retry {}] {
            let reading = matches!(command, Command::Read {});
            let (answer, mut response) = oneshot::channel();
            let input = Request {
                command,
                answer,
                admission: Some(0),
            };
            assert!(!owner.request(input, unavailable));
            let reply = response.try_recv().unwrap();
            assert!(reply.state.session_monitor_unavailable);
            assert_eq!(reply.issue, (!reading).then_some(Issue::SessionMonitor));
        }
    }

    #[test]
    fn successive_withdrawals_from_one_frame_cannot_cross_another_grant() {
        for second in [Item::Screen, Item::All] {
            let (_dir, mut owner) = idle();
            owner.session.paired(
                "https://example.invalid".into(),
                Zeroizing::new("fixture".into()),
                false,
            );
            let full = Scope {
                title: true,
                screen: true,
                excluded: vec![],
            };
            owner.session.start(full.clone(), 0, owner.now());
            let context = owner.session.state.context;
            let mut prefs = owner.session.state.prefs;
            prefs.theme = Theme::Dark;
            let change = dispatch(&mut owner, Command::Settings { prefs, context }, Some(0));
            assert!(change.issue.is_none() && change.state.context > context);
            let first = dispatch(
                &mut owner,
                Command::Withdraw {
                    item: Item::Title,
                    context,
                },
                Some(0),
            );
            assert!(first.issue.is_none() && !first.state.scope.title && first.state.scope.screen);
            assert_eq!(
                dispatch(&mut owner, Command::Forget { context }, Some(0)).issue,
                Some(Issue::Stale)
            );
            let later = dispatch(
                &mut owner,
                Command::Withdraw {
                    item: second,
                    context,
                },
                Some(0),
            );
            assert_eq!(later.issue, None);
            assert!(!later.state.scope.title && !later.state.scope.screen);
            assert_eq!(later.state.stage.active(), second != Item::All);
            let all = dispatch(
                &mut owner,
                Command::Withdraw {
                    item: Item::All,
                    context,
                },
                Some(0),
            );
            assert!(all.issue.is_none() && all.state.stage == Stage::Paused);
            owner.session.start(full, 15, owner.now());
            for old in [
                context,
                later.state.context,
                owner.session.state.context + 1,
            ] {
                let stale = dispatch(
                    &mut owner,
                    Command::Withdraw {
                        item: Item::All,
                        context: old,
                    },
                    Some(0),
                );
                assert_eq!(stale.issue, Some(Issue::Stale));
                assert!(
                    stale.state.stage.active()
                        && stale.state.scope.title
                        && stale.state.scope.screen
                );
            }
        }
    }

    #[test]
    fn confirmation_expires_on_either_clock_without_writing_a_profile() {
        for now in [
            Moment {
                wall: 50_000,
                mono: 15_000,
            },
            Moment {
                wall: 4,
                mono: 30_000,
            },
        ] {
            let (home, mut owner) = idle();
            hold(
                &mut owner,
                Moment {
                    wall: 30_000,
                    mono: 10_000,
                },
            );
            assert!(!owner.expire(Moment {
                wall: 49_999,
                mono: 29_999
            }));
            assert!(owner.session.state.connecting && owner.confirmation.is_some());
            assert!(owner.expire(now));
            assert!(!owner.expire(now));
            assert_eq!(owner.session.state.context, 1);
            assert!(owner.confirmation.is_none() && !owner.session.state.connecting);
            let late = dispatch(&mut owner, Command::AcceptPair { context: 0 }, Some(0));
            assert_eq!(late.issue, Some(Issue::Stale));
            assert!(!late.state.paired && !home.path().join("profile.v1.json").exists());
        }
    }

    #[test]
    fn cancellation_does_not_cancel_an_independent_update_or_admit_a_stale_grant() {
        let (_home, mut owner) = idle();
        let (answer, mut updating) = oneshot::channel();
        owner.updating = Some(Operation {
            work: Box::pin(pending()),
            answer,
        });
        owner.session.state.update.phase = Phase::Checking;
        hold(&mut owner, Moment { wall: 1, mono: 1 });
        let cancelled = dispatch(&mut owner, Command::CancelPair { context: 0 }, Some(0));
        assert_eq!(cancelled.issue, None);
        assert!(!cancelled.state.connecting && owner.confirmation.is_none());
        assert_eq!(cancelled.state.update.phase, Phase::Checking);
        assert!(owner.updating.is_some());
        assert!(matches!(
            updating.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        let _ = dispatch(&mut owner, Command::Cancel {}, Some(0));
        assert_eq!(updating.try_recv().unwrap().issue, Some(Issue::Cancelled));

        owner.session.paired(
            "https://example.invalid".into(),
            Zeroizing::new("fixture".into()),
            false,
        );
        owner.power.interrupts = 1;
        for admission in [Some(0), None] {
            let context = owner.session.state.context;
            let start = Command::Start {
                scope: Scope::default(),
                minutes: 15,
                context,
            };
            let reply = dispatch(&mut owner, start, admission);
            assert_eq!(reply.issue, Some(Issue::Cancelled));
            assert_eq!(reply.state.stage, Stage::Ready);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn outstanding_reservation_does_not_stall_exit_or_allow_a_lifecycle() {
        let (_home, mut owner) = idle();
        let (tx, mut rx) = mpsc::channel(40);
        let _held = tx.try_reserve().unwrap();
        rx.close();
        let start = tokio::time::Instant::now();
        assert!(owner.drain_privacy(&mut rx, 0).await);
        assert!(start.elapsed() <= Duration::from_millis(101));
    }
}
