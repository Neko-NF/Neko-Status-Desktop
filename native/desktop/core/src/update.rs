//! Explicit update actions only. Downloaded bytes are never executable input
//! until the same locked file has passed both the catalog and OS checks.
use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU8, Ordering},
    },
    time::Duration,
};

use crate::model::{Channel, Issue, Phase, Runtime, Update, VERSION};

mod cache;
mod catalog;
mod feed;
#[cfg(any(windows, test))]
mod installation;
#[cfg(windows)]
mod windows;

use cache::{Cache, Locked, Staged, Transition};
use catalog::Artifact;

#[derive(Clone, Copy, Eq, PartialEq, Debug)]
pub enum Action {
    Check,
    Download,
    Install,
    Rollback,
}

#[derive(Clone, Copy)]
enum Product {
    Native,
    Tauri,
}

impl Product {
    fn label(self) -> &'static str {
        match self {
            Self::Native => "Native",
            Self::Tauri => "Tauri",
        }
    }

    #[cfg(any(windows, test))]
    fn key(self) -> String {
        format!("NekoNext{}", self.label())
    }

    #[cfg(any(windows, test))]
    fn executable(self) -> String {
        format!("{}.exe", self.key())
    }

    #[cfg(any(windows, test))]
    fn title(self) -> String {
        format!("Neko Next {}", self.label())
    }
}

fn require(condition: bool) -> Result<(), Issue> {
    condition.then_some(()).ok_or(Issue::Integrity)
}

// Dropping a JoinHandle cannot interrupt a blocking Windows call. A
// cooperative flag prevents the worker starting the next step after that
// call returns. Only the owner can publish files or hand off an installer.
fn checkpoint(stop: &AtomicBool) -> Result<(), Issue> {
    if stop.load(Ordering::Acquire) {
        Err(Issue::Cancelled)
    } else {
        Ok(())
    }
}

async fn worker<T: Send + 'static>(
    task: impl FnOnce(&AtomicBool) -> Result<T, Issue> + Send + 'static,
) -> Result<T, Issue> {
    struct Cancel(Arc<AtomicBool>);
    impl Drop for Cancel {
        fn drop(&mut self) {
            self.0.store(true, Ordering::Release);
        }
    }
    let cancel = Cancel(Arc::new(AtomicBool::new(false)));
    let stop = Arc::clone(&cancel.0);
    tokio::task::spawn_blocking(move || {
        checkpoint(&stop)?;
        task(&stop)
    })
    .await
    .map_err(|_| Issue::Unavailable)?
}

#[cfg(any(windows, test))]
struct SignedFile {
    certificate: Vec<u8>,
    name: String,
    version: String,
}

#[cfg(any(windows, test))]
fn same_product(
    running: &SignedFile,
    installer: &SignedFile,
    product: Product,
    current: &str,
    target: &str,
) -> Result<(), Issue> {
    require(
        !running.certificate.is_empty()
            && running.certificate == installer.certificate
            && running.name == product.title()
            && installer.name == running.name
            && running.version == current
            && installer.version == target,
    )
}

trait Platform: feed::Feed {
    // Never retain installation handles or authority in a plan or idle updater.
    type Installation;
    async fn installed(&self, product: Product, version: &str)
    -> Result<Self::Installation, Issue>;
    async fn recheck(&self, installed: &Self::Installation) -> Result<(), Issue>;
    // A verifier can do blocking work off-thread. It never owns launch rights.
    async fn verify(
        &self,
        image: Locked,
        installed: &Self::Installation,
        version: &str,
    ) -> Result<Locked, Issue>;
    fn launch(&self, image: &Locked, installed: &Self::Installation) -> Result<(), Issue>;
}

struct Live {
    client: reqwest::Client,
}

impl Live {
    fn new() -> Result<Self, Issue> {
        if !cfg!(all(windows, target_arch = "x86_64"))
            || cfg!(test)
            || std::env::var_os("NEKO_NEXT_HOME").is_some()
        {
            return Err(Issue::Unavailable);
        }
        Ok(Self {
            client: feed::client()?,
        })
    }
}

#[cfg(not(windows))]
impl Platform for Live {
    type Installation = ();
    async fn installed(&self, _: Product, _: &str) -> Result<(), Issue> {
        Err(Issue::Unavailable)
    }

    async fn recheck(&self, _: &()) -> Result<(), Issue> {
        Err(Issue::Unavailable)
    }

