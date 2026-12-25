//! Transient interaction state. None of this type is serialized. The service
//! alone owns grants, credentials, persistence, retries and upload clocks.
mod home;
mod migration;
mod panels;
mod privacy;
mod scene;
#[cfg(test)]
mod tests;
mod widgets;

use crate::{
    art::{Art, Palette, bold, regular},
    presentation::*,
};
use egui::{
    Align2, Color32, Context, FontId, Id, Key, Modifiers, Pos2, Rect, Response, Sense, Stroke,
    StrokeKind, Ui, UiBuilder, WidgetInfo, WidgetType, pos2, vec2,
};
use neko_core::{model::*, validate};
use zeroize::{Zeroize, Zeroizing};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Default)]
pub enum Route {
    #[default]
    Home,
    History,
    Preferences,
    Pair,
    Consent,
    Trial,
    Access,
    Forget,
    Handoff,
    ImportReview,
    Updates,
    Install,
    Rollback,
    Help,
}
use Route::*;

impl Route {
    fn title(self) -> &'static str {
        match self {
            Home => "窗台",
            History => "分享记录",
            Preferences => "设置",
            Pair => "连接服务",
            Consent => "核对分享范围",
            Trial => "隐私试算",
            Access => "查看与撤回",
            Forget => "管理配对",
            Handoff => "旧版交接",
            ImportReview => "核对导入内容",
            Updates => "版本与更新",
            Install => "准备安装",
            Rollback => "回退上一版本",
            Help => "快捷键与托盘",
        }
    }
}

#[derive(Default)]
struct Pairing {
    address: String,
    login: bool,
    focus_method_input: bool,
    // Dependent UIA controls expire when their destination changes.
    address_revision: u64,
    account_revision: u64,
    user: Zeroizing<String>,
    secret: Zeroizing<String>,
    remember: bool,
}

#[derive(Default)]
struct Grant {
    basic: bool,
    scope: Scope,
    minutes: u16,
    context: u64,
}

struct TrialData {
    scope: Scope,
    context: u64,
    example: Example,
    rule: String,
    can_edit: bool,
}
impl Default for TrialData {
    fn default() -> Self {
        Self {
            scope: Scope::default(),
            context: 0,
            example: Example::Regular,
            rule: String::new(),
            can_edit: false,
        }
    }
}

