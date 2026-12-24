//! Pairing and consent must be separate actions. The trial runs on the same
//! selection function as capture, with no platform capture object in scope.
use super::{
    widgets::{Target, Tone::*, *},
    *,
};
use egui::accesskit::{Action, ActionData, ActionRequest, TreeId};
use neko_core::privacy::{example, example_subject};

#[derive(Clone, Copy, PartialEq)]
enum Field {
    Origin,
    User,
    Secret,
    Rule,
}
impl Field {
    fn limit(self) -> usize {
        match self {
            Self::Origin => 255,
            Self::User | Self::Rule => 128,
            Self::Secret => 2048,
        }
    }
    fn overflow(self, raw: &str) -> bool {
        raw.encode_utf16().count() > self.limit()
    }
    fn id(self, generation: u64) -> Id {
        Id::new(("input", generation, self as u8))
    }
    fn control(self, desk: &Desk) -> Id {
        let id = self.id(desk.generation);
        match self {
            Self::User => id.with(desk.pairing.address_revision),
            Self::Secret => id.with(desk.pairing.account_revision),
            _ => id,
        }
    }
    fn label(self, login: bool) -> &'static str {
        match self {
            Self::Origin => "服务地址",
            Self::User => "用户名",
            Self::Secret if login => "密码",
            Self::Secret => "设备密钥",
            Self::Rule => "程序文件名",
        }
    }
}

fn not_single_line(value: &str) -> bool {
    value
        .chars()
        .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
}

impl Pairing {
    // A password manager can retain the ID of an edit after the user
    // switches service or account. Never accept a write for the old form.
    fn edited(&mut self, field: Field) {
        if field == Field::Origin {
            self.address_revision = self.address_revision.wrapping_add(1);
            self.user.zeroize();
        }
        if matches!(field, Field::Origin | Field::User) {
            self.account_revision = self.account_revision.wrapping_add(1);
            self.secret.zeroize();
            self.remember = false;
        }
    }
}

impl Desk {
    // Handle the native text replacement directly, before egui clones the
    // input into frame history. SetValue never submits or activates a button.
    pub fn replace_accessible_value(
        &mut self,
        request: ActionRequest,
        state: &Snapshot,
    ) -> Option<Id> {
        let Some(ActionData::Value(value)) = request.data else {
            return None;
        };
        let mut text = Zeroizing::new(value.into_string());
        if request.action != Action::SetValue
            || request.target_tree != TreeId::ROOT
            || self.busy
            || state.connecting
            || state.session_monitor_unavailable
            || state.storage_blocked
        {
            return None;
        }
        let field = [Field::Origin, Field::User, Field::Secret, Field::Rule]
            .into_iter()
            .find(|f| f.control(self).accesskit_id() == request.target_node)?;
        let id = field.control(self);
        let enabled = match self.place.page {
            Pair => self.opened_at == state.context && !state.paired && !state.locked_credential,
            Trial => {
                self.trial.can_edit && self.trial.context == state.context && !state.stage.active()
            }
            _ => false,
        };
        if !enabled {
            return None;
        }
        let entry = match (self.place.page, field) {
            (Pair, Field::Origin) => &mut self.pairing.address,
            (Pair, Field::User) if self.pairing.login => &mut *self.pairing.user,
            (Pair, Field::Secret) => &mut *self.pairing.secret,
            (Trial, Field::Rule) => &mut self.trial.rule,
            _ => return None,
        };
        let invalid =
            text.len() > field.limit() * 4 || field.overflow(&text) || not_single_line(&text);
        let changed = invalid || *entry != *text;
        entry.zeroize();
        if invalid {
            self.warn("输入过长或含有控制字符。请重新填写完整的单行内容。");
        } else {
            std::mem::swap(entry, &mut *text);
            self.info = None;
        }
        if changed {
            self.pairing.edited(field);
        }
        Some(id)
    }
}

