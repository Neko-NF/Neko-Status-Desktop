//! Bounded commands to a single owner on a current-thread Tokio runtime.
//! Dropping a client never detaches an uploader. A disconnected UI can be
//! recreated from the latest snapshot without restarting the sampler.
use crate::{model::*, platform, validate};
use std::{
    env,
    path::PathBuf,
    sync::{Arc, mpsc as blocking},
    thread,
    time::Duration,
};
use tokio::sync::{mpsc, oneshot, watch};

mod actor;
mod report;
mod settings;

pub struct Paths {
    pub folder: PathBuf,
    pub legacy: Vec<PathBuf>,
}

impl Paths {
    pub fn user() -> Result<Self, Issue> {
        if let Some(test) = env::var_os("NEKO_NEXT_HOME") {
            let folder = PathBuf::from(test);
            if !folder.is_absolute() {
                return Err(Issue::Invalid);
            }
            return Ok(Self {
                legacy: vec![folder.join("legacy/neko-config.json")],
                folder,
            });
        }
        #[cfg(windows)]
        let base = env::var_os("APPDATA").map(PathBuf::from);
        #[cfg(not(windows))]
        let base = env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or_else(|| env::var_os("HOME").map(|p| PathBuf::from(p).join(".config")));
        let base = base.filter(|p| p.is_absolute()).ok_or(Issue::Storage)?;
        let legacy = [
            "neko-status-desktop",
            "NekoStatus",
            "Neko Status",
            "neko_status",
        ]
        .iter()
        .map(|name| base.join(name).join("neko-config.json"))
        .collect();
        Ok(Self {
            folder: base.join("Neko Next Rust"),
            legacy,
        })
    }
}

/// The observer must enqueue events and return immediately. UI code executes
/// only on its own thread. A hidden UI can discard samples and keep tray state.
pub enum Event {
    Changed(Arc<Snapshot>),
    Hide,
    Stopped,
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
struct Control {
    asleep: bool,
    resumes: u64,
    locked: bool,
    session_monitor_unavailable: bool,
    interrupts: u64,
    dismissals: u64,
    quitting: bool,
    source: Option<ExitSource>,
}

impl Control {
    // The watch channel can merge a lock and a quick unlock. A queued
    // grant must not cross either boundary, even if both flags are clear.
    fn admission(self) -> Option<u64> {
        (!self.asleep && !self.locked && !self.session_monitor_unavailable && !self.quitting)
            .then_some(self.interrupts)
    }

    fn permits(self, observed: Self) -> Result<(), Issue> {
        if self != observed || self.admission().is_none() {
            return Err(if self.session_monitor_unavailable {
                Issue::SessionMonitor
            } else {
                Issue::Cancelled
            });
        }
        Ok(())
    }
}

type Answer = oneshot::Sender<Reply>;
struct Request {
    command: Command,
    answer: Answer,
    admission: Option<u64>,
}

#[derive(Clone)]
pub struct Client {
    inbox: mpsc::Sender<Request>,
    control: watch::Sender<Control>,
    state: watch::Receiver<Arc<Snapshot>>,
}

impl Client {
    pub fn latest(&self) -> Arc<Snapshot> {
        self.state.borrow().clone()
    }

    /// Used by native controls without a second asynchronous executor.
    pub fn submit(&self, command: Command) -> Result<oneshot::Receiver<Reply>, Issue> {
        let admission = self.control.borrow().admission();
        validate::validate(&command)?;
        if matches!(command, Command::Hide {}) {
            // Fence grants immediately, even if the notification has to
            // wait for older requests or there is no spare inbox slot.
            self.dismiss();
        }
        let priority = matches!(
            command,
            Command::Pause {}
                | Command::Withdraw { .. }
                | Command::Forget { .. }
                | Command::Cancel {}
                | Command::CancelPair { .. }
                | Command::Exit {}
                | Command::Hide {}
        );
        // Reserve capacity for emergency controls without reordering them.
        // A pause received just after Start must never leapfrog it.
        let permit = self.inbox.try_reserve().map_err(|error| match error {
            mpsc::error::TrySendError::Full(_) => Issue::Busy,
            mpsc::error::TrySendError::Closed(_) => Issue::Cancelled,
        })?;
        if !priority && self.inbox.capacity() < 8 {
            return Err(Issue::Busy);
        }
        let (answer, pending) = oneshot::channel();
        permit.send(Request {
            command,
            answer,
            admission,
        });
        Ok(pending)
    }