#[derive(Clone, Copy)]
pub enum Finish {
    Stay,
    LoginItem,
    Reviewed,
    Verified,
    Linked,
    Installer,
    Home(&'static str),
    Back,
    Paused,
    Alert(&'static str),
}

pub enum Effect {
    Send(Command, Finish),
    Hide,
    Exit,
}

#[derive(Default)]
struct Place {
    page: Route,
    offset: f32,
    origin: Option<Id>,
    expanded: bool,
}
#[derive(Default)]
pub struct Desk {
    place: Place,
    stack: Vec<Place>,
    restore: bool,
    focus_back: bool,
    recover_choice: bool,
    pub generation: u64,
    pairing: Pairing,
    grant: Grant,
    reveal_address: bool,
    trial: TrialData,
    migration: Option<MigrationReview>,
    confirmed_source: bool,
    opened_at: u64,
    info: Option<(&'static str, bool)>,
    tray_unavailable: bool,
    action: Option<Effect>,
    pub busy: bool,
    accepting: bool,
    last_row: Option<u64>,
    rail_y: f32,
    rail_last: Option<u64>,
    #[cfg(test)]
    pub hits: Vec<(String, Rect, bool)>,
}

impl Desk {
    pub fn tray_lost(&mut self) {
        self.tray_unavailable = true;
        if self.info.is_none() {
            self.warn("系统托盘不可用，点 × 将退出。");
        }
    }
    fn notice(&mut self, value: &'static str) {
        self.info = Some((value, false));
    }
    fn warn(&mut self, value: &'static str) {
        self.info = Some((value, true));
    }
    pub fn fail(&mut self, issue: Issue) {
        self.busy = false;
        self.accepting = false;
        if self.place.page == Pair {
            // Verification already discarded both the password and account.
            // Put the first blank field back in view for a manual retry.
            self.pairing.focus_method_input = true;
        }
        self.warn(reason(issue));
    }
    fn committed(&self) -> bool {
        self.accepting || (self.busy && matches!(self.place.page, Install | Rollback))
    }
    pub fn sensitive(&self) -> bool {
        matches!(
            self.place.page,
            Pair | Consent | Trial | Forget | ImportReview
        )
    }
    fn send(&mut self, cmd: Command, finish: Finish) {
        if !self.busy
            || matches!(
                cmd,
                Command::Pause {}
                    | Command::Withdraw { .. }
                    | Command::Cancel {}
                    | Command::CancelPair { .. }
                    | Command::Forget { .. }
            )
        {
            self.info = None;
            self.action = Some(Effect::Send(cmd, finish));
        }
    }
    fn request(&mut self, cmd: Command) {
        self.send(cmd, Finish::Stay);
    }
    fn pause(&mut self) {
        self.send(Command::Pause {}, Finish::Paused);
    }
    fn retire(&mut self) {
        self.pairing = Pairing::default();
        self.migration = None;
        self.confirmed_source = false;
        self.info = None;
        self.busy = false;
        self.accepting = false;
        self.generation = self.generation.wrapping_add(1);
        self.restore = true;
        self.focus_back = false;
        self.recover_choice = false;
    }
    fn reset(&mut self) {
        self.retire();
        self.stack.clear();
        self.grant = Grant::default();
        self.trial = TrialData::default();
        self.place = Place::default();
    }
    fn interrupt(&self) -> Option<Command> {
        match self.place.page {
            Pair if self.busy => Some(Command::CancelPair {
                context: self.opened_at,
            }),
            Consent if self.busy => Some(Command::Pause {}),
            _ => None,
        }
    }
    pub fn hidden(&mut self) -> Option<Command> {
        let command = self.interrupt();
        if self.committed() && matches!(self.place.page, Install | Rollback) {
            return None;
        }
        let durable = matches!(self.place.page, Home | Preferences | History);
        let mut page = std::mem::take(&mut self.place);
        self.reset();
        self.action = None;
        if durable {
            page.origin = None;
            self.place = page;
            if self.place.page != Home {
                self.stack.push(Place::default());
            }
        }
        command
    }
    fn begin(&mut self, s: &Snapshot) {
        if !s.stage.active() {
            let route = if s.session_monitor_unavailable || s.storage_blocked {
                Preferences
            } else if s.locked_credential || s.stage == Stage::Denied {
                Forget
            } else if s.previous != Previous::Clear {
                Handoff
            } else if s.paired {
                Consent
            } else {
                Pair
            };
            self.enter(route, s);
        }
    }
    fn enter(&mut self, next: Route, s: &Snapshot) {
        if next == self.place.page {
            return;
        }
        if self.committed() {
            return;
        }
        if let Some(cmd) = self.interrupt() {
            self.request(cmd);
        }
        self.retire();
        match next {
            Pair if !s.storage_warning => {
                self.pairing.address =
                    validate::service_endpoint(&s.endpoint, s.isolated).unwrap_or_default();
            }
            Consent => {
                self.grant = Grant {
                    scope: Scope {
                        excluded: s.scope.excluded.clone(),
                        ..Scope::default()
                    },
                    context: s.context,
                    ..Grant::default()
                }
            }
            Trial => {
                let scope = if self.place.page == Consent {
                    self.grant.scope.clone()
                } else if self.place.page == Access || s.stage.active() {
                    s.scope.clone()
                } else {
                    Scope {
                        title: true,
                        screen: true,
                        excluded: s.scope.excluded.clone(),
                    }
                };
                self.trial = TrialData {
                    scope,
                    context: s.context,
                    can_edit: !s.stage.active()
                        && !s.locked_credential
                        && !s.storage_blocked
                        && !s.session_monitor_unavailable,
                    ..TrialData::default()
                };
            }
            _ => {}
        }
        self.opened_at = s.context;
        self.last_row = None;
        self.stack.push(std::mem::replace(
            &mut self.place,
            Place {
                page: next,
                ..Place::default()
            },
        ));
        if self.stack.len() > 8 {
            self.stack.remove(0);
        }
    }
    fn back(&mut self, s: &Snapshot) {
        if self.committed() {
            return;
        }
        if self.place.page == Home {
            self.action = Some(Effect::Hide);
            return;
        }
        if let Some(command) = self.interrupt() {
            self.action = Some(Effect::Send(command, Finish::Stay));
        }
        self.retire();
        self.place = self.stack.pop().unwrap_or_default();
        self.last_row = None;
        if self.place.page == Consent && self.grant.context != s.context {
            self.reset();
            self.fail(Issue::Stale);
        }
    }
    pub fn complete(&mut self, generation: u64, after: Finish, reply: Reply) -> Option<Effect> {
        if generation != self.generation {
            return None;
        }
        self.busy = false;
        self.accepting = false;
        // A saving row is briefly disabled. Return to it on either outcome
        // unless the user navigated away or has already focused another control.
        self.recover_choice =
            matches!(after, Finish::Stay | Finish::LoginItem) && self.place.page == Preferences;
        if let Some(err) = reply.issue {
            if self.place.page == ImportReview || matches!(after, Finish::Reviewed) {
                if self.place.page == ImportReview {
                    self.back(&reply.state);
                }
                match err {
                    Issue::Stale => self.warn("设置已变化。请重新核对导入内容。"),
                    Issue::Legacy => self.warn("无法完整导入，请检查旧设置和排除名单。"),
                    other => self.fail(other),
                }
                return None;
            }
            if matches!(after, Finish::LoginItem)
                && matches!(err, Issue::Storage | Issue::Unavailable)
            {
                self.warn("未能更改登录项。请核对 Windows 启动应用设置和账户权限。");
                return None;
            }
            if self.place.page == Forget && matches!(err, Issue::Storage | Issue::Secret) {
                // Forget revokes the in-memory context before attempting the
                // disk write. Do not replace that failure with a stale notice.
                self.reset();
                self.warn(if reply.state.saved {
                    "已停止分享，密钥可能仍在本机。请检查写入权限，再重试移除。"
                } else {
                    "已停止分享，未能保存变更。请检查磁盘空间和写入权限。"
                });
                return None;
            }
            if err == Issue::Stale {
                self.reset();
            } else if self.place.page == Pair {
                self.opened_at = reply.state.context;
            }
            self.fail(err);
            return None;
        }
        match after {
            Finish::Stay | Finish::LoginItem => {}
            Finish::Reviewed => self.show_review(reply),
            Finish::Verified => {
                if self.place.page == Pair
                    && reply.state.connecting
                    && self.opened_at == reply.state.context
                {
                    self.accepting = true;
                    return Some(Effect::Send(
                        Command::AcceptPair {
                            context: self.opened_at,
                        },
                        Finish::Linked,
                    ));
                }
                self.reset();
                self.fail(Issue::Stale);
            }
            Finish::Linked => {
                self.reset();
                if reply.state.paired {
                    self.enter(Consent, &reply.state);
                } else {
                    self.fail(Issue::Stale);
                }
            }
            Finish::Installer => self.busy = true,
            Finish::Home(msg) => {
                self.reset();
                self.notice(msg);
            }
            Finish::Back => self.back(&reply.state),
            Finish::Paused => {
                if matches!(self.place.page, Access | Trial | Consent) {
                    self.reset();
                }
                if self.place.page != Home && !reply.state.stage.active() {
                    self.notice("已暂停，不会自动恢复。");
                }
            }
            Finish::Alert(msg) => {
                // A revoked field has lost its button. Move to a neutral
                // target so Enter cannot withdraw the adjacent permission.
                self.focus_back = self.place.page == Access;
                self.notice(msg);
            }
        }
        None
    }

    fn shortcuts(&mut self, ctx: &Context, s: &Snapshot) -> bool {
        let key = |key| ctx.input_mut(|i| i.consume_key(Modifiers::CTRL, key));
        if key(Key::Q) {
            self.action = Some(Effect::Exit);
        } else if key(Key::W) {
            self.action = Some(Effect::Hide);
        } else if key(Key::Period) {
            if self.place.page == Consent && self.busy {
                self.back(s);
            } else if s.stage.active() {
                self.pause();
            }
        } else if key(Key::Comma) && self.place.page == Home {
            self.enter(Preferences, s);
        } else if key(Key::H) && self.place.page == Home {
            self.enter(History, s);
        } else if key(Key::Enter) && self.place.page == Home {
            self.begin(s);
        } else if ctx.input_mut(|i| i.consume_key(Modifiers::NONE, Key::Escape)) {
            self.back(s);
        } else {
            return false;
        }
        ctx.request_repaint();
        true
    }

    pub fn render(
        &mut self,
        ui: &mut Ui,
        art: &mut Art,
        s: &Snapshot,
        now: u64,
        contrast: Option<Palette>,
    ) -> Option<Effect> {
        #[cfg(test)]
        self.hits.clear();
        let ctx = ui.ctx().clone();
        art.check_text(&ctx, s, &self.trial.rule, &self.pairing.user);
        let dark = match s.prefs.theme {
            Theme::Light => false,
            Theme::Dark => true,
            Theme::System => ctx.global_style().visuals.dark_mode,
        };
        let head = heading(s, now);
        let p = contrast.unwrap_or_else(|| Palette::new(dark, head.warning));
        let colors = if p.dark {
            egui::Visuals::dark()
        } else {
            egui::Visuals::light()
        };
        let style = ui.style_mut();
        style.visuals = colors;
        style.visuals.override_text_color = Some(p.ink);
        style.visuals.extreme_bg_color = p.field;
        style.visuals.selection.bg_fill = p.action;
        style.visuals.selection.stroke = Stroke::new(1_f32, p.on);
        style.visuals.text_cursor.blink = false;
        style.animation_time = 0.;
        if s.prefs.reduced {
            style.scroll_animation = egui::style::ScrollAnimation::none();
        }
        style.spacing.item_spacing = vec2(0., 0.);
        style.spacing.scroll.floating = true;
        style.spacing.scroll.bar_width = 5.;
        if (s.session_monitor_unavailable || s.storage_blocked)
            && (matches!(
                self.place.page,
                Pair | Consent | Updates | Install | Rollback | ImportReview
            ) || (self.place.page == Trial && self.trial.can_edit))
        {
            self.reset();
            if s.storage_blocked {
                self.warn("原设置未完整读取，请先检查文件。");
            } else {
                self.fail(Issue::SessionMonitor);
            }
        }
        // An old confirmation must never retarget the currently paired
        // service or pretend it can still remove the previous pairing.
        if self.place.page == Forget && !self.busy && self.opened_at != s.context {
            self.back(s);
            self.warn("配对或分享状态已变，请重新打开管理配对。");
        }
        if self.place.page == ImportReview
            && !self.busy
            && (self.opened_at != s.context || s.stage.active())
        {
            self.back(s);
            self.warn("设置已变化。请重新核对导入内容。");
        }
        self.shortcuts(&ctx, s);
        // Keep the complete frame on screen while a keyboard command is
        // pending, including Ctrl+. on a slow host.
        let priority = self.action.take();
        if priority.is_some() {
            ui.disable();
        }
        let area = ui.max_rect();
        let before = self.generation;
        let home = self.place.page == Home;
        let wide = home && area.width() >= 860.;
        let width = area.width().min(if wide {
            1100.
        } else if home {
            745.
        } else {
            640.
        });
        let mut frame = Rect::from_center_size(area.center(), vec2(width, area.height()));
        ui.painter().rect_filled(area, 0, p.wash);
        if let Some((note, error)) = self.info {
            let galley = ui.painter().layout(
                note.into(),
                regular(13.),
                if error { p.alert } else { p.accent },
                width - 48.,
            );
            let height = galley.size().y + 16.;
            let message =
                Rect::from_min_max(frame.left_bottom() - vec2(0., height), frame.right_bottom());
            frame.set_bottom(frame.bottom() - height);
            ui.painter()
                .rect_filled(message, 0, if error { p.advice } else { p.tint });
            ui.painter()
                .galley(message.min + vec2(20., 8.), galley, p.ink);
            let alert = ui.interact(message, Id::new("notice"), Sense::click());
            alert.widget_info(|| {
                WidgetInfo::labeled(WidgetType::Button, true, format!("{note} 点击关闭提示"))
            });
            // Keep the existing dismiss action and its name. Announce
            // static feedback without taking focus from a running task.
            ctx.accesskit_node_builder(alert.id, |node| {
                node.set_live(if error {
                    egui::accesskit::Live::Assertive
                } else {
                    egui::accesskit::Live::Polite
                });
            });
            art.glyph(
                ui.painter(),
                message.right_center() - vec2(15., 0.),
                16.,
                "close",
                if alert.hovered() { p.ink } else { p.soft },
            );
            if alert.has_focus() {
                ui.painter().rect_stroke(
                    message.shrink(2.),
                    4.,
                    Stroke::new(2_f32, p.focus),
                    StrokeKind::Inside,
                );
            }
            if alert.clicked() {
                self.info = None;
                ctx.request_repaint();
            }
        }
        let mut left = frame;
        if wide {
            left.set_width((width * 0.55).round());
        }
        let pad = (left.width() * 0.055).clamp(18., 36.).round();
        ui.painter().rect_filled(left, 0, p.paper);
        let recover =
            std::mem::take(&mut self.recover_choice) && ctx.memory(|m| m.focused().is_none());
        let focus = (self.restore || recover)
            .then_some(self.place.origin)
            .flatten();
        let mut view = View {
            d: self,
            s,
            art,
            now,
            p,
            head,
            pad,
            contrast: contrast.is_some(),
            focus,
        };
        if home {
            view.home(ui, left, wide);
            if wide {
                view.rail(ui, Rect::from_min_max(left.right_top(), frame.max));
            }
        } else {
            view.panel(ui, left);
        }
        if before != self.generation || self.action.is_some() {
            ctx.request_repaint();
        } else {
            self.restore = false;
        }
        priority.or(self.action.take())
    }
}

struct View<'a> {
    d: &'a mut Desk,
    s: &'a Snapshot,
    art: &'a mut Art,
    now: u64,
    p: Palette,
    head: Head,
    pad: f32,
    contrast: bool,
    focus: Option<Id>,
}
