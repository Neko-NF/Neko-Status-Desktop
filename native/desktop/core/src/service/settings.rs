//! Capability handlers. Sensitive commands carry the consent context shown
//! when the editor opened, so an old window cannot approve a new destination.
use super::{
    actor::{Actor, Confirmation, Linked, Operation, Payload},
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

    fn save_grant(
        &mut self,
        profile: Profile,
        pending: Option<&Confirmation>,
    ) -> Result<(), Issue> {
        if self.session.state.locked_credential {
            return Err(Issue::Secret);
        }
        self.store.write_if(&profile, || {
            self.signals.borrow().permits(self.power)?;
            if pending.is_some_and(|held| held.remaining(self.now()) == 0) {
                return Err(Issue::Stale);
            }
            Ok(())
        })?;
        self.session.set_profile(profile);
        Ok(())
    }

    fn pair(&mut self, mut c: PairCommand, answer: &mut Option<Answer>) -> Result<(), Issue> {
        ready(self.session.auth.is_none() && !self.session.state.connecting)?;
        if self.session.state.locked_credential {
            return Err(Issue::Secret);
        }
        self.store.check_pairing(&self.session.profile)?;
        if c.remember && !self.session.state.can_save {
            return Err(Issue::Secret);
        }
        c.endpoint = validate::service_endpoint(&c.endpoint, self.session.state.isolated)?;
        self.signals.borrow().permits(self.power)?;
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

    fn drop_pair(&mut self) -> Option<Answer> {
        self.confirmation = None;
        self.session.state.connecting = false;
        self.pairing.take().map(|op| op.answer)
    }

    pub(super) fn cancel_pair(&mut self) {
        if self.session.state.connecting {
            self.session.state.context += 1;
            if let Some(answer) = self.drop_pair() {
                self.respond(answer, Err(Issue::Cancelled));
            }
        }
    }

    pub(super) fn invalidate_pair(&mut self) {
        // A cancelled form can race ahead of its Pair command. Close that
        // generation even if it has not reached the actor yet. Never touch
        // an accepted pairing or an unrelated update.
        if self.session.auth.is_none() && !self.session.state.connecting {
            self.session.state.context += 1;
        } else {
            self.cancel_pair();
        }
    }

    fn reduction_floor(&self, context: u64) -> u64 {
        self.dismissed
            .filter(|&(_, end)| end == context)
            .map_or(context, |(start, _)| start)
    }

    pub(super) fn discard_drafts(&mut self) {
        if self.session.state.stage.active() {
            return;
        }
        let floor = self.reduction_floor(self.session.state.context);
        if self.session.auth.is_some() {
            // The existing device key survives. A Start prepared for this
            // device before hiding must not survive with it.
            self.session.state.context += 1;
        } else {
            self.invalidate_pair();
        }
        self.dismissed = Some((floor, self.session.state.context));
    }

    pub(super) fn finish_pair(&mut self, outcome: Result<Linked, Issue>) {
        let Some(Operation { answer, .. }) = self.pairing.take() else {
            return;
        };
        let result = outcome.and_then(|link| {
            // A native dismissal can race the final poll of the HTTP
            // response. Never issue a new confirmation after that boundary.
            let gate = self.signals.borrow();
            gate.permits(self.power)?;
            // Do not expose the new destination or write a profile here.
            self.confirmation = Some(Confirmation::new(link, self.now()));
            Ok(None)
        });
        if result.is_err() {
            self.session.state.connecting = false;
            self.session.state.context += 1;
        }
        self.publish();
        self.respond(answer, result);
    }

    fn accept_pair(&mut self) -> Result<(), Issue> {
        let pending = self.confirmation.take().ok_or(Issue::Busy)?;
        self.session.state.connecting = false;
        if pending.remaining(self.now()) == 0 {
            self.session.state.context += 1;
            return Err(Issue::Stale);
        }
        let link = &pending.link;
        let profile = Profile {
            endpoint: link.origin.clone(),
            key: link.remember.then(|| link.key.clone()),
            ..self.session.profile.clone()
        };
        if let Err(issue) = self
            .store
            .check_pairing(&self.session.profile)
            .and_then(|()| self.save_grant(profile, Some(&pending)))
        {
            self.session.state.context += 1;
            return Err(issue);
        }
        let link = pending.link;
        self.session.paired(link.origin, link.key, link.remember);
        Ok(())
    }

    fn forget(&mut self) -> Result<(), Issue> {
        let cancelled = self.drop_pair();
        self.report = None;
        // Revoke in memory even if the disk is unavailable. Keep the warning
        // visible until it has actually become safe to forget on restart.
        self.session.forget_local();
        if let Some(answer) = cancelled {
            self.respond(answer, Err(Issue::Cancelled));
        }
        self.save(self.session.profile.clone(), true)?;
        self.session.state.saved = false;
        self.session.state.locked_credential = false;
        Ok(())
    }

    fn start(&mut self, scope: Scope, minutes: u16) -> Result<(), Issue> {
        let state = &self.session.state;
        if self.store.storage_blocked() {
            return Err(Issue::Storage);
        }
        if self.session.auth.is_none() || state.stage == Stage::Denied {
            return Err(Issue::Denied);
        }
        ready(!state.stage.active() && !state.connecting)?;
        validate::service_endpoint(&state.endpoint, state.isolated)?;
        if (!state.windows || state.isolated) && (scope.title || scope.screen) {
            return Err(Issue::Unavailable);
        }
        self.session.check_previous(platform::previous())?;
        if self.session.profile.excluded != scope.excluded {
            self.save_grant(
                Profile {
                    excluded: scope.excluded.clone(),
                    ..self.session.profile.clone()
                },
                None,
            )?;
        }
        // Serialize only the in-memory grant with lock/dismissal. The
        // previous-client check and optional save can both take time.
        let gate = self.signals.borrow();
        gate.permits(self.power)?;
        self.session.start(scope, minutes, self.now());
        Ok(())
    }

    fn pause(&mut self) {
        self.invalidate_pair();
        if self.session.auth.is_some() && self.session.state.stage != Stage::Denied {
            // Pause may reach us before a Start already issued by the UI.
            // Halt rotates the context even when there is no active POST.
            self.report = None;
            self.session.halt(Stage::Paused);
        }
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
        if !s.windows || s.isolated {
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
        interrupted: bool,
    ) -> Result<Option<Payload>, Issue> {
        let state = &self.session.state;
        let floor = match cmd {
            Command::Withdraw { .. } => self
                .session
                .granted_at
                .unwrap_or_else(|| self.reduction_floor(state.context)),
            Command::Forget { .. } => self.reduction_floor(state.context),
            _ => state.context,
        };
        if cmd
            .context()
            .is_some_and(|c| !(floor..=state.context).contains(&c))
        {
            return Err(Issue::Stale);
        }
        let reducing = matches!(
            cmd,
            Command::Read {}
                | Command::Hide {}
                | Command::Exit {}
                | Command::Pause {}
                | Command::CancelPair { .. }
                | Command::Withdraw { .. }
                | Command::Forget { .. }
        );
        if !reducing {
            if self.handoff {
                return Err(Issue::Busy);
            }
            if interrupted
                && !matches!(
                    cmd,
                    Command::Cancel {} | Command::Preview { .. } | Command::Recheck {}
                )
            {
                return Err(if state.session_monitor_unavailable {
                    Issue::SessionMonitor
                } else {
                    Issue::Cancelled
                });
            }
        }
        match cmd {
            Command::Read {} | Command::Exit {} => {}
            Command::Hide {} => {
                // Client::submit has already signalled the form boundary.
                (self.notify)(Event::Hide);
            }
            Command::Recheck {} => {
                self.session.set_startup(platform::startup_status());
                let previous = platform::previous();
                if self.session.check_previous(previous).is_err() {
                    self.report = None;
                }
            }
            Command::Pause {} => self.pause(),
            Command::CancelPair { .. } => self.invalidate_pair(),
            Command::AcceptPair { .. } => self.accept_pair()?,
            Command::Cancel {} => {
                self.cancel_pair();
                if self.updating.is_some() {
                    self.clear_update();
                }
            }
            Command::Retry {} => self.session.retry(self.now())?,
            Command::Pair(c) => {
                if let Err(issue) = self.pair(c, answer) {
                    if issue != Issue::Busy {
                        self.session.state.context += 1;
                    }
                    return Err(issue);
                }
            }
            Command::Forget { .. } => self.forget()?,
            Command::Rules { excluded, .. } => {
                ready(!state.stage.active() && !state.connecting)?;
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
                return Ok(Some(Payload::Preview(privacy::example(&scope, example))));
            }
            Command::Start { scope, minutes, .. } => self.start(scope, minutes)?,
            Command::Withdraw { item, .. } => self.withdraw(item)?,
            Command::Settings { prefs, .. } => {
                ready(!state.connecting)?;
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
            Command::ReviewMigration { context } => {
                ready(!state.stage.active() && !state.connecting)?;
                if state.locked_credential {
                    return Err(Issue::Secret);
                }
                let review = self.store.review_migration(context)?;
                self.signals.borrow().permits(self.power)?;
                return Ok(Some(Payload::Migration(review)));
            }
            Command::Migrate {
                apply,
                review_id,
                context,
            } => {
                ready(!state.stage.active() && !state.connecting)?;
                if state.locked_credential {
                    return Err(Issue::Secret);
                }
                let migrated = self.store.migration(apply, &review_id, context, || {
                    self.signals.borrow().permits(self.power)
                })?;
                self.session.state.legacy = migrated.migration.unwrap_or(Legacy::None);
                self.session.state.prior_features.clear();
                self.session.set_profile(migrated);
                self.session.state.context += 1;
            }
            Command::Startup { enabled } => {
                if !state.windows || state.isolated {
                    return Err(Issue::Unavailable);
                }
                let result = platform::set_startup(enabled);
                self.session.set_startup(platform::startup_status());
                result?;
                if self.session.state.startup_problem.is_some()
                    || self.session.state.startup != enabled
                {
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

    pub(super) fn request(&mut self, request: Request, current: Control) -> bool {
        // Registration can fail between polling the control channel and
        // dequeuing the first UI request. Return the reason immediately.
        self.observe_monitor(current);
        let Request {
            command,
            answer,
            admission,
        } = request;
        let reading = matches!(
            command,
            Command::Read {} | Command::Preview { .. } | Command::ReviewMigration { .. }
        );
        let login_edit = matches!(command, Command::Startup { .. });
        let exit = matches!(command, Command::Exit {});
        let mut answer = Some(answer);
        let interrupted = admission.is_none()
            || admission != current.admission()
            || admission != self.power.admission();
        let result = self.apply(command, &mut answer, interrupted);
        // A failed login registration does not imply a damaged profile.
        if !login_edit && matches!(result, Err(Issue::Storage | Issue::Secret)) {
            self.session.state.storage_warning = true;
            self.session.state.storage_blocked = self.store.storage_blocked();
        }
        if (!reading || matches!(result, Err(Issue::Storage | Issue::Secret))) && !exit {
            self.publish();
        }
        if let Some(answer) = answer {
            self.respond(answer, result);
        }
        exit
    }

    /// Control::quit can beat requests already accepted by the FIFO. Once the
    /// receiver is closed, only reductions may run. No operation can change
    /// the destination, so reductions from the same displayed context stay
    /// valid even if an earlier pause rotated the live context.
    pub(super) async fn drain_privacy(
        &mut self,
        inbox: &mut mpsc::Receiver<Request>,
        context: u64,
    ) -> bool {
        let mut revoked = false;
        let mut forgotten = None;
        let forgetting_floor = self.reduction_floor(context);
        let withdrawal_floor = self.session.granted_at.unwrap_or(forgetting_floor);
        // A submitter may have reserved a slot just as the inbox closed.
        // Account for it without waiting indefinitely for a stalled sender.
        let until = tokio::time::Instant::now() + Duration::from_millis(100);
        for _ in 0..inbox.max_capacity() {
            let input = match tokio::time::timeout_at(until, inbox.recv()).await {
                Ok(Some(input)) => input,
                Ok(None) => return revoked,
                // An outstanding reservation could itself be a revocation.
                Err(_) => return true,
            };
            let Request {
                command, answer, ..
            } = input;
            revoked |= matches!(
                command,
                Command::Pause {} | Command::Forget { .. } | Command::Withdraw { .. }
            );
            let floor = match command {
                Command::Withdraw { .. } => withdrawal_floor,
                Command::Forget { .. } => forgetting_floor,
                _ => context,
            };
            let result = if command
                .context()
                .is_some_and(|shown| !(floor..=context).contains(&shown))
            {
                Err(Issue::Stale)
            } else {
                match command {
                    Command::Pause {} => {
                        self.pause();
                        Ok(())
                    }
                    Command::Forget { .. } => *forgotten.get_or_insert_with(|| self.forget()),
                    Command::Withdraw { item, .. } => {
                        if forgotten.is_some() {
                            Ok(())
                        } else {
                            self.withdraw(item)
                        }
                    }
                    Command::CancelPair { .. } | Command::Cancel {} | Command::Exit {} => Ok(()),
                    _ => Err(Issue::Cancelled),
                }
            };
            if matches!(result, Err(Issue::Storage | Issue::Secret)) {
                self.session.state.storage_warning = true;
            }
            self.respond(answer, result.map(|_| None));
        }
        revoked
    }
}