    pub async fn request(&self, command: Command) -> Result<Reply, Issue> {
        self.submit(command)?.await.map_err(|_| Issue::Cancelled)
    }

    /// The native host is minimizing or hiding without a Hide request.
    /// Retire open forms without pausing an already authorized session.
    pub fn dismiss(&self) {
        self.control
            .send_modify(|c| c.dismissals = c.dismissals.wrapping_add(1));
    }

    pub fn suspend(&self, asleep: bool) {
        self.control.send_modify(|c| {
            if !c.asleep && asleep {
                c.interrupts = c.interrupts.wrapping_add(1);
            }
            if c.asleep && !asleep {
                c.resumes = c.resumes.wrapping_add(1);
            }
            c.asleep = asleep;
        });
    }

    pub fn lock(&self, locked: bool) {
        self.control.send_modify(|c| {
            if !c.locked && locked {
                c.interrupts = c.interrupts.wrapping_add(1);
            }
            c.locked = locked;
        });
    }

    // A failed Windows registration is permanent for this owner. An unlock
    // or resume must not reopen admission. Do not fake a lock transition
    // that would hide the explanation in the first window.
    #[cfg(any(windows, test))]
    pub(crate) fn no_session_monitor(&self) {
        self.control
            .send_modify(|c| c.session_monitor_unavailable = true);
    }

    pub fn quit(&self, source: Option<ExitSource>) {
        self.control.send_modify(|c| {
            if !c.quitting {
                c.quitting = true;
                c.source = source;
            }
        });
    }
}

pub struct Service {
    pub client: Client,
    owner: Option<thread::JoinHandle<()>>,
}

impl Service {
    pub fn start(runtime: Runtime, notify: impl Fn(Event) + Send + 'static) -> Result<Self, Issue> {
        Self::start_at(runtime, Paths::user()?, notify)
    }

    fn start_at(
        runtime: Runtime,
        paths: Paths,
        notify: impl Fn(Event) + Send + 'static,
    ) -> Result<Self, Issue> {
        let (started, receiver) = blocking::sync_channel(1);
        let owner = thread::Builder::new()
            .name("neko-session".into())
            .spawn(move || {
                // Acquire and release on this same thread. Never transfer ownership
                // of a Windows mutex to a WebView or a transient renderer.
                let claim = match platform::claim() {
                    Ok(lease) => lease,
                    Err(issue) => {
                        let _ = started.send(Err(issue));
                        return;
                    }
                };
                let event_loop = match tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .max_blocking_threads(3)
                    .thread_keep_alive(Duration::from_secs(8))
                    .build()
                {
                    Ok(handle) => handle,
                    Err(_) => {
                        let _ = started.send(Err(Issue::Unavailable));
                        return;
                    }
                };
                let active = event_loop.block_on(actor::run(runtime, paths, started, &notify));
                event_loop.shutdown_timeout(Duration::from_secs(2));
                drop(claim);
                if active {
                    notify(Event::Stopped);
                }
            })
            .map_err(|_| Issue::Unavailable)?;
        let client = match receiver.recv().unwrap_or(Err(Issue::Unavailable)) {
            Ok(client) => client,
            Err(issue) => {
                // The profile may be busy after the report lock was granted.
                // Release both before a different host retries startup.
                let _ = owner.join();
                return Err(issue);
            }
        };
        Ok(Self {
            client,
            owner: Some(owner),
        })
    }

    pub fn close(mut self, source: Option<ExitSource>) {
        self.client.quit(source);
        if let Some(owner) = self.owner.take() {
            let _ = owner.join();
        }
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        if self.owner.is_some() {
            self.client.quit(None);
        }
    }
}

// Test instrumentation is compiled out of production releases. The Linux
// benchmark holds an inherited pipe. Never write a value or a device name.
pub fn interactive(open: bool) {
    marker(if open { b'V' } else { b'H' });
}

fn marker(_byte: u8) {
    #[cfg(all(feature = "bench", target_os = "linux"))]
    {
        use std::sync::OnceLock;
        static FD: OnceLock<Option<i32>> = OnceLock::new();
        let fd = FD.get_or_init(|| {
            env::var("NEKO_BENCH_FD")
                .ok()?
                .parse::<i32>()
                .ok()
                .filter(|n| (3..=1024).contains(n))
        });
        if let Some(fd) = fd {
            // SAFETY: one initialized byte remains live for this syscall.
            // The observing parent owns the pipe. EBADF is non-fatal.
            unsafe {
                libc::write(*fd, (&raw const _byte).cast(), 1);
            }
        }
    }
}

#[cfg(test)]
mod tests;
