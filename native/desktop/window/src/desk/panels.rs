use super::{
    widgets::{Target, Tone::*, *},
    *,
};

impl View<'_> {
    pub(super) fn panel(&mut self, ui: &mut Ui, area: Rect) {
        let p = self.p;
        let s = self.s;
        let page = self.d.place.page;
        let h = if area.height() < 630. { 52. } else { 65. };
        let footer = match page {
            Preferences | Help | History | Updates => 0.,
            _ if area.height() < 570. => 62.,
            _ => 79.,
        };
        let inner = area.shrink2(vec2(self.pad, 0.));
        let head = lane(inner, area.top(), h);
        if self.button(
            ui,
            rect(inner.left() - 10., head.center().y - 19., 37., 38.),
            Target::new("返回", "back", Tool).enabled(!self.d.committed()),
        ) {
            self.d.back(s);
            return;
        }
        text(
            ui,
            head.left_center() + vec2(36., 0.),
            Align2::LEFT_CENTER,
            page.title(),
            bold(18.),
            p.ink,
        );
        if s.stage.active()
            && page != Consent
            && self.button(
                ui,
                rect(inner.right() - 87., head.center().y - 18., 87., 36.),
                Target::new("暂停分享", "pause", Plain),
            )
        {
            self.d.pause();
        }
        line(ui, lane(area, head.bottom(), 0.), p.rule);
        let body = lane(area, head.bottom(), area.height() - h - footer);
        self.scroll(ui, body, |this, ui, area| {
            let inner = area.shrink2(vec2(this.pad, 0.));
            let mut body = inner;
            body.set_top(area.top() + if area.height() < 435. { 14. } else { 20. });
            let end = match page {
                History => this.history(ui, body),
                Preferences => this.preferences(ui, body),
                Pair => this.pair(ui, body),
                Consent => this.consent(ui, body),
                Trial => this.trial(ui, body),
                ImportReview => this.migration_page(ui, body),
                Access => this.access(ui, body),
                Updates => this.updates(ui, body),
                Forget | Handoff | Help | Install | Rollback => this.explain(ui, body),
                Home => unreachable!(),
            };
            end + 20.
        });
        if page == self.d.place.page && footer > 0. {
            line(ui, lane(area, body.bottom(), 0.), p.rule);
            let row = lane(
                inner,
                body.bottom() + if footer < 70. { 10. } else { 14. },
                if footer < 70. { 41. } else { 45. },
            );
            self.footer(ui, row, page);
        }
    }
    fn footer(&mut self, ui: &mut Ui, row: Rect, page: Route) {
        let s = self.s;
        let active = s.stage.active();
        if page == ImportReview {
            self.migration_footer(ui, row);
            return;
        }
        let pair_busy = s.connecting || self.d.busy;
        let link = self.d.stack.last().is_some_and(|v| v.page == Consent);
        let primary = match page {
            Pair => Target::new(
                if self.d.accepting {
                    "正在完成配对…"
                } else if pair_busy {
                    "正在验证…"
                } else {
                    "验证并配对"
                },
                "link",
                Main,
            )
            .enabled(!pair_busy),
            Consent => Target::new(
                if self.d.busy {
                    "正在开启…"
                } else {
                    "确认并开始"
                },
                if self.d.grant.basic { "play" } else { "lock" },
                Main,
            )
            .enabled(
                !self.d.busy
                    && self.d.grant.basic
                    && s.paired
                    && !active
                    && self.d.grant.context == s.context,
            ),
            Access => Target::new("撤回全部并停发", "shield", Danger)
                .enabled(active || s.scope.title || s.scope.screen),
            Trial => Target::new(
                if self.d.busy {
                    "正在保存…"
                } else if link && self.trial_rules_changed(true) {
                    "采用名单并返回"
                } else if link {
                    "返回核对范围"
                } else if self.trial_rules_changed(false) {
                    "保存排除名单"
                } else {
                    "完成"
                },
                "",
                Main,
            )
            .enabled(!self.d.busy),
            Handoff => Target::new("返回上一级", "", Quiet),
            Forget => Target::new("移除本机配对", "", Destructive)
                .enabled(s.paired || s.locked_credential),
            Install | Rollback => Target::new(
                if self.d.busy {
                    "正在交接…"
                } else {
                    "确认并退出"
                },
                "update",
                Main,
            )
            .enabled(
                !active
                    && !self.d.busy
                    && s.windows
                    && !s.isolated
                    && (if page == Rollback {
                        s.update.phase != Phase::Manual && s.update.rollback
                    } else {
                        s.update.phase == Phase::Verified
                    }),
            ),
            _ => return,
        };
        let mut right = row;
        if matches!(page, Pair | Consent | Forget | Install | Rollback) {
            let left = rect(
                row.left(),
                row.top(),
                (row.width() - 12.) * 0.42,
                row.height(),
            );
            let secondary = match page {
                Pair if pair_busy && !self.d.accepting => "取消验证",
                Consent if self.d.busy => "立即停发",
                _ => "取消",
            };
            if self.button(
                ui,
                left,
                Target::new(secondary, "", Quiet).enabled(!self.d.committed()),
            ) {
                self.d.back(s);
                return;
            }
            right.set_left(left.right() + 12.);
        }
        if !self.button(ui, right, primary) {
            return;
        }
        match page {
            Pair => self.connect(ui),
            Consent => self.d.send(
                Command::Start {
                    scope: self.d.grant.scope.clone(),
                    minutes: self.d.grant.minutes,
                    context: self.d.grant.context,
                },
                Finish::Home("已确认范围。发送结果见分享记录。"),
            ),
            Access => self.d.send(
                Command::Withdraw {
                    item: Item::All,
                    context: s.context,
                },
                Finish::Home("已撤回全部授权，不会自动恢复。"),
            ),
            Trial => self.finish_trial(link),
            Forget => self.d.send(
                Command::Forget {
                    context: self.d.opened_at,
                },
                Finish::Home("已移除本机配对。"),
            ),
            Handoff => self.d.back(s),
            Rollback => self.d.send(Command::Rollback {}, Finish::Installer),
            Install => self.d.send(Command::Install {}, Finish::Installer),
            _ => {}
        }
    }

    fn history(&mut self, ui: &mut Ui, area: Rect) -> f32 {
        let p = self.p;
        let mut y = area.top();
        y += paragraph(ui, lane(area, y, 32.), &self.head.ack, bold(18.), p.ink) + 8.;
        if self.s.paired {
            y = self.destination(ui, area, y);
        }
        y += paragraph(
            ui,
            lane(area, y, 65.),
            "记录发送时间、内容类型和服务器确认，不保存标题或画面。重试只发送新状态。",
            regular(13.),
            p.soft,
        ) + 15.;
        line(ui, lane(area, y, 0.), p.edge);
        self.journal(ui, lane(area, y, area.height()))
    }

    pub(super) fn destination(&self, ui: &mut Ui, area: Rect, y: f32) -> f32 {
        let p = self.p;
        self.art.glyph(
            ui.painter(),
            pos2(area.left() + 8., y + 10.),
            16.,
            "link",
            p.accent,
        );
        let mut row = lane(area, y, 40.);
        row.set_left(area.left() + 24.);
        y + paragraph(ui, row, &self.s.endpoint, bold(14.), p.accent) + 14.
    }

    fn preferences(&mut self, ui: &mut Ui, area: Rect) -> f32 {
        let p = self.p;
        let s = self.s;
        let mut y = area.top();
        let heading = |ui: &mut Ui, y: f32, name: &str| {
            text(
                ui,
                pos2(area.left(), y),
                Align2::LEFT_TOP,
                name,
                bold(15.),
                p.ink,
            );
            y + 27.
        };
        if s.storage_blocked {
            y = heading(ui, y, "原设置未完整读取");
            y += paragraph(
                ui,
                lane(area, y, 100.),
                "为避免连错服务或覆盖原设置，已停用配对与分享。仍可查看本机读数和试算示例。",
                regular(14.),
                p.ink,
            ) + 12.;
            y += paragraph(
                ui,
                lane(area, y, 120.),
                "请保留原文件，检查配置目录的读写权限。若曾用较新版打开，改用原来的版本。修复后退出并重新打开 Neko。",
                regular(14.),
                p.soft,
            ) + 16.;
            if s.session_monitor_unavailable {
                y += paragraph(
                    ui,
                    lane(area, y, 60.),
                    "还需要恢复 Windows 锁屏检测。",
                    regular(14.),
                    p.alert,
                ) + 12.;
            }
            if s.paired || s.locked_credential {
                self.link(
                    ui,
                    lane(area, y, 64.),
                    "管理配对",
                    "若无法写入磁盘，移除只在本次运行生效",
                    "link",
                    Forget,
                );
                y += 68.;
            }
            if self.button(
                ui,
                lane(area, y, 42.),
                Target::new("退出 Neko", "exit", Main),
            ) {
                self.d.action = Some(Effect::Exit);
            }
            return y + 55.;
        }
        if s.session_monitor_unavailable {
            y = heading(ui, y, "无法检测锁屏");
            y += paragraph(
                ui,
                lane(area, y, 55.),
                reason(Issue::SessionMonitor),
                regular(14.),
                p.alert,
            ) + 12.;
            y += paragraph(
                ui,
                lane(area, y, 55.),
                "设置暂时只读，仍可移除配对。收起窗口不会重新检测。",
                regular(14.),
                p.soft,
            ) + 16.;
            if self.button(
                ui,
                lane(area, y, 42.),
                Target::new("退出 Neko", "exit", Main),
            ) {
                self.d.action = Some(Effect::Exit);
            }
            y += 55.;
            if s.paired || s.locked_credential {
                self.link(
                    ui,
                    lane(area, y, 57.),
                    "管理配对",
                    &s.endpoint,
                    "link",
                    Forget,
                );
                y += 57.;
            }
            return y;
        }
        if s.storage_warning {
            y = heading(ui, y, "本机设置未能读取或保存");
            y += paragraph(
                ui,
                lane(area, y, 55.),
                "请检查磁盘空间和配置目录的读写权限。保留原文件，修复后重试。",
                regular(14.),
                p.alert,
            ) + 16.;
        }
        y = heading(ui, y, "连接与隐私");
        let paired = s.paired || s.locked_credential;
        let info = if paired {
            format!(
                "{} · {}",
                s.endpoint,
                if s.locked_credential {
                    "密钥暂不可用"
                } else if s.saved {
                    "已在本机加密保存"
                } else {
                    "仅本次运行"
                }
            )
        } else {
            "用设备密钥或账号配对".into()
        };
        let label = if s.locked_credential {
            "处理受锁凭据"
        } else if paired {
            "管理配对"
        } else {
            "连接服务"
        };
        self.link(
            ui,
            lane(area, y, 57.),
            label,
            &info,
            "link",
            if paired {
                Forget
            } else if s.previous != Previous::Clear {
                Handoff
            } else {
                Pair
            },
        );
        y += 57.;
        line(ui, lane(area, y, 0.), p.rule);
        self.link(
            ui,
            lane(area, y, 57.),
            "排除应用与隐私试算",
            &format!("已排除 {} 个应用", s.scope.excluded.len()),
            "shield",
            Trial,
        );
        y += 57.;
        if s.previous != Previous::Clear
            || matches!(
                s.legacy,
                Legacy::Available | Legacy::Damaged | Legacy::Dismissed
            )
        {
            line(ui, lane(area, y, 0.), p.rule);
            self.link(
                ui,
                lane(area, y, 57.),
                "旧版交接",
                if s.previous == Previous::Clear {
                    "可选择导入旧偏好"
                } else {
                    legacy(s.previous)
                },
                "archive",
                Handoff,
            );
            y += 57.;
        }
        line(ui, lane(area, y, 0.), p.rule);
        y += 13.;
        text(
            ui,
            pos2(area.left(), y),
            Align2::LEFT_TOP,
            "发送间隔",
            bold(14.),
            p.ink,
        );
        text(
            ui,
            pos2(area.right(), y),
            Align2::RIGHT_TOP,
            &format!("当前每 {} 一次", period(s.prefs.interval)),
            regular(13.),
            p.soft,
        );
        y += 29.;
        let widths = [
            (5, "5 秒"),
            (10, "10 秒"),
            (15, "15 秒"),
            (30, "30 秒"),
            (60, "1 分"),
            (120, "2 分"),
            (300, "5 分"),
        ];
        if let Some(interval) = self.tabs(
            ui,
            lane(area, y, 40.),
            &widths,
            s.prefs.interval,
            !self.d.busy,
        ) {
            self.d.request(Command::Settings {
                prefs: neko_core::model::Preferences {
                    interval,
                    ..s.prefs
                },
                context: s.context,
            });
        }
        y += 66.;
        if s.prefs.interval == 300 {
            y += paragraph(
                ui,
                lane(area, y - 12., 44.),
                "间隔 5 分钟时，网页可能短暂显示离线。",
                regular(13.),
                p.alert,
            ) + 6.;
        }
        y = heading(ui, y, "窗口与外观");
        if let Some(theme) = self.tabs(
            ui,
            lane(area, y, 42.),
            &[
                (Theme::System, "跟随系统"),
                (Theme::Light, "浅色"),
                (Theme::Dark, "深色"),
            ],
            s.prefs.theme,
            !self.d.busy,
        ) {
            self.d.request(Command::Settings {
                prefs: neko_core::model::Preferences { theme, ..s.prefs },
                context: s.context,
            });
        }
        y += 53.;
        if self.choice(
            ui,
            lane(area, y, 51.),
            "减少动态效果",
            "窗口和图表静止时不播放动画。",
            s.prefs.reduced,
            !self.d.busy,
        ) {
            self.d.request(Command::Settings {
                prefs: neko_core::model::Preferences {
                    reduced: !s.prefs.reduced,
                    ..s.prefs
                },
                context: s.context,
            });
        }
        y += 55.;
        if s.windows && !s.isolated {
            // Focus follows the single available action when the Run value
            // changes ownership. Do not move it from any unrelated control.
            let toggle = ui.make_persistent_id((Preferences, "登录 Windows 时启动"));
            let recheck = ui.make_persistent_id((Preferences, "重新检查登录项"));
            let (from, to) = if s.startup_problem.is_some() {
                (toggle, recheck)
            } else {
                (recheck, toggle)
            };
            if self.focus == Some(from) || ui.memory(|m| m.focused() == Some(from)) {
                self.focus = Some(to);
            }
            let note = match s.startup_problem {
                Some(StartupProblem::Other) => {
                    "同名登录项已被占用。请先在原安装中关闭，或检查自定义启动项。"
                }
                Some(StartupProblem::Unavailable) => "无法读取登录项。请检查当前账户的权限后再试。",
                None if self.d.tray_unavailable => "托盘不可用时将显示窗口，不会自动分享。",
                None => "进入托盘，不会自动分享。",
            };
            let h = self.choice_height(ui, area.width(), note);
            if self.choice(
                ui,
                lane(area, y, h),
                "登录 Windows 时启动",
                note,
                s.startup,
                !self.d.busy && s.startup_problem.is_none(),
            ) {
                self.d.send(
                    Command::Startup {
                        enabled: !s.startup,
                    },
                    Finish::LoginItem,
                );
            }
            y += h;
            if s.startup_problem.is_some() {
                if self.button(
                    ui,
                    rect(area.left() + 28., y, 155., 36.),
                    Target::new("重新检查登录项", "retry", Plain).enabled(!self.d.busy),
                ) {
                    self.d.request(Command::Recheck {});
                }
                y += 43.;
            }
        }
        y = heading(ui, y + 10., "Neko Next");
        self.link(
            ui,
            lane(area, y, 54.),
            "版本与更新",
            &format!("{} · Rust", s.version),
            "update",
            Updates,
        );
        y += 56.;
        line(ui, lane(area, y, 0.), p.rule);
        self.link(
            ui,
            lane(area, y, 54.),
            "快捷键与托盘",
            if self.d.tray_unavailable {
                "最小化可继续分享，点 × 将退出"
            } else {
                "收起窗口后会继续已授权的分享"
            },
            "pc",
            Help,
        );
        y += 56.;
        line(ui, lane(area, y, 0.), p.rule);
        if self.button(
            ui,
            rect(area.left() - 5., y + 7., 108., 40.),
            Target::new("退出 Neko", "exit", Danger),
        ) {
            self.d.action = Some(Effect::Exit);
        }
        y + 50.
    }

    fn updates(&mut self, ui: &mut Ui, area: Rect) -> f32 {
        let s = self.s;
        let p = self.p;
        let mut y = area.top();
        y += paragraph(ui, lane(area, y, 36.), "Neko Next", bold(24.), p.ink);
        y += paragraph(
            ui,
            lane(area, y, 28.),
            &format!("{} · Rust", s.version),
            regular(14.),
            p.soft,
        ) + 28.;
        let busy = matches!(s.update.phase, Phase::Checking | Phase::Downloading);
        text(
            ui,
            pos2(area.left(), y),
            Align2::LEFT_TOP,
            "更新通道",
            bold(14.),
            p.ink,
        );
        y += 30.;
        if let Some(channel) = self.tabs(
            ui,
            lane(area, y, 42.),
            &[
                (Channel::Stable, "稳定版"),
                (Channel::Beta, "测试版"),
                (Channel::Nightly, "每日构建"),
            ],
            s.prefs.channel,
            !busy && !self.d.busy,
        ) {
            self.d.request(Command::Settings {
                prefs: neko_core::model::Preferences { channel, ..s.prefs },
                context: s.context,
            });
        }
        y += 50.;
        let note = match s.prefs.channel {
            Channel::Stable => "只检查正式版本。",
            Channel::Beta => "包含测试版，可能遇到未解决的问题。",
            Channel::Nightly => "每日构建变化频繁，可能无法正常运行。",
        };
        y += paragraph(ui, lane(area, y, 48.), note, regular(13.), p.soft) + 23.;
        line(ui, lane(area, y, 0.), p.edge);
        y += 18.;
        let version = s.update.version.as_deref().unwrap_or("");
        let status = match s.update.phase {
            Phase::Idle if s.isolated => "隔离试用不连接更新服务。".into(),
            Phase::Idle if !s.windows => "此系统不支持安装 Windows 更新。".into(),
            Phase::Idle => "尚未检查更新".into(),
            Phase::Checking => "正在检查更新…".into(),
            Phase::Current => "未发现较新版本".into(),
            Phase::Manual if version.is_empty() => "未找到较新的匹配便携包".into(),
            Phase::Manual => format!("可手动更新至便携版 {version}"),
            Phase::Available => format!("可更新到 {version}"),
            Phase::Downloading => format!("正在下载并验证 {version}…"),
            Phase::Verified => format!("{version} 已通过验证"),
            Phase::Failed => s.update.issue.map_or("未能验证更新。", reason).into(),
        };
        y += paragraph(
            ui,
            lane(area, y, 60.),
            &status,
            bold(15.),
            if s.update.phase == Phase::Failed {
                p.alert
            } else {
                p.ink
            },
        ) + 12.;
        let button = match s.update.phase {
            Phase::Checking | Phase::Downloading => Target::new("取消", "close", Quiet),
            Phase::Available => Target::new("下载并验证", "update", Main),
            Phase::Verified => Target::new("准备安装", "update", Main),
            _ => Target::new("检查更新", "retry", Quiet),
        };
        if self.button(
            ui,
            lane(area, y, 42.),
            button.enabled(s.windows && !s.isolated),
        ) {
            match s.update.phase {
                Phase::Checking | Phase::Downloading => self.d.request(Command::Cancel {}),
                Phase::Available => self.d.request(Command::Download {}),
                Phase::Verified => self.d.enter(Install, s),
                _ => self.d.request(Command::CheckUpdate {}),
            }
        }
        y += 56.;
        if s.update.phase == Phase::Manual {
            y += paragraph(
                ui,
                lane(area, y, 82.),
                "仅查询了 GitHub 上的便携包。当前是便携版，或无法验证安装位置与签名。这里不会下载、安装或回退。",
                regular(13.),
                p.soft,
            ) + 12.;
            return y
                + paragraph(
                    ui,
                    lane(area, y, 82.),
                    "使用便携版时，请从项目发布页核对来源和摘要，退出后完整解压到新目录。不要覆盖原目录。",
                    regular(13.),
                    p.soft,
                );
        }
        y += paragraph(
            ui,
            lane(area, y, 70.),
            "手动检查会联系 GitHub。安装前核对完整性、产品版本及发布者签名。未签名的开发构建无法自动安装更新。",
            regular(13.),
            p.soft,
        ) + 20.;
        if self.button(
            ui,
            lane(area, y, 36.),
            Target::new("回退到已验证的上一版本", "history", Plain)
                .enabled(s.update.rollback && !busy),
        ) {
            self.d.enter(Rollback, s);
        }
        y += 44.;
        y + paragraph(
            ui,
            lane(area, y, 55.),
            "仅在本机仍保留可验证的上一版安装包时提供回退。",
            regular(13.),
            p.soft,
        )
    }

    fn explain(&mut self, ui: &mut Ui, area: Rect) -> f32 {
        let p = self.p;
        let s = self.s;
        let mut y = area.top();
        let title = |ui: &mut Ui, y: f32, value: &str| {
            y + paragraph(ui, lane(area, y, 48.), value, bold(18.), p.ink) + 13.
        };
        let body = |ui: &mut Ui, y: f32, value: &str| {
            y + paragraph(ui, lane(area, y, 100.), value, regular(14.), p.soft) + 12.
        };
        match self.d.place.page {
            Help => {
                y = title(ui, y, "在窗口内使用");
                for (key, action) in [
                    ("Ctrl + Enter", "从首页核对分享范围"),
                    ("Ctrl + .", "立即暂停分享"),
                    ("Ctrl + ,", "从首页打开设置"),
                    ("Ctrl + H", "从首页打开分享记录"),
                    ("Esc", "返回，或收起首页"),
                    (
                        "Ctrl + W",
                        if self.d.tray_unavailable {
                            "最小化"
                        } else {
                            "收回托盘"
                        },
                    ),
                    ("Ctrl + Q", "彻底退出"),
                    ("Page Up / Down", "翻阅当前页面"),
                ] {
                    let row = lane(area, y, 41.);
                    line(ui, row, p.rule);
                    text(
                        ui,
                        row.left_center(),
                        Align2::LEFT_CENTER,
                        action,
                        regular(14.),
                        p.ink,
                    );
                    text(
                        ui,
                        row.right_center(),
                        Align2::RIGHT_CENTER,
                        key,
                        bold(13.),
                        p.soft,
                    );
                    y += 41.;
                }
                y = title(ui, y + 20., "窗口收起以后");
                y = body(
                    ui,
                    y,
                    if self.d.tray_unavailable {
                        "系统托盘不可用。点 × 将退出。最小化会继续已授权的分享，打开窗口即可暂停。"
                    } else {
                        "关闭窗口会继续已授权的分享。在托盘中可以暂停、打开窗台或退出。再次启动也能唤回窗口。"
                    },
                );
                y = body(
                    ui,
                    y,
                    "退出会结束本次授权和分享记录，不删除服务端已保存的数据。重新启动只在本机读取。",
                );
            }
            Forget => {
                y = self.destination(ui, area, y);
                y = title(
                    ui,
                    y,
                    if s.locked_credential {
                        "已保存的密钥暂不可用"
                    } else if s.stage == Stage::Denied {
                        "凭据已无法使用"
                    } else {
                        "移除这台电脑的配对？"
                    },
                );
                if s.locked_credential {
                    y = body(
                        ui,
                        y,
                        "请检查配置目录的读写权限，并尝试用原 Windows 账户启动。移除成功后，本机无法再恢复这个密钥。",
                    );
                }
                if s.stage == Stage::Denied {
                    y = body(ui, y, "请检查密钥和设备绑定。更换密钥前需要移除本机配对。");
                }
                y = body(
                    ui,
                    y,
                    "移除会停止本次分享，清除本机密钥和本次记录。你随时可以重新配对。",
                );
                y = body(
                    ui,
                    y,
                    "不影响排除名单。不会注销远端设备、吊销服务器密钥或删除已上传的内容。",
                );
            }
            Handoff => {
                y = title(ui, y, legacy(s.previous));
                y = body(
                    ui,
                    y,
                    match s.previous {
                        Previous::Clear => {
                            "可以继续使用本版本。旧版启动时可能自动上报。如需打开旧版，请先暂停并退出本版本，再断网操作。"
                        }
                        Previous::Running => {
                            "请先断网，在旧版暂停上报、关闭关注动态和自动启动。从托盘退出旧版与活动代理后再联网，避免延迟上报。"
                        }
                        Previous::Configured => {
                            "请先核对 Windows 启动应用中的旧版与活动代理。禁用后仍可能保留启动项。旧版可能自动上报，如需打开请先断网。"
                        }
                        Previous::Unknown => {
                            "未能完整检查进程或启动项。请在任务管理器核对旧版与活动代理，再重新检查。如需打开旧版，请先断网。"
                        }
                    },
                );
                if s.previous != Previous::Clear {
                    y = body(ui, y, "确认无冲突前，本版本不会开始分享。旧版需单独停止。");
                }
                if self.button(
                    ui,
                    rect(area.left(), y, 105., 35.),
                    Target::new("重新检查", "retry", Plain),
                ) {
                    self.d.request(Command::Recheck {});
                }
                y += 58.;
                if matches!(
                    s.legacy,
                    Legacy::Available | Legacy::Damaged | Legacy::Dismissed
                ) {
                    y = title(ui, y, "旧设置");
                    y = body(
                        ui,
                        y,
                        if s.legacy == Legacy::Damaged {
                            "旧设置损坏或排除规则无法识别，已保留原文件。请先备份，修复后重新读取。打开旧版可能自动分享。"
                        } else {
                            "仅导入支持的外观、发送间隔和排除名单。名单合并，其他支持的偏好会覆盖对应的本机设置。"
                        },
                    );
                    // Keep the entry inside the scroll pane. A double-click on the
                    // preview must not hit the next page's fixed commit button.
                    if !s.stage.active()
                        && !s.locked_credential
                        && !s.connecting
                        && !s.session_monitor_unavailable
                        && !s.storage_blocked
                    {
                        let label = if s.legacy == Legacy::Damaged {
                            "重新读取旧设置"
                        } else {
                            "预览导入偏好"
                        };
                        if self.button(
                            ui,
                            lane(area, y, 42.),
                            Target::new(label, "archive", Quiet).enabled(!self.d.busy),
                        ) {
                            self.d.review_import(s);
                        }
                        y += 54.;
                    }
                    if !s.prior_features.is_empty() {
                        let names = migration::former(&s.prior_features);
                        y = body(ui, y, &format!("曾使用的旧功能包括{names}。"));
                    }
                    y = body(
                        ui,
                        y,
                        "不导入地址、密钥或授权。不会启动旧版代理、直播和诊断，原配置保持不变。",
                    );
                    if s.stage.active() {
                        y = body(ui, y, "请先暂停分享，再处理导入。");
                    }
                    if s.locked_credential {
                        y = body(ui, y, "请先处理受锁凭据。");
                    }
                }
            }
            Install | Rollback => {
                let version = s.update.version.as_deref().unwrap_or("所选版本");
                let prompt = if self.d.place.page == Install {
                    format!("准备安装 {version}？")
                } else {
                    "回退到上一个已验证版本？".into()
                };
                y = title(ui, y, &prompt);
                y = body(
                    ui,
                    y,
                    "会重新检查安装包和签名，验证通过后启动安装程序并退出本次会话。验证失败时保留当前版本。",
                );
                if self.d.place.page == Rollback {
                    y = body(
                        ui,
                        y,
                        "回退只更换程序版本，不会撤销导入的偏好，也不会启动旧版客户端。",
                    );
                }
                y = body(ui, y, "继续前请保存工作。回退不保证保留新版专有偏好。");
                if s.stage.active() {
                    y = body(ui, y, "请先暂停分享，再继续。");
                }
            }
            _ => {}
        }
        y
    }
}