    async fn verify(&self, _: Locked, _: &(), _: &str) -> Result<Locked, Issue> {
        Err(Issue::Unavailable)
    }

    fn launch(&self, _: &Locked, _: &()) -> Result<(), Issue> {
        Err(Issue::Unavailable)
    }
}

#[derive(Clone)]
struct Prior {
    marker: Transition,
    asset: Artifact,
}

#[derive(Clone)]
struct Plan {
    channel: Channel,
    next: Option<Artifact>,
    previous: Option<Prior>,
    verified: bool,
}

impl Plan {
    fn state(&self) -> Update {
        Update {
            phase: if self.verified {
                Phase::Verified
            } else if self.next.is_some() {
                Phase::Available
            } else {
                Phase::Current
            },
            version: self.next.as_ref().map(|a| a.version.clone()),
            rollback: self.previous.is_some(),
            issue: None,
        }
    }
}

const IDLE: u8 = 0;
const ACTIVE: u8 = 1;
const HANDED_OFF: u8 = 2;

struct Operation(Arc<AtomicU8>);

impl Operation {
    fn enter(gate: &Arc<AtomicU8>) -> Result<Self, Issue> {
        gate.compare_exchange(IDLE, ACTIVE, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|n| {
                if n == ACTIVE {
                    Issue::Busy
                } else {
                    Issue::Cancelled
                }
            })?;
        Ok(Self(Arc::clone(gate)))
    }
}

impl Drop for Operation {
    fn drop(&mut self) {
        let _ = self
            .0
            .compare_exchange(ACTIVE, IDLE, Ordering::AcqRel, Ordering::Acquire);
    }
}

#[derive(Clone)]
pub struct Updater {
    folder: PathBuf,
    runtime: Runtime,
    plan: Option<Plan>,
    gate: Arc<AtomicU8>,
}

impl Updater {
    pub fn new(folder: PathBuf, runtime: Runtime) -> Self {
        Self {
            folder,
            runtime,
            plan: None,
            gate: Arc::new(AtomicU8::new(IDLE)),
        }
    }

    fn product(&self) -> Result<Product, Issue> {
        match self.runtime {
            Runtime::Native => Ok(Product::Native),
            Runtime::Tauri => Ok(Product::Tauri),
            Runtime::Electron => Err(Issue::Unavailable),
        }
    }

    fn cache(&self, create: bool) -> Result<Arc<Cache>, Issue> {
        let name = self.product()?.label().to_ascii_lowercase();
        Cache::open(&self.folder.join(format!("{name}-updates")), create)
    }

    pub async fn run(&mut self, action: Action, channel: Channel) -> Result<Update, Issue> {
        self.product()?;
        let live = Live::new()?;
        self.run_with(&live, VERSION, action, channel).await
    }

    async fn run_with(
        &mut self,
        platform: &impl Platform,
        version: &str,
        action: Action,
        channel: Channel,
    ) -> Result<Update, Issue> {
        let _operation = Operation::enter(&self.gate)?;
        let plan = self.plan.take();
        let seconds = if action == Action::Download { 300 } else { 60 };
        let result = tokio::time::timeout(
            Duration::from_secs(seconds),
            self.perform(platform, version, action, channel, plan),
        )
        .await
        .map_err(|_| Issue::Timeout)??;
        self.plan = result.0;
        Ok(result.1)
    }

    async fn perform(
        &self,
        platform: &impl Platform,
        version: &str,
        action: Action,
        channel: Channel,
        previous: Option<Plan>,
    ) -> Result<(Option<Plan>, Update), Issue> {
        if action == Action::Check {
            return self.check(platform, channel, version).await;
        }
        let mut plan = previous.ok_or(Issue::Unavailable)?;
        if plan.channel != channel {
            return Err(Issue::Stale);
        }
        let installed = platform.installed(self.product()?, version).await?;
        match action {
            Action::Download if !plan.verified => {
                let asset = plan.next.as_ref().ok_or(Issue::Unavailable)?;
                self.download(platform, &installed, asset).await?;
                plan.verified = true;
            }
            Action::Install if plan.verified => {
                let asset = plan.next.as_ref().ok_or(Issue::Unavailable)?;
                let marker = Transition::new(version, asset);
                self.handoff(platform, installed, asset, &marker, false)
                    .await?;
                return Ok((None, plan.state()));
            }
            Action::Rollback => {
                let prior = plan.previous.ok_or(Issue::Unavailable)?;
                self.handoff(platform, installed, &prior.asset, &prior.marker, true)
                    .await?;
                return Ok((
                    None,
                    Update {
                        phase: Phase::Verified,
                        version: Some(prior.asset.version),
                        ..Update::default()
                    },
                ));
            }
            _ => return Err(Issue::Unavailable),
        }
        let state = plan.state();
        Ok((Some(plan), state))
    }

