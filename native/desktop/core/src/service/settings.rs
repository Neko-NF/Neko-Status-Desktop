//! Capability handlers. Sensitive commands carry the consent context shown
//! when the editor opened, so an old window cannot approve a new destination.
use super::{
    actor::{Actor, Linked, Operation},
    *,
};
use crate::{
    privacy,
    store::Profile,
    update::{Action, Updater},
};

fn ready(condition: bool) -> Result<(), Issue> {
    condition.then_some(()).ok_or(Issue::Busy)
}

impl Actor<'_> {
    fn save(&mut self, profile: Profile, forgetting: bool) -> Result<(), Issue> {
        if self.session.state.locked_credential && !forgetting {
            return Err(Issue::Secret);
        }
        self.store.write(&profile)?;
        self.session.set_profile(profile);
        Ok(())
    }

    fn pair(&mut self, mut c: PairCommand, answer: &mut Option<Answer>) -> Result<(), Issue> {
        ready(self.session.auth.is_none() && self.pairing.is_none())?;
        if self.session.state.locked_credential || (c.remember && !self.session.state.can_save) {
            return Err(Issue::Secret);
        }
        c.endpoint = validate::endpoint(&c.endpoint)?;
        let api = self.api.clone()?;
        let work = Box::pin(async move {
            let key = api.pair(&c).await.map_err(|e| e.issue)?;
            Ok(Linked {
                origin: c.endpoint,
                key,
                remember: c.remember,
            })
        });
        self.pairing = Some(Operation {
            work,
            answer: answer.take().ok_or(Issue::Internal)?,
        });
        self.session.state.connecting = true;
        Ok(())
    }

    pub(super) fn cancel_pair(&mut self) {
        if let Some(Operation { answer, .. }) = self.pairing.take() {
            self.session.state.connecting = false;
            self.session.state.context += 1;
            self.respond(answer, Err(Issue::Cancelled));
        }
    }

    pub(super) fn finish_pair(&mut self, outcome: Result<Linked, Issue>) {
        let Some(Operation { answer, .. }) = self.pairing.take() else {
            return;
        };
        self.session.state.connecting = false;
        let result = outcome.and_then(|link| {
            let profile = Profile {
                endpoint: link.origin.clone(),
                key: link.remember.then(|| link.key.clone()),
                ..self.session.profile.clone()
            };
            self.save(profile, false)?;
            self.session.paired(link.origin, link.key, link.remember);
            Ok(None)
        });
        if matches!(result, Err(Issue::Storage | Issue::Secret)) {
            self.session.state.storage_warning = true;
        }
        self.publish();
        self.respond(answer, result);
    }

    fn forget(&mut self) -> Result<(), Issue> {
        self.cancel_pair();
        self.report = None;
        // Revoke in memory even if the disk is unavailable. Keep the warning
        // visible until it has actually become safe to forget on restart.
        self.session.forget_local();
        self.save(self.session.profile.clone(), true)?;
        self.session.state.saved = false;
        self.session.state.locked_credential = false;
        Ok(())
    }

    fn start(&mut self, scope: Scope, minutes: u16) -> Result<(), Issue> {
        let state = &self.session.state;
        if self.session.auth.is_none() || state.stage == Stage::Denied {
            return Err(Issue::Denied);
        }
        ready(!state.stage.active() && self.pairing.is_none() && !self.power.asleep)?;
        if !state.windows && (scope.title || scope.screen) {
            return Err(Issue::Unavailable);
        }
        self.session.check_previous(platform::previous())?;
        if self.session.profile.excluded != scope.excluded {
            self.save(
                Profile {
                    excluded: scope.excluded.clone(),
                    ..self.session.profile.clone()
                },
                false,
            )?;
        }
        self.session.start(scope, minutes, self.now());
        Ok(())
    }

    fn withdraw(&mut self, item: Item) -> Result<(), Issue> {
        if self.session.auth.is_none() || self.session.state.stage == Stage::Denied {
            return Err(Issue::Denied);
        }
        if item == Item::All {
            self.report = None;
            self.session.halt(Stage::Paused);
            self.session.state.scope.title = false;
            self.session.state.scope.screen = false;
        } else {
            let flag = if item == Item::Title {
                &mut self.session.state.scope.title
            } else {
                &mut self.session.state.scope.screen
            };
            if *flag {
                *flag = false;
                self.session.state.context += 1;
                self.stop_report(self.now());
            }
        }
        Ok(())
    }

    pub(super) fn clear_update(&mut self) {
        let cancel = self.updating.take();
        self.handoff = false;
        self.updater = Updater::new(self.folder.clone(), self.session.state.runtime);
        self.session.state.update = Update::default();
        if let Some(Operation { answer, .. }) = cancel {
            self.respond(answer, Err(Issue::Cancelled));
        }
    }

    fn update(&mut self, action: Action, answer: &mut Option<Answer>) -> Result<(), Issue> {
        let s = &mut self.session.state;
        if !s.windows {
            return Err(Issue::Unavailable);
        }
        let launch = matches!(action, Action::Install | Action::Rollback);
        ready(self.updating.is_none() && (!launch || (!s.stage.active() && !s.connecting)))?;
        let mut updater = self.updater.clone();
        self.handoff = launch;
        if action == Action::Check {
            s.update = Update {
                phase: Phase::Checking,
                ..Update::default()
            };
        } else if action == Action::Download {
            s.update.phase = Phase::Downloading;
        }
        let channel = s.prefs.channel;
        let work = Box::pin(async move {
            let result = updater.run(action, channel).await?;
            Ok((updater, result))
        });
        self.updating = Some(Operation {
            work,
            answer: answer.take().ok_or(Issue::Internal)?,
        });
        Ok(())
    }

    pub(super) fn finish_update(&mut self, outcome: Result<(Updater, Update), Issue>) -> bool {
        let Some(Operation { answer, .. }) = self.updating.take() else {
            return false;
        };
        let result = match outcome {
            Ok((updater, view)) => {
                self.updater = updater;
                self.session.state.update = view;
                Ok(None)
            }
            Err(issue) => {
                self.clear_update();
                self.session.state.update = Update {
                    phase: Phase::Failed,
                    issue: Some(issue),
                    ..Update::default()
                };
                Err(issue)
            }
        };
        self.publish();
        self.respond(answer, result);
        self.handoff
    }

    fn apply(
        &mut self,
        cmd: Command,
        answer: &mut Option<Answer>,
    ) -> Result<Option<Selection>, Issue> {
        let state = &self.session.state;
        if cmd.context().is_some_and(|c| c != state.context) {
            return Err(Issue::Stale);
        }
        if self.handoff
            && !matches!(
                cmd,
                Command::Read {} | Command::Hide {} | Command::Exit {} | Command::Pause {}
            )
        {
            return Err(Issue::Busy);
        }
        match cmd {
            Command::Read {} | Command::Exit {} => {}
            Command::Hide {} => {
                self.cancel_pair();
                (self.notify)(Event::Hide);
            }
            Command::Recheck {} => {
                let previous = platform::previous();
                if self.session.check_previous(previous).is_err() {
                    self.report = None;
                }
            }
            Command::Pause {} => {
                self.cancel_pair();
                if self.session.state.stage.active() {
                    self.report = None;
                    self.session.halt(Stage::Paused);
                }
            }
            Command::Cancel {} => {
                self.cancel_pair();
                if self.updating.is_some() {
                    self.clear_update();
                }
            }
            Command::Retry {} => self.session.retry(self.now())?,
            Command::Pair(c) => self.pair(c, answer)?,
            Command::Forget { .. } => self.forget()?,
            Command::Rules { excluded, .. } => {
                ready(!state.stage.active() && self.pairing.is_none())?;
                self.save(
                    Profile {
                        excluded,
                        ..self.session.profile.clone()
                    },
                    false,
                )?;
                self.session.state.context += 1;
            }
            Command::Preview { scope, example } => {
                return Ok(Some(privacy::example(&scope, example)));
            }
            Command::Start { scope, minutes, .. } => self.start(scope, minutes)?,
            Command::Withdraw { item, .. } => self.withdraw(item)?,
            Command::Settings { prefs, .. } => {
                ready(self.pairing.is_none())?;
                let prior = state.prefs;
                self.save(
                    Profile {
                        prefs,
                        ..self.session.profile.clone()
                    },
                    false,
                )?;
                if prefs.channel != prior.channel {
                    self.clear_update();
                }
                if prefs.interval != prior.interval && self.session.state.stage == Stage::Confirmed
                {
                    self.session.regular(self.now());
                }
                self.session.state.context += 1;
            }
            Command::Migrate { apply } => {
                ready(!state.stage.active() && self.pairing.is_none())?;
                if state.locked_credential {
                    return Err(Issue::Secret);
                }
                let migrated = self.store.migration(apply)?;
                self.session.state.legacy = migrated.migration.unwrap_or(Legacy::None);
                self.session.state.prior_features.clear();
                self.session.set_profile(migrated);
                self.session.state.context += 1;
            }
            Command::Startup { enabled } => {
                if !state.windows {
                    return Err(Issue::Unavailable);
                }
                let result = platform::set_startup(enabled);
                self.session.state.startup = platform::startup();
                result?;
                if self.session.state.startup != enabled {
                    return Err(Issue::Storage);
                }
            }
            Command::CheckUpdate {} => self.update(Action::Check, answer)?,
            Command::Download {} => self.update(Action::Download, answer)?,
            Command::Install {} => self.update(Action::Install, answer)?,
            Command::Rollback {} => self.update(Action::Rollback, answer)?,
        }
        Ok(None)
    }

    pub(super) fn request(&mut self, request: Request) -> bool {
        let Request { command, answer } = request;
        let reading = matches!(command, Command::Read {} | Command::Preview { .. });
        let exit = matches!(command, Command::Exit {});
        let mut answer = Some(answer);
        let result = self.apply(command, &mut answer);
        if matches!(result, Err(Issue::Storage | Issue::Secret)) {
            self.session.state.storage_warning = true;
        }
        if !reading && !exit {
            self.publish();
        }
        if let Some(answer) = answer {
            self.respond(answer, result);
        }
        exit
    }
}
