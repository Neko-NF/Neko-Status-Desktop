//! Pairing and consent must be separate actions. The trial runs on the same
//! selection function as capture, with no platform capture object in scope.
use super::{
    widgets::{Target, Tone::*, *},
    *,
};
use egui::accesskit::{Action, ActionData, ActionRequest, TreeId};
use neko_core::privacy::example;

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
        {
            return None;
        }
        let field = [Field::Origin, Field::User, Field::Secret, Field::Rule]
            .into_iter()
            .find(|f| f.id(self.generation).accesskit_id() == request.target_node)?;
        let id = field.id(self.generation);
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
        entry.zeroize();
        if text.len() > field.limit() * 4
            || field.overflow(&text)
            || text.chars().any(char::is_control)
        {
            self.warn("输入过长或含有控制字符。请重新填写完整的单行内容。");
        } else {
            std::mem::swap(entry, &mut *text);
            self.info = None;
        }
        Some(id)
    }
}

impl View<'_> {
    fn input(&mut self, ui: &mut Ui, area: Rect, field: Field, enabled: bool) -> bool {
        let p = self.p;
        let name = field.label(self.d.pairing.login);
        let target = match field {
            Field::Origin => &mut self.d.pairing.address,
            Field::User => &mut *self.d.pairing.user,
            Field::Secret => &mut *self.d.pairing.secret,
            Field::Rule => &mut self.d.trial.rule,
        };
        let hint = if field == Field::Rule {
            "例如 Notes.exe"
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
            .id(field.id(self.d.generation))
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
        if r.gained_focus() {
            r.scroll_to_me(None);
        }
        if r.changed() {
            self.d.info = None;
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
        enabled && r.lost_focus() && ui.input(|i| i.key_pressed(Key::Enter))
    }

    pub(super) fn pair(&mut self, ui: &mut Ui, area: Rect) -> f32 {
        let p = self.p;
        let enabled = !self.s.connecting && !self.d.busy;
        let mut y = area.top();
        y += paragraph(
            ui,
            lane(area, y, 40.),
            if self.d.pairing.login {
                "登录会发送账号、密码、会话标识和客户端版本，再用电脑名称、系统和设备指纹换取密钥。不会保存密码。"
            } else {
                "将向下方服务发送设备密钥和指纹。验证后，仍需你确认才会开始分享。"
            },
            regular(14.),
            p.ink,
        ) + 16.;
        if self.input(ui, lane(area, y, 65.), Field::Origin, enabled) {
            let next = if self.d.pairing.login {
                Field::User
            } else {
                Field::Secret
            };
            ui.memory_mut(|m| m.request_focus(next.id(self.d.generation)));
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
            self.d.pairing.secret.zeroize();
            self.d.pairing.user.zeroize();
            let next = if login { Field::User } else { Field::Secret };
            ui.memory_mut(|m| m.request_focus(next.id(self.d.generation)));
        }
        y += 57.;
        let login = self.d.pairing.login;
        if login {
            if self.input(ui, lane(area, y, 65.), Field::User, enabled) {
                ui.memory_mut(|m| m.request_focus(Field::Secret.id(self.d.generation)));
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
            "只连接你信任的服务。服务可能记录访问地址。",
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
        let Ok(origin) = validate::endpoint(pa.address.trim()) else {
            self.d.warn("请填写 HTTPS 服务地址，不要附带账号或路径。");
            ui.memory_mut(|m| m.request_focus(Field::Origin.id(self.d.generation)));
            return;
        };
        if pa.login && Field::User.overflow(&pa.user) {
            self.d.warn("用户名过长，请核对账号。");
            ui.memory_mut(|m| m.request_focus(Field::User.id(self.d.generation)));
            return;
        }
        if pa.login && pa.user.trim().is_empty() {
            self.d.warn("请填写用户名。");
            ui.memory_mut(|m| m.request_focus(Field::User.id(self.d.generation)));
            return;
        }
        if Field::Secret.overflow(&pa.secret) {
            self.d.warn("输入过长，请核对完整密钥或密码。");
            ui.memory_mut(|m| m.request_focus(Field::Secret.id(self.d.generation)));
            return;
        }
        if pa.secret.is_empty() || (!pa.login && !validate::valid_key(&pa.secret)) {
            let msg = if pa.login {
                "请填写密码。"
            } else {
                "请填写完整密钥，去掉空格。"
            };
            self.d.warn(msg);
            ui.memory_mut(|m| m.request_focus(Field::Secret.id(self.d.generation)));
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
            let enabled = editable && (item == Item::All || s.windows && grant.basic);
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
        if !s.windows {
            y += paragraph(
                ui,
                lane(area, y, 60.),
                "仅 Windows 版能分享应用与保护图。可先使用合成桌面试算。",
                regular(13.),
                p.soft,
            ) + 14.;
        }
        line(ui, lane(area, y, 0.), p.rule);
        let count = self.d.grant.scope.excluded.len();
        let desc = if count == 0 {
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
            "手动模式持续到暂停或退出。停发与撤回不会删除服务端已有内容。再次分享需重新核对。",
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
                "暂停",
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
            if allowed {
                let tone = if item == Item::All { Plain } else { Danger };
                if self.button(ui, button, Target::new(action, "", tone)) {
                    if item == Item::All {
                        self.d.pause();
                    } else {
                        let msg = if item == Item::Title {
                            "已撤回应用与标题。"
                        } else {
                            "已撤回屏幕截图。"
                        };
                        self.d.send(
                            Command::Withdraw {
                                item,
                                context: s.context,
                            },
                            Finish::Alert(msg),
                        );
                    }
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
            "暂停会立即取消在途操作。已经发出的内容可能仍被服务接收，撤回不能清除对方保存的旧图或记录。",
            regular(13.),
            p.soft,
        )
    }

    // The illustration contains only a synthetic note and overlapping windows.
    // Draw the allowed result cell by cell so there is no real desktop input,
    // hidden capture or original screenshot behind a translucent overlay.
    fn sample(&self, ui: &mut Ui, frame: Rect, result: Option<Frame>) {
        let p = self.p;
        let palette = if self.contrast {
            [
                p.paper, p.ink, p.paper, p.ink, p.paper, p.ink, p.paper, p.ink,
            ]
        } else {
            [
                Color32::from_rgb(167, 195, 231),
                Color32::from_rgb(245, 248, 254),
                Color32::from_rgb(255, 220, 158),
                Color32::from_rgb(202, 217, 240),
                Color32::from_rgb(238, 176, 102),
                Color32::from_rgb(65, 98, 163),
                Color32::from_rgb(153, 180, 222),
                Color32::from_rgb(124, 154, 198),
            ]
        };
        let painter = ui.painter().with_clip_rect(ui.clip_rect().intersect(frame));
        let u = frame.width() / 16.;
        let v = frame.height() / 10.;
        let section = |x: f32, y: f32, w: f32, h: f32| {
            rect(frame.left() + x * u, frame.top() + y * v, w * u, h * v)
        };
        match result {
            Some(Frame::Mosaic) => {
                let grid = [
                    b"0000000000000000",
                    b"0111111112222000",
                    b"0133333312442000",
                    b"0133333312222000",
                    b"0111115555555500",
                    b"0133335666666500",
                    b"0111115666666500",
                    b"0000005555555500",
                    b"0000000000000000",
                    b"7777777777777777",
                ];
                for (j, row) in grid.iter().enumerate() {
                    for (i, n) in row.iter().enumerate() {
                        painter.rect_filled(
                            section(i as f32, j as f32, 1., 1.).expand(0.35),
                            0,
                            palette[(n - b'0') as usize],
                        );
                    }
                }
            }
            None => {
                painter.rect_filled(frame, 5., palette[0]);
                painter.rect_filled(section(1., 1., 8., 6.), 4., palette[1]);
                painter.rect_filled(section(9.5, 1., 3.5, 3.), 3., palette[2]);
                painter.rect_filled(section(10., 1.8, 2., 0.3), 1., palette[4]);
                for i in 0..4 {
                    painter.rect_filled(
                        section(1.8, 2. + i as f32 * 1.1, 5.4 - i as f32 * 0.5, 0.28),
                        1.,
                        palette[3],
                    );
                }
                painter.rect_filled(section(6., 4.1, 8., 3.9), 4., palette[5]);
                painter.rect_filled(section(6.6, 5.1, 6.8, 2.3), 2., palette[6]);
                painter.rect_filled(section(0., 9., 16., 1.), 0., palette[7]);
            }
            _ => {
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
        }
        painter.rect_stroke(frame, 2., Stroke::new(1_f32, p.edge), StrokeKind::Inside);
        let name = if result.is_some() {
            "模拟结果，未发送"
        } else {
            "合成桌面"
        };
        text(
            ui,
            frame.center_bottom() + vec2(0., 6.),
            Align2::CENTER_TOP,
            name,
            regular(13.),
            p.soft,
        );
    }

    pub(super) fn trial(&mut self, ui: &mut Ui, area: Rect) -> f32 {
        let p = self.p;
        let mut y = area.top();
        y += paragraph(
            ui,
            lane(area, y, 60.),
            "只使用合成画面。不会查看电脑内容或发送数据。",
            regular(14.),
            p.ink,
        ) + 12.;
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
        y += 42.;
        let values = [
            (Example::Regular, "编辑器"),
            (Example::Private, "排除示例"),
            (Example::Unavailable, "无法识别"),
        ];
        if let Some(chosen) = self.tabs(ui, lane(area, y, 42.), &values, self.d.trial.example, true)
        {
            self.d.trial.example = chosen;
        }
        let result = example(&self.d.trial.scope, self.d.trial.example);
        y += 59.;
        let w = (half - 18.).min(193.);
        let h = w * 10. / 16.;
        let x = area.center().x;
        self.sample(ui, rect(x - w - 18., y, w, h), None);
        self.art
            .glyph(ui.painter(), pos2(x, y + h / 2.), 17., "arrow", p.quiet);
        self.sample(ui, rect(x + 18., y, w, h), Some(result.screen));
        y += h + 37.;
        let verdict = format!(
            "{}  ·  {}",
            title(result.title),
            image(result.screen, ImageResult::None)
        );
        y += paragraph(ui, lane(area, y, 48.), &verdict, bold(15.), p.ink) + 9.;
        if self.d.trial.example == Example::Private && self.d.trial.scope.excluded.is_empty() {
            y += paragraph(
                ui,
                lane(area, y, 40.),
                "尚未排除任何程序。此处使用 Notes.exe。",
                regular(13.),
                p.alert,
            ) + 9.;
        }
        y += 10.;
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
        y += 28.;
        y += paragraph(
            ui,
            lane(area, y, 50.),
            "只检查前台程序。命中时跳过标题和整张保护图，设备状态仍可发送。无法遮挡后台或并排窗口。",
            regular(13.),
            p.soft,
        ) + 11.;
        let editable =
            self.d.trial.can_edit && !self.d.busy && self.d.trial.context == self.s.context;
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
        } else {
            y += paragraph(
                ui,
                lane(area, y, 40.),
                if self.s.session_monitor_unavailable {
                    "锁屏检测不可用，排除名单暂时只读。"
                } else if self.s.locked_credential {
                    "请先处理受锁凭据。"
                } else {
                    "请先暂停，再重新打开试算调整名单。"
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
        let rule = self.d.trial.rule.trim();
        let list = &mut self.d.trial.scope.excluded;
        if Field::Rule.overflow(&self.d.trial.rule) || !validate::valid_rule(rule) {
            self.d.warn("请只填程序文件名，例如 Notes.exe，不含目录。");
        } else if list.len() >= 64 {
            self.d.warn("最多可排除 64 个程序，请先移除不需要的项目。");
        } else if list.iter().any(|v| v.to_lowercase() == rule.to_lowercase()) {
            self.d.warn("该程序已在排除名单。");
        } else {
            list.push(rule.into());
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
        if t.can_edit && !t.rule.trim().is_empty() {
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