impl View<'_> {
    fn input(&mut self, ui: &mut Ui, area: Rect, field: Field, enabled: bool) -> bool {
        let p = self.p;
        let name = field.label(self.d.pairing.login);
        let id = field.control(self.d);
        // TextEdit would turn line breaks into spaces, silently changing
        // a pasted password. Reject the whole value, including the old one.
        let rejected = enabled
            && ui.memory(|m| m.has_focus(id))
            && ui.input_mut(|i| {
                let count = i.events.len();
                i.events.retain_mut(|e| {
                    if let egui::Event::Paste(text) = e
                        && not_single_line(text)
                    {
                        text.zeroize();
                        return false;
                    }
                    true
                });
                count != i.events.len()
            });
        let target = match field {
            Field::Origin => &mut self.d.pairing.address,
            Field::User => &mut *self.d.pairing.user,
            Field::Secret => &mut *self.d.pairing.secret,
            Field::Rule => &mut self.d.trial.rule,
        };
        if rejected {
            target.zeroize();
        }
        let hint = if field == Field::Rule {
            "例如 Notes.exe"
        } else if field == Field::Origin && self.s.isolated {
            "http://127.0.0.1:端口"
        } else {
            ""
        };
        let label = lane(area, area.top(), 21.);
        ui.painter()
            .text(label.min, Align2::LEFT_TOP, name, bold(14.), p.ink);
        let index = caption(ui, label, name);
        let box_area = lane(area, area.top() + 26., 39.);
        ui.painter()
            .rect_filled(box_area, 8., if enabled { p.field } else { p.wash });
        let mut edit = child(ui, box_area, name);
        let mut out = egui::TextEdit::singleline(target)
            .id(id)
            .interactive(enabled)
            .font(regular(15.))
            .hint_text(hint)
            .password(field == Field::Secret)
            // Retain an overflow character. Truncating at the valid limit
            // would turn a longer pasted URL into a different valid origin.
            .char_limit(field.limit() + 1)
            .frame(egui::Frame::NONE.inner_margin(egui::Margin::symmetric(11, 8)))
            .margin(egui::Margin::symmetric(11, 6))
            .vertical_align(egui::Align::Center)
            .desired_width(box_area.width())
            .min_size(box_area.size())
            .show(&mut edit);
        // Never keep an undo history across form, account or session changes.
        out.state.clear_undoer();
        out.state.store(ui.ctx(), out.response.id);
        let r = out.response.response.labelled_by(index);
        ui.ctx().accesskit_node_builder(r.id, |node| {
            if enabled {
                node.add_action(Action::SetValue);
            } else {
                node.set_disabled();
                node.set_read_only();
            }
            if field == Field::Secret {
                // Password providers can accept a new value, never expose it.
                node.set_value("");
            }
        });
        // The pointer release on the method selector counts as a click
        // outside a newly created edit. Focus it after egui processes that
        // release, without carrying the event into the next frame.
        if self.d.pairing.focus_method_input
            && enabled
            && matches!(field, Field::User | Field::Secret)
        {
            self.d.pairing.focus_method_input = false;
            r.request_focus();
        }
        if r.gained_focus() {
            ui.scroll_to_rect(area.expand2(vec2(0., 4.)), None);
        }
        if rejected || r.changed() {
            self.d.pairing.edited(field);
            if rejected {
                self.d
                    .warn("输入过长或含有控制字符。请重新填写完整的单行内容。");
                r.request_focus();
                ui.ctx().request_repaint();
            } else {
                self.d.info = None;
            }
        }
        let pen = if r.has_focus() {
            Stroke::new(2_f32, p.focus)
        } else {
            Stroke::new(1_f32, p.field_edge)
        };
        ui.painter()
            .rect_stroke(box_area, 8., pen, StrokeKind::Inside);
        #[cfg(test)]
        self.d.hits.push((name.into(), box_area, enabled));
        // The next edit is rendered in the same frame. Do not let it
        // receive this Enter again and immediately surrender focus.
        enabled
            && !rejected
            && r.lost_focus()
            && ui.input_mut(|i| i.consume_key(Modifiers::NONE, Key::Enter))
    }

    pub(super) fn pair(&mut self, ui: &mut Ui, area: Rect) -> f32 {
        let p = self.p;
        let enabled = !self.s.connecting && !self.d.busy;
        let mut y = area.top();
        y += paragraph(
            ui,
            lane(area, y, 40.),
            if self.d.pairing.login && self.s.isolated {
                "隔离试用，请使用测试账号。登录会发送账号、密码、会话标识和客户端版本，再用电脑名称、系统和设备指纹换取密钥。不会保存密码。"
            } else if self.d.pairing.login {
                "登录会发送账号、密码、会话标识和客户端版本，再用电脑名称、系统和设备指纹换取密钥。不会保存密码。"
            } else if self.s.isolated {
                "隔离试用。只向本机发送测试密钥和合成指纹，验证后仍需确认。"
            } else {
                "将向下方服务发送设备密钥和指纹。验证后，仍需你确认才会开始分享。"
            },
            regular(14.),
            p.ink,
        ) + 16.;
        if self.s.storage_warning {
            y += paragraph(
                ui,
                lane(area, y, 72.),
                "设置有异常，请重新填写信任的服务地址，分享前核对排除名单。",
                regular(14.),
                p.alert,
            ) + 12.;
        }
        if self.input(ui, lane(area, y, 65.), Field::Origin, enabled) {
            let next = if self.d.pairing.login {
                Field::User
            } else {
                Field::Secret
            };
            ui.memory_mut(|m| m.request_focus(next.control(self.d)));
        }
        y += 81.;
        if let Some(login) = self.tabs(
            ui,
            lane(area, y, 41.),
            &[(false, "设备密钥"), (true, "账号登录")],
            self.d.pairing.login,
            enabled,
        ) {
            // Reject delayed replacements addressed to the previous form.
            self.d.generation = self.d.generation.wrapping_add(1);
            self.d.pairing.login = login;
            self.d.pairing.edited(Field::Origin);
            self.d.pairing.focus_method_input = true;
        }
        y += 57.;
        let login = self.d.pairing.login;
        if login {
            if self.input(ui, lane(area, y, 65.), Field::User, enabled) {
                ui.memory_mut(|m| m.request_focus(Field::Secret.control(self.d)));
            }
            y += 79.;
        }
        if self.input(ui, lane(area, y, 65.), Field::Secret, enabled) {
            self.connect(ui);
        }
        y += 74.;
        let disclosure = if login {
            "配对后仍需确认分享范围。服务可能会在你的账号下创建或绑定设备。"
        } else {
            "可在服务的设备管理中找到密钥。已绑定其他设备的密钥不会被接管。"
        };
        y += paragraph(ui, lane(area, y, 40.), disclosure, regular(13.), p.soft) + 16.;
        if self.s.can_save {
            let note = "仅当前 Windows 账户可用，重启后分享仍关闭。";
            let height = self.choice_height(ui, area.width(), note);
            if self.choice(
                ui,
                lane(area, y, height),
                "在本机记住设备密钥",
                note,
                self.d.pairing.remember,
                enabled,
            ) {
                self.d.pairing.remember = !self.d.pairing.remember;
            }
            y += height;
        } else {
            y += paragraph(
                ui,
                lane(area, y, 40.),
                "此环境不保存密钥，退出后需重新配对。",
                regular(13.),
                p.soft,
            ) + 12.;
        }
        line(ui, lane(area, y + 5., 0.), p.rule);
        y += 20.;
        self.art.glyph(
            ui.painter(),
            pos2(area.left() + 9., y + 9.),
            16.,
            "lock",
            p.soft,
        );
        let mut note = lane(area, y, 40.);
        note.set_left(area.left() + 26.);
        y + paragraph(
            ui,
            note,
            if self.s.isolated {
                "隔离试用只允许本机地址，请使用测试账号和密钥。"
            } else {
                "只连接你信任的服务。服务可能记录访问地址。"
            },
            regular(13.),
            p.soft,
        )
    }

    pub(super) fn connect(&mut self, ui: &mut Ui) {
        if self.s.connecting || self.d.busy || self.d.action.is_some() {
            return;
        }
        let pa = &mut self.d.pairing;
        if Field::Origin.overflow(&pa.address) {
            self.d
                .warn("服务地址过长，请核对完整地址。最多 255 个字符。");
            ui.memory_mut(|m| m.request_focus(Field::Origin.id(self.d.generation)));
            return;
        }
        let Ok(origin) = validate::service_endpoint(pa.address.trim(), self.s.isolated) else {
            self.d.warn(if self.s.isolated {
                "隔离试用只允许本机地址 127.0.0.1 或 [::1]。"
            } else {
                "请填写 HTTPS 服务地址，不要附带账号或路径。"
            });
            ui.memory_mut(|m| m.request_focus(Field::Origin.id(self.d.generation)));
            return;
        };
        if pa.login && Field::User.overflow(&pa.user) {
            self.d.warn("用户名过长，请核对账号。");
            ui.memory_mut(|m| m.request_focus(Field::User.control(self.d)));
            return;
        }
        if pa.login && pa.user.trim().is_empty() {
            self.d.warn("请填写用户名。");
            ui.memory_mut(|m| m.request_focus(Field::User.control(self.d)));
            return;
        }
        if Field::Secret.overflow(&pa.secret) {
            self.d.warn("输入过长，请核对完整密钥或密码。");
            ui.memory_mut(|m| m.request_focus(Field::Secret.control(self.d)));
            return;
        }
        if pa.secret.is_empty() || (!pa.login && !validate::valid_key(&pa.secret)) {
            let msg = if pa.login {
                "请填写密码。"
            } else {
                "请填写完整密钥，去掉空格。"
            };
            self.d.warn(msg);
            ui.memory_mut(|m| m.request_focus(Field::Secret.control(self.d)));
            return;
        }
        let cmd = Command::Pair(PairCommand {
            endpoint: origin,
            method: if pa.login { Method::Login } else { Method::Key },
            user: if pa.login {
                pa.user.trim().to_string()
            } else {
                String::new()
            },
            secret: std::mem::take(&mut pa.secret),
            remember: self.s.can_save && pa.remember,
            context: self.d.opened_at,
        });
        pa.user.zeroize();
        if validate::validate(&cmd).is_err() {
            self.d.fail(Issue::Invalid);
            return;
        }
        self.d.send(cmd, Finish::Verified);
    }

    pub(super) fn consent(&mut self, ui: &mut Ui, area: Rect) -> f32 {
        let s = self.s;
        let p = self.p;
        let mut y = self.destination(ui, area, area.top());
        let note = format!(
            "每 {} 发送一次。CPU 和内存读数始终留在本机。",
            period(s.prefs.interval)
        );
        y += paragraph(ui, lane(area, y, 50.), &note, regular(14.), p.ink) + 12.;
        if s.windows && !s.isolated {
            y += paragraph(
                ui,
                lane(area, y, 46.),
                "先勾选设备状态，再按需选择标题和截图。",
                regular(13.),
                p.soft,
            ) + 11.;
        }
        if s.prefs.interval == 300 {
            y += paragraph(
                ui,
                lane(area, y, 44.),
                "间隔 5 分钟时，网页可能短暂显示离线。",
                regular(13.),
                p.alert,
            ) + 11.;
        }
        let editable = !self.d.busy && self.d.grant.context == s.context;
        for (item, name, note) in [
            (
                Item::All,
                "设备状态",
                "在线或离开、电源、版本和会话标识。验证时会发送设备指纹。",
            ),
            (
                Item::Title,
                "应用与窗口标题",
                "包括文档名等私密文字。服务可能记录使用时段。",
            ),
            (
                Item::Screen,
                "屏幕截图",
                "只发主屏 16 × 10 色块保护图，仍可能透露配色和布局。",
            ),
        ] {
            let grant = &self.d.grant;
            let checked = match item {
                Item::All => grant.basic,
                Item::Title => grant.scope.title,
                Item::Screen => grant.scope.screen,
            };
            let enabled =
                editable && (item == Item::All || s.windows && !s.isolated && grant.basic);
            let height = self.choice_height(ui, area.width(), note);
            if self.choice(ui, lane(area, y, height), name, note, checked, enabled) {
                let grant = &mut self.d.grant;
                match item {
                    Item::All => {
                        grant.basic = !grant.basic;
                        if !grant.basic {
                            grant.scope.screen = false;
                            grant.scope.title = false;
                        }
                    }
                    Item::Title => grant.scope.title = !checked,
                    Item::Screen => grant.scope.screen = !checked,
                }
            }
            y += height + 5.;
        }
        if !s.windows || s.isolated {
            y += paragraph(
                ui,
                lane(area, y, 60.),
                if s.isolated {
                    "隔离试用不读取应用标题和屏幕，可使用合成桌面试算。"
                } else {
                    "仅 Windows 版能分享应用与保护图。可先使用合成桌面试算。"
                },
                regular(13.),
                p.soft,
            ) + 14.;
        }
        line(ui, lane(area, y, 0.), p.rule);
        let count = self.d.grant.scope.excluded.len();
        let desc = if self.d.grant.scope.excluded != s.scope.excluded {
            if count == 0 {
                "待保存 · 清空排除名单".into()
            } else {
                format!("待保存 · 排除 {count} 个应用")
            }
        } else if count == 0 {
            "尚未排除应用".into()
        } else {
            format!("已排除 {count} 个应用")
        };
        if editable {
            self.link(
                ui,
                lane(area, y, 64.),
                "排除应用与试算",
                &desc,
                "shield",
                Trial,
            );
        } else {
            text(
                ui,
                pos2(area.left(), y + 32.),
                Align2::LEFT_CENTER,
                &desc,
                regular(14.),
                p.soft,
            );
        }
        y += 64.;
        line(ui, lane(area, y, 0.), p.rule);
        y += 14.;
        text(
            ui,
            pos2(area.left(), y),
            Align2::LEFT_TOP,
            "自动停止",
            bold(14.),
            p.ink,
        );
        y += 26.;
        let limits = [
            (0, "手动"),
            (15, "15 分钟"),
            (30, "30 分钟"),
            (60, "60 分钟"),
        ];
        if let Some(minutes) = self.tabs(
            ui,
            lane(area, y, 42.),
            &limits,
            self.d.grant.minutes,
            editable,
        ) {
            self.d.grant.minutes = minutes;
        }
        y += 54.;
        y + paragraph(
            ui,
            lane(area, y, 60.),
            if self.d.tray_unavailable {
                "最小化后继续分享，点 × 退出。重连时先只发设备状态。停发后网页可能仍显示在线，已有内容不会自动删除。"
            } else {
                "收回托盘后继续分享。重连时先只发设备状态。停发后网页可能仍显示在线，已有内容不会自动删除。"
            },
            regular(13.),
            p.soft,
        )
    }

    pub(super) fn access(&mut self, ui: &mut Ui, area: Rect) -> f32 {
        let s = self.s;
        let p = self.p;
        let active = s.stage.active();
        let mut y = self.destination(ui, area, area.top());
        let note = if active {
            "撤回单项后，其余内容继续按当前范围分享。"
        } else {
            "当前没有发送。再次开始前需重新勾选。"
        };
        y += paragraph(ui, lane(area, y, 50.), note, regular(14.), p.ink) + 13.;
        for (item, name, allowed, description, action) in [
            (
                Item::All,
                "设备状态",
                active,
                "在线或离开、电源、版本与会话，验证时发送指纹",
                "基础项",
            ),
            (
                Item::Title,
                "应用与窗口标题",
                s.scope.title,
                "可能包括文档名称和使用时段",
                "撤回标题",
            ),
            (
                Item::Screen,
                "屏幕截图",
                s.scope.screen,
                "只允许主屏 16 × 10 保护图",
                "撤回截图",
            ),
        ] {
            let note = if active && allowed {
                description
            } else if item == Item::All {
                "已停发"
            } else if allowed {
                "已停发，可清除本次选择"
            } else {
                "关闭"
            };
            line(ui, lane(area, y, 0.), p.rule);
            let mut body = lane(area, y + 13., 40.);
            body.set_right(area.right() - 86.);
            text(ui, body.min, Align2::LEFT_TOP, name, bold(14.), p.ink);
            let height = paragraph(
                ui,
                lane(body, body.top() + 23., 50.),
                note,
                regular(13.),
                p.soft,
            ) + 49.;
            let button = rect(area.right() - 78., y + (height - 37.) / 2., 78., 37.);
            if allowed && item == Item::All {
                text(
                    ui,
                    button.right_center() - vec2(8., 0.),
                    Align2::RIGHT_CENTER,
                    action,
                    regular(13.),
                    p.soft,
                );
            } else if allowed {
                if self.button(ui, button, Target::new(action, "", Danger)) {
                    let msg = if item == Item::Title {
                        "已撤回应用与标题。"
                    } else {
                        "已停发新截图，旧图可能仍可见。"
                    };
                    self.d.send(
                        Command::Withdraw {
                            item,
                            context: s.context,
                        },
                        Finish::Alert(msg),
                    );
                }
            } else {
                self.art.glyph(
                    ui.painter(),
                    button.right_center() - vec2(13., 0.),
                    17.,
                    "lock",
                    p.soft,
                );
            }
            y += height;
        }
        line(ui, lane(area, y, 0.), p.rule);
        self.link(
            ui,
            lane(area, y, 62.),
            "隐私试算",
            &format!("已排除 {} 个应用", s.scope.excluded.len()),
            "shield",
            Trial,
        );
        y += 78.;
        if let Some(deadline) = s.until.filter(|_| active) {
            let overdue = deadline <= self.now;
            let note = if overdue {
                "已到停止时间，停发尚未确认。请手动暂停。".to_owned()
            } else {
                format!("分享将在 {} 停止。", stamp(deadline, self.now))
            };
            y += paragraph(
                ui,
                lane(area, y, 40.),
                &note,
                bold(14.),
                if overdue { p.alert } else { p.soft },
            ) + 9.;
        }
        y + paragraph(
            ui,
            lane(area, y, 60.),
            "暂停会停止后续发送，已发内容仍可能送达。撤回不会删除旧图，网页可能仍显示在线或沿用旧版开关。",
            regular(13.),
            p.soft,
        )
    }

    fn sample(&self, ui: &mut Ui, frame: Rect, texture: Option<&egui::TextureHandle>, label: &str) {
        let p = self.p;
        let painter = ui.painter().with_clip_rect(ui.clip_rect().intersect(frame));
        if let Some(texture) = texture {
            painter.image(texture.id(), frame, rect(0., 0., 1., 1.), Color32::WHITE);
        } else {
            painter.rect_filled(frame, 5., p.wash);
            self.art.glyph(
                &painter,
                frame.center() - vec2(0., 10.),
                22.,
                "shield",
                p.accent,
            );
            painter.text(
                frame.center() + vec2(0., 13.),
                Align2::CENTER_CENTER,
                "不附图",
                bold(13.),
                p.ink,
            );
        }
        painter.rect_stroke(frame, 2., Stroke::new(1_f32, p.edge), StrokeKind::Inside);
        text(
            ui,
            frame.center_bottom() + vec2(0., 6.),
            Align2::CENTER_TOP,
            label,
            regular(13.),
            p.soft,
        );
    }

    pub(super) fn trial_rules_changed(&self, linked: bool) -> bool {
        let baseline = if linked {
            &self.d.grant.scope
        } else {
            &self.s.scope
        };
        self.d.trial.can_edit && self.d.trial.scope.excluded != baseline.excluded
    }

    pub(super) fn trial(&mut self, ui: &mut Ui, area: Rect) -> f32 {
        let p = self.p;
        let mut y = area.top();
        let short = area.height() < 430.;
        let status = if self.s.stage.active() {
            "分享任务照常继续，试算不改变授权。"
        } else {
            "本版本当前未分享，试算不会开启分享。"
        };
        y += paragraph(ui, lane(area, y, 42.), status, bold(14.), p.ink) + 3.;
        y += paragraph(
            ui,
            lane(area, y, 42.),
            "只用合成画面试算，示例不会上传。",
            regular(14.),
            p.ink,
        ) + if short { 5. } else { 12. };
        let half = area.width() / 2.;
        for (i, (name, on)) in [
            ("模拟允许标题", self.d.trial.scope.title),
            ("模拟允许截图", self.d.trial.scope.screen),
        ]
        .into_iter()
        .enumerate()
        {
            let cell = rect(area.left() + i as f32 * half, y, half, 31.);
            if self.choice(ui, cell, name, "", on, true) {
                if i == 0 {
                    self.d.trial.scope.title = !on;
                } else {
                    self.d.trial.scope.screen = !on;
                }
            }
        }
        y += if short { 35. } else { 42. };
        let image_top = y + if short { 78. } else { 59. };
        let max_width = ((area.bottom() - image_top - 27.) * 1.6).clamp(120., 193.);
        let w = (half - 18.).min(max_width);
        let h = w * 10. / 16.;
        let x = area.center().x;
        let source_frame = rect(x - w - 18., image_top, w, h);
        if let Some(chosen) = scene::activate(ui, source_frame, self.d.trial.example) {
            self.d.trial.example = chosen;
        }
        let values = [
            (Example::Regular, "编辑器"),
            (Example::Notes, "便笺"),
            (Example::Untitled, "无标题"),
            (Example::Unavailable, "未识别"),
        ];
        if let Some(chosen) = self.tabs(ui, lane(area, y, 42.), &values, self.d.trial.example, true)
        {
            self.d.trial.example = chosen;
        }
        let trial = &self.d.trial;
        let mut result = example(&trial.scope, trial.example);
        let source = scene::texture(ui, trial.example, false);
        let output = if result.screen == Frame::Mosaic {
            let image = source
                .as_ref()
                .and_then(|_| scene::texture(ui, trial.example, true));
            if image.is_none() {
                result.screen = Frame::Unavailable;
            }
            image
        } else {
            None
        };
        let verdict_top = if short { y + 50. } else { image_top + h + 37. };
        y = image_top;
        self.sample(ui, source_frame, source.as_ref(), "点选合成窗口");
        if source.is_some() {
            scene::mark(ui, source_frame, trial.example);
        }
        self.art
            .glyph(ui.painter(), pos2(x, y + h / 2.), 17., "arrow", p.quiet);
        self.sample(ui, rect(x + 18., y, w, h), output.as_ref(), "试算结果");
        y += h + 37.;
        let verdict = format!(
            "{}  ·  {}",
            title(result.title),
            image(result.screen, ImageResult::None)
        );
        let denied = result.title == Title::Excluded || result.screen == Frame::Excluded;
        let mut note = match example_subject(&trial.scope, trial.example) {
            None => "无法识别前台，跳过标题和整张图。".into(),
            Some((name, _)) if denied => format!("{name} 命中排除名单。"),
            Some((name, caption)) if result.title == Title::Shared => {
                format!("{name} · {caption}。")
            }
            Some((name, "")) => format!("{name} 没有窗口标题。"),
            Some((name, _)) => format!("模拟前台为 {name}。"),
        };
        if output.is_some() {
            note.push_str("16 × 10 色块仍可能透露配色和布局。");
        }
        // One stable polite announcement includes the subject even when
        // switching examples leaves the category labels identical.
        let heading = ui
            .painter()
            .layout(verdict.clone(), bold(15.), p.ink, area.width());
        let bounds = Rect::from_min_size(pos2(area.left(), verdict_top), heading.size());
        ui.painter().galley(bounds.min, heading, p.ink);
        y = y.max(bounds.bottom() + 6.);
        let detail = ui
            .painter()
            .layout(note.clone(), regular(13.), p.soft, area.width());
        ui.painter()
            .galley(pos2(area.left(), y), detail.clone(), p.soft);
        let id = Id::new(("trial-decision", self.d.generation));
        ui.interact(bounds, id, Sense::hover()).widget_info(|| {
            WidgetInfo::labeled(WidgetType::Label, true, format!("{verdict}。{note}"))
        });
        ui.ctx().accesskit_node_builder(id, |node| {
            node.set_live(egui::accesskit::Live::Polite);
        });
        y += detail.size().y + 16.;
        line(ui, lane(area, y, 0.), p.rule);
        y += 15.;
        text(
            ui,
            pos2(area.left(), y),
            Align2::LEFT_TOP,
            "排除应用",
            bold(16.),
            p.ink,
        );
        let linked = self.d.stack.last().is_some_and(|v| v.page == Consent);
        let changed = self.trial_rules_changed(linked);
        let badge = match (changed, linked, self.d.busy) {
            (_, _, true) => "正在保存 · ",
            (true, true, _) => "待采用 · ",
            (true, false, _) => "待保存 · ",
            _ => "",
        };
        text(
            ui,
            pos2(area.right(), y + 2.),
            Align2::RIGHT_TOP,
            &format!("{badge}{} 个", trial.scope.excluded.len()),
            regular(13.),
            p.soft,
        );
        y += 28.;
        y += paragraph(
            ui,
            lane(area, y, 50.),
            "按前台程序文件名排除，同名程序一起生效。命中时跳过标题和整张保护图，设备状态仍可发送。前台在副屏时也只取主屏，后台或并排窗口仍可能入图。",
            regular(13.),
            p.soft,
        ) + 11.;
        let editable = self.d.trial.can_edit
            && !self.s.stage.active()
            && !self.d.busy
            && self.d.trial.context == self.s.context;
        if editable {
            let mut edit = lane(area, y, 65.);
            edit.set_right(area.right() - 85.);
            let submitted = self.input(ui, edit, Field::Rule, true);
            let add = self.button(
                ui,
                rect(area.right() - 76., y + 26., 76., 39.),
                Target::new("添加", "plus", Quiet),
            );
            if submitted || add {
                self.append();
                ui.memory_mut(|m| m.request_focus(Field::Rule.id(self.d.generation)));
            }
            y += 81.;
            if changed {
                let hint = if linked {
                    "采用后，确认开始时才会保存。返回箭头或 Esc 会放弃本页名单改动。"
                } else {
                    "返回箭头或 Esc 会放弃本页名单改动。"
                };
                y += paragraph(ui, lane(area, y, 42.), hint, regular(13.), p.soft) + 8.;
            }
        } else {
            y += paragraph(
                ui,
                lane(area, y, 40.),
                if self.d.busy {
                    "正在保存排除名单…"
                } else if self.s.storage_blocked {
                    "设置读取受阻，排除名单暂时只读。"
                } else if self.s.session_monitor_unavailable {
                    "锁屏检测不可用，排除名单暂时只读。"
                } else if self.s.locked_credential {
                    "请先处理受锁凭据。"
                } else if self.s.stage.active() {
                    "请先暂停，再重新打开试算调整名单。"
                } else {
                    "请重新打开试算，再调整排除名单。"
                },
                regular(13.),
                p.soft,
            ) + 9.;
        }
        let mut remove = None;
        for i in 0..self.d.trial.scope.excluded.len() {
            let rule = &self.d.trial.scope.excluded[i];
            let mut name = lane(area, y + 10., 40.);
            if editable {
                name.set_right(area.right() - 60.);
            }
            let h = paragraph(ui, name, rule, regular(14.), p.ink) + 22.;
            if editable {
                let target = rect(area.right() - 50., y + (h - 33.) / 2., 50., 33.);
                let label = format!("移除 {rule}");
                let r = self.hit(ui, target, &label, true, None);
                if r.hovered() {
                    ui.painter().rect_filled(target, 6., p.wash);
                }
                ui.painter().text(
                    target.center(),
                    Align2::CENTER_CENTER,
                    "移除",
                    regular(13.),
                    p.danger,
                );
                self.ring(ui, &r);
                if r.clicked() {
                    remove = Some(i);
                }
            }
            y += h;
            line(ui, lane(area, y, 0.), p.rule);
        }
        if let Some(i) = remove {
            self.d.trial.scope.excluded.remove(i);
            ui.memory_mut(|m| m.request_focus(Field::Rule.id(self.d.generation)));
        }
        y
    }

    fn append(&mut self) {
        let rule = self.d.trial.rule.as_str();
        let list = &mut self.d.trial.scope.excluded;
        if Field::Rule.overflow(&self.d.trial.rule) || !validate::valid_rule(rule) {
            self.d
                .warn("请填完整文件名，如 Notes.exe。不要包含路径或隐藏字符。");
        } else if list.len() >= 64 {
            self.d.warn("最多可排除 64 个程序，请先移除不需要的项目。");
        } else if list.iter().any(|v| v.to_lowercase() == rule.to_lowercase()) {
            self.d.warn("该程序已在排除名单。");
        } else {
            list.push(rule.into());
            let scope = &self.d.trial.scope;
            for kind in [Example::Regular, Example::Notes, Example::Untitled] {
                let matched = example_subject(scope, kind)
                    .is_some_and(|(name, _)| name.eq_ignore_ascii_case(rule));
                if matched {
                    self.d.trial.example = kind;
                    break;
                }
            }
            self.d.trial.rule.clear();
        }
    }

    pub(super) fn finish_trial(&mut self, link: bool) {
        let t = &self.d.trial;
        if t.context != self.s.context {
            self.d.reset();
            self.d.fail(Issue::Stale);
            return;
        }
        if t.can_edit && !t.rule.is_empty() {
            self.d.warn("请先添加这个名称，或清空输入。");
            return;
        }
        if link {
            self.d.grant.scope.excluded = t.scope.excluded.clone();
        } else if t.can_edit && t.scope.excluded != self.s.scope.excluded {
            self.d.send(
                Command::Rules {
                    excluded: t.scope.excluded.clone(),
                    context: t.context,
                },
                Finish::Back,
            );
            return;
        }
        self.d.back(self.s);
    }
}
