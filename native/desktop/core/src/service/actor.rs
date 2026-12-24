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
type Paired = Result<Linked, Issue>;
type Updated = Result<(Updater, Update), Issue>;

pub(super) struct Actor<'a> {
    pub session: Session,
    pub store: Store,
    pub api: Result<Protocol, Issue>,
    pub power: Control,
    pub report: Option<Task<Progress>>,
    pub pairing: Option<Operation<Paired>>,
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
    let store = Store::new(paths.folder.clone(), paths.legacy);
    let identity = platform::identity();
    let mut session = Session::new(
        runtime,
        identity.device.clone(),
        store.can_save(),
        platform::startup(),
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
        report: None,
        pairing: None,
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
    owner.listen(rx, signals).await;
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

    pub fn respond(&self, answer: Answer, result: Result<Option<Selection>, Issue>) {
        let reply = Reply {
            state: self.session.snapshot(self.now()),
            issue: result.as_ref().err().copied(),
            preview: result.ok().flatten(),
        };
        let _ = answer.send(reply);
    }

    pub fn expire(&mut self, now: Moment) -> bool {
        if self.session.expire(now) {
            self.report = None;
            true
        } else {
            false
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

    async fn listen(
        &mut self,
        mut inbox: mpsc::Receiver<Request>,
        mut signals: watch::Receiver<Control>,
    ) {
        let source = loop {
            let now = self.now();
            self.tick(
                now,
                !self.power.asleep && inbox.is_empty() && !signals.has_changed().unwrap_or(true),
            );
            let now = self.now();
            let delay = self
                .session
                .delay(now)
                .min(self.sample_at.saturating_sub(now.mono));
            // No interval tasks or background polling. A bounded FIFO keeps
            // command order, and suspend/shutdown take precedence over IO.
            let event = tokio::select! {
                biased;
                signal=signals.changed()=>if signal.is_ok(){Wake::Control(*signals.borrow_and_update())}else{Wake::Disconnected},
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
                    // The watch channel may coalesce lock/unlock. Even in
                    // that case an in-flight capture must not survive.
                    self.stop_report(now);
                    self.cancel_pair();
                    if self.power.resumes != control.resumes && !control.asleep {
                        self.sample_at = 0;
                        self.sampler = platform::Sampler::default();
                    }
                    self.power = control;
                    self.publish();
                }
                Wake::Request(input) => {
                    if self.request(input) {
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
        self.shutdown(source).await;
    }

    async fn shutdown(&mut self, source: Option<ExitSource>) {
        let allowed = !self.expire(self.now()) && self.session.state.stage.active();
        self.report = None;
        self.cancel_pair();
        self.clear_update();
        self.session.halt(Stage::Paused);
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