    async fn verify<P: Platform>(
        &self,
        platform: &P,
        installed: &P::Installation,
        cache: Arc<Cache>,
        asset: &Artifact,
        staged: Option<Staged>,
    ) -> Result<Locked, Issue> {
        let product = self.product()?;
        let image = Locked::inspect(cache, product, asset, staged).await?;
        tokio::time::timeout(
            Duration::from_secs(30),
            platform.verify(image, installed, &asset.version),
        )
        .await
        .map_err(|_| Issue::Timeout)?
    }

    async fn check(
        &self,
        platform: &impl Platform,
        channel: Channel,
        version: &str,
    ) -> Result<(Option<Plan>, Update), Issue> {
        let product = self.product()?;
        let data = feed::catalog(platform).await?;
        let manual = || {
            Ok((
                None,
                Update {
                    phase: Phase::Manual,
                    version: catalog::portable_version(&data, product, channel, version)?,
                    ..Update::default()
                },
            ))
        };
        // A portable copy can share the profile and product with a different
        // installed copy. Do not even open that copy's cache for a lookup.
        let Ok(installed) = platform.installed(product, version).await else {
            return manual();
        };
        let releases = catalog::select(&data, product, channel, version)?;
        let mut plan = Plan {
            channel,
            next: releases.next.clone(),
            previous: None,
            verified: false,
        };
        // The release catalog remains authoritative even if a local cache is damaged.
        if let Ok(cache) = self.cache(false) {
            if let (Some(current), Some(asset)) = (releases.current, releases.previous) {
                let marker = Transition::new(&asset.version, &current);
                if cache.confirm(&marker).is_ok()
                    && self
                        .verify(platform, &installed, Arc::clone(&cache), &asset, None)
                        .await
                        .is_ok()
                {
                    plan.previous = Some(Prior { marker, asset });
                }
            }
            if let Some(asset) = &plan.next {
                plan.verified = self
                    .verify(platform, &installed, cache, asset, None)
                    .await
                    .is_ok();
            }
        }
        if platform.recheck(&installed).await.is_err() {
            return manual();
        }
        let state = plan.state();
        Ok((Some(plan), state))
    }

    async fn download<P: Platform>(
        &self,
        platform: &P,
        installed: &P::Installation,
        asset: &Artifact,
    ) -> Result<(), Issue> {
        let cache = self.cache(true)?;
        let product = self.product()?;
        let mut temporary = Staged::new(Arc::clone(&cache), true)?;
        feed::installer(platform, product, asset, temporary.writer()?).await?;
        let temporary = worker(move |_| {
            temporary.seal()?;
            Ok(temporary)
        })
        .await?;
        let image = self
            .verify(platform, installed, cache, asset, Some(temporary))
            .await?;
        tokio::task::yield_now().await;
        platform.recheck(installed).await?;
        image.publish(&product.filename(&asset.version))
    }

    async fn handoff<P: Platform>(
        &self,
        platform: &P,
        installed: P::Installation,
        asset: &Artifact,
        marker: &Transition,
        rollback: bool,
    ) -> Result<(), Issue> {
        let cache = self.cache(false)?;
        let image = self
            .verify(platform, &installed, Arc::clone(&cache), asset, None)
            .await?;
        let pending = if rollback {
            None
        } else {
            let directory = Arc::clone(&cache);
            let expected = marker.clone();
            Some(worker(move |_| Staged::receipt(directory, &expected)).await?)
        };
        // One final cancellation point before crossing the process boundary.
        tokio::task::yield_now().await;
        platform.recheck(&installed).await?;
        if rollback {
            cache.confirm(marker)?;
        }
        platform.launch(&image, &installed)?;
        drop(installed);
        // No more suspension or fallible return after CreateProcess. The host
        // must exit exactly once even if the receipt cannot be committed.
        self.gate.store(HANDED_OFF, Ordering::Release);
        if let Some(receipt) = pending {
            let _ = receipt.publish(&marker.filename());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
