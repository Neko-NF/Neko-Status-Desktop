use super::{
    widgets::{Target, Tone::*, *},
    *,
};
pub(super) const ROW_HEIGHT: f32 = 86.;

impl View<'_> {
    pub(super) fn home(&mut self, ui: &mut Ui, frame: Rect, wide: bool) {
        let p = self.p;
        let s = self.s;
        let compact = frame.height() < 570.;
        let tight = frame.height() < 455.;
        let long = !self.head.note.is_empty()
            && ui
                .painter()
                .layout_no_wrap(
                    format!("{}    {}", self.head.ack, self.head.note),
                    regular(13.),
                    p.soft,
                )
                .size()
                .x
                > frame.width() - self.pad * 2. - 52.;
        let top = if tight {
            49.
        } else if compact {
            54.
        } else {
            65.
        };
        let ack_h = if long {
            50.
        } else if compact {
            36.
        } else {
            48.
        };
        let main_h = if compact { 40. } else { 45. };
        let dock = ack_h + main_h + if compact { 14. } else { 26. };
        self.header(ui, lane(frame, frame.top(), top), wide);
        let body = lane(frame, frame.top() + top, frame.height() - top - dock);
        self.scroll(ui, body, Self::overview);
        let stamp = lane(frame.shrink2(vec2(self.pad, 0.)), body.bottom(), ack_h);
        line(ui, stamp, p.edge);
        let name = format!("分享记录，{} {}", self.head.ack, self.head.note);
        let pressed = self.identified(ui, stamp, "latest", &name, true, None);
        if pressed.hovered() {
            ui.painter().rect_filled(stamp, 7., p.wash);
        }
        let at = stamp.left_center();
        let color = if self.head.attention { p.alert } else { p.soft };
        self.art
            .glyph(ui.painter(), at + vec2(9., 0.), 17., "clock", color);
        self.art.glyph(
            ui.painter(),
            stamp.right_center() - vec2(9., 0.),
            15.,
            "right",
            color,
        );
        let label = ui.painter().text(
            at + vec2(25., if long { -10. } else { 0. }),
            Align2::LEFT_CENTER,
            &self.head.ack,
            regular(13.),
            color,
        );
        if !self.head.note.is_empty() {
            let start = if long {
                at + vec2(25., 10.)
            } else {
                label.right_center() + vec2(12., 0.)
            };
            ui.painter()
                .text(start, Align2::LEFT_CENTER, self.head.note, bold(13.), color);
        }
        self.ring(ui, &pressed);
        if pressed.clicked() {
            self.d.enter(History, s);
        }
        let row = lane(
            stamp,
            stamp.bottom() + if compact { 4. } else { 6. },
            main_h,
        );
        let w = ((row.width() - 12.) * 0.45).round();
        let secondary = rect(row.left(), row.top(), w, row.height());
        let primary = Rect::from_min_max(secondary.right_top() + vec2(12., 0.), row.max);
        let live = s.stage.active();
        let review =
            s.paired && s.stage != Stage::Denied && (live || s.scope.title || s.scope.screen);
        let button = if review {
            Target::new("查看与撤回", "shield", Quiet)
        } else {
            Target::new("隐私试算", "privacy", Quiet)
        };
        if self.button(ui, secondary, button) {
            self.d.enter(if review { Access } else { Trial }, s);
        }
        let next = if live {
            Target::new("暂停分享", "pause", Main)
        } else if s.session_monitor_unavailable || s.storage_blocked {
            Target::new("查看原因", "shield", Main)
        } else if s.locked_credential || s.stage == Stage::Denied {
            Target::new("处理配对", "link", Main)
        } else if s.previous != Previous::Clear {
            Target::new("检查旧版", "archive", Main)
        } else if s.paired {
            Target::new("核对分享范围", "play", Main)
        } else {
            Target::new("连接服务", "link", Main)
        };
        if self.button(ui, primary, next) {
            if live {
                self.d.pause();
            } else {
                self.d.begin(s);
            }
        }
    }

    fn header(&mut self, ui: &mut Ui, area: Rect, wide: bool) {
        let p = self.p;
        let s = self.s;
        let at = area.left_center() + vec2(self.pad, 0.);
        let gap = if area.width() < 400. { 37. } else { 42. };
        let right = area.right() - self.pad + 9.;
        let tool = |i: f32| rect(right - gap * i, area.center().y - 18., gap - 2., 36.);
        let end = tool(if wide { 2. } else { 3. }).left() - 8.;
        let power = power(s, self.now);
        let size = ui
            .painter()
            .layout_no_wrap(power.clone(), regular(12.), p.soft)
            .size()
            .x
            + 26.;
        let multi = area.width() < 470.;
        let width = end - at.x - if multi { 0. } else { size };
        let font = bold(if multi { 14. } else { 16. });
        let shown = fit(ui, &s.device, font.clone(), width);
        let label = ui.painter().text(
            at - vec2(0., if multi { 10. } else { 0. }),
            Align2::LEFT_CENTER,
            &shown,
            font,
            p.ink,
        );
        let id = caption(ui, label, &s.device);
        if shown != s.device {
            ui.interact(label, id.with("reveal"), Sense::hover())
                .on_hover_text(&s.device);
        }
        let source = if multi {
            at + vec2(0., 10.)
        } else {
            label.right_center() + vec2(12., 0.)
        };
        let icon =
            if s.samples.last().is_some_and(|p| {
                p.ac == Some(true) && !expired(sample_time(s, self.now), p.at, 15_000)
            }) {
                "power"
            } else {
                "battery"
            };
        self.art
            .glyph(ui.painter(), source + vec2(7., 0.), 14., icon, p.soft);
        text(
            ui,
            source + vec2(18., 0.),
            Align2::LEFT_CENTER,
            &power,
            regular(12.),
            p.soft,
        );
        if !wide && self.button(ui, tool(3.), Target::new("分享记录", "history", Tool)) {
            self.d.enter(History, s);
        }
        if self.button(ui, tool(2.), Target::new("设置", "tune", Tool)) {
            self.d.enter(Preferences, s);
        }
        let hide = if self.d.tray_unavailable {
            "最小化"
        } else {
            "收回托盘"
        };
        if self.button(ui, tool(1.), Target::new(hide, "hide", Tool)) {
            self.d.action = Some(Effect::Hide);
        }
    }

    fn overview(&mut self, ui: &mut Ui, area: Rect) -> f32 {
        let s = self.s;
        let p = self.p;
        let h = area.height();
        let narrow = area.width() < 470.;
        let warn = if s.storage_blocked {
            Some(("查看本机设置的恢复步骤", Preferences))
        } else if s.locked_credential {
            Some(("已保存的凭据被锁定", Forget))
        } else if s.previous != Previous::Clear {
            Some(("需先检查旧版和活动代理", Handoff))
        } else if s.storage_warning {
            Some(("本机设置未能读取或保存", Preferences))
        } else if s.legacy == Legacy::Available {
            Some(("旧版偏好可选择导入", Handoff))
        } else if s.legacy == Legacy::Damaged {
            Some(("旧版设置不完整，已保留原文件", Handoff))
        } else {
            None
        };
        let room = h - if warn.is_some() { 44. } else { 0. };
        let small = room < 417.;
        let tight = room < 288.;
        let dense = room < 236.;
        let scene_h = if dense {
            (room - 130.).clamp(75., 86.)
        } else if tight {
            (room - 164.).clamp(80., 96.)
        } else if small {
            (room * 0.34).clamp(96., 131.).round()
        } else {
            (h * 0.31).clamp(120., 185.).round()
        };
        let sky = lane(area, area.top(), scene_h);
        ui.painter().rect_filled(sky, 0, p.sky);
        if !self.contrast {
            self.art.landscape(
                ui.painter(),
                sky,
                p.dark,
                self.head.warning,
                !s.stage.active(),
            );
        }
        let left = area.left() + self.pad;
        let inner = area.shrink2(vec2(self.pad, 0.));
        let retry = s.stage == Stage::Waiting && s.until.is_none_or(|t| t > self.now);
        let font_size = if tight {
            21.
        } else if narrow || small {
            24.
        } else {
            30.
        };
        let heading_width = if self.contrast {
            inner.width()
        } else {
            (area.width() * 0.54).max(162.)
        };
        let font = regular(if narrow { 12. } else { 13. });
        let summary = ui
            .painter()
            .layout(self.head.line.clone(), font, p.ink, heading_width);
        let title_height = font_size * 1.4;
        let gap = if small { 0. } else { 5. };
        let total = title_height + gap + summary.size().y + if retry { 28. } else { 0. };
        let y = (sky.center().y - total / 2.).max(sky.top());
        let headline = ui.painter().text(
            pos2(left, y),
            Align2::LEFT_TOP,
            self.head.headline,
            bold(font_size),
            p.ink,
        );
        // On Home and Access, pausing has no separate notice. Only announce
        // the stable stop state, never varying values or retry timestamps.
        let title = caption(ui, headline, self.head.headline);
        if self.d.info.is_none()
            && matches!(s.stage, Stage::Paused | Stage::Denied | Stage::Expired)
        {
            ui.ctx().accesskit_node_builder(title, |node| {
                node.set_live(if self.head.warning {
                    egui::accesskit::Live::Assertive
                } else {
                    egui::accesskit::Live::Polite
                });
            });
        }
        let note = pos2(left, y + title_height + gap);
        caption(
            ui,
            Rect::from_min_size(note, summary.size()),
            &self.head.line,
        );
        ui.painter().galley(note, summary, p.ink);
        if retry
            && self.button(
                ui,
                rect(
                    left - 3.,
                    (y + total - 28.).min(sky.bottom() - 28.),
                    82.,
                    28.,
                ),
                Target::new("现在重试", "retry", Plain),
            )
        {
            self.d.request(Command::Retry {});
        }
        let mut y = sky.bottom();
        if let Some((note, next)) = warn {
            let band = lane(inner, y + 6., 34.);
            ui.painter().rect_filled(band, 7., p.advice);
            self.art.glyph(
                ui.painter(),
                band.left_center() + vec2(16., 0.),
                16.,
                "warning",
                p.alert,
            );
            text(
                ui,
                band.left_center() + vec2(32., 0.),
                Align2::LEFT_CENTER,
                note,
                regular(13.),
                p.alert,
            );
            if self.button(
                ui,
                rect(band.right() - 51., band.top(), 50., 34.),
                Target::new("查看", "", Plain),
            ) {
                self.d.enter(next, s);
            }
            y += 44.;
        }
        let chart_h = if dense {
            32.
        } else if tight {
            54.
        } else if small {
            (room * 0.215).clamp(56., 79.).round()
        } else {
            ((room - scene_h) * 0.445).clamp(109., 168.).round()
        };
        self.metrics(ui, lane(inner, y, chart_h), small);
        y += chart_h;
        line(ui, lane(inner, y, 0.), p.edge);
        let row = if dense {
            21.
        } else if tight {
            23.
        } else if small {
            ((room - scene_h - chart_h - 38.) / 3.)
                .clamp(26., 35.)
                .floor()
        } else {
            ((room - scene_h - chart_h - 80.) / 3.)
                .clamp(26., 35.)
                .floor()
        };
        y += if tight {
            1.
        } else if small {
            3.
        } else {
            10.
        };
        let header = lane(inner, y, if small { 28. } else { 32. });
        text(
            ui,
            header.left_center(),
            Align2::LEFT_CENTER,
            "分享范围",
            bold(15.),
            p.ink,
        );
        let live = s.stage.active();
        let count = 1 + u8::from(s.scope.screen) + u8::from(s.scope.title);
        let total = if live {
            format!("允许 {count} 项")
        } else {
            "全部关闭".into()
        };
        if small && s.paired {
            let mut target = header;
            target.set_left(header.left() + 82.);
            self.origin(ui, target, true);
        } else {
            text(
                ui,
                header.right_center(),
                Align2::RIGHT_CENTER,
                &total,
                regular(13.),
                p.quiet,
            );
        }
        y = header.bottom();
        if !small {
            y = self.endpoint(ui, inner, y);
        }
        for (id, name, granted, yes) in [
            ("screen", "屏幕截图", s.scope.screen, "仅限 16 × 10 色块"),
            ("pc", "设备状态", true, "在线与电源"),
            ("title", "应用与窗口标题", s.scope.title, "允许"),
        ] {
            let allowed = live && granted;
            let r = lane(inner, y, row);
            #[cfg(test)]
            self.d.hits.push((format!("权限 {name}"), r, false));
            self.art.glyph(
                ui.painter(),
                r.left_center() + vec2(9., 0.),
                18.,
                id,
                p.quiet,
            );
            text(
                ui,
                r.left_center() + vec2(28., 0.),
                Align2::LEFT_CENTER,
                name,
                regular(if narrow { 13. } else { 14. }),
                p.ink,
            );
            let (value, font, ink) = if allowed {
                (yes, bold(13.), p.accent)
            } else {
                ("关闭", regular(13.), p.quiet)
            };
            text(ui, r.right_center(), Align2::RIGHT_CENTER, value, font, ink);
            y += row;
        }
        if small && s.paired && self.d.place.expanded {
            y += 8.;
            let mut address = lane(inner, y, 28.);
            let height = paragraph(ui, address, &s.endpoint, regular(13.), p.soft);
            address.set_height(height);
            if self.d.reveal_address {
                ui.scroll_to_rect(address, None);
                self.d.reveal_address = false;
            }
            y += height + 6.;
        }
        y + 4.
    }
    fn endpoint(&mut self, ui: &mut Ui, inner: Rect, mut y: f32) -> f32 {
        let p = self.p;
        let host = if self.s.paired {
            self.s.endpoint.as_str()
        } else {
            "尚未连接服务"
        };
        if host.len() > 36
            || ui
                .painter()
                .layout_no_wrap(host.into(), regular(13.), p.soft)
                .size()
                .x
                > inner.width()
        {
            self.origin(ui, lane(inner, y, 28.), false);
            y += 28.;
            if !self.d.place.expanded {
                return y + 3.;
            }
        }
        y + paragraph(ui, lane(inner, y, 20.), host, regular(13.), p.soft) + 6.
    }
    fn origin(&mut self, ui: &mut Ui, row: Rect, compact: bool) {
        let p = self.p;
        let host = self.s.endpoint.as_str();
        let width = row.width() - 23.;
        // Preserve the host suffix even for an unusually long destination.
        let short = if self.d.place.expanded {
            "收起完整服务地址".to_owned()
        } else if ui
            .painter()
            .layout_no_wrap(host.into(), regular(13.), p.accent)
            .size()
            .x
            <= width
        {
            host.to_owned()
        } else {
            let tail: String = host
                .chars()
                .rev()
                .take(if compact { 13 } else { 20 })
                .collect::<String>()
                .chars()
                .rev()
                .collect();
            let scheme = host.split_once("://").map_or("", |(s, _)| s);
            format!("{scheme}://…{tail}")
        };
        let name = format!(
            "{}完整服务地址，{host}",
            if self.d.place.expanded {
                "收起"
            } else {
                "查看"
            }
        );
        let r = self.identified(ui, row, "origin", &name, true, None);
        let (anchor, align) = if compact {
            (row.right_center() - vec2(21., 0.), Align2::RIGHT_CENTER)
        } else {
            (row.left_center(), Align2::LEFT_CENTER)
        };
        ui.painter().text(
            anchor,
            align,
            fit(ui, &short, regular(13.), width),
            regular(13.),
            p.accent,
        );
        self.art.glyph(
            ui.painter(),
            row.right_center() - vec2(8., 0.),
            14.,
            "hide",
            p.accent,
        );
        self.ring(ui, &r);
        if r.clicked() {
            self.d.place.expanded = !self.d.place.expanded;
            self.d.reveal_address = compact && self.d.place.expanded;
            if !self.d.place.expanded {
                ui.scroll_to_rect(
                    Rect::from_min_size(row.min - vec2(0., 500.), vec2(1., 1.)),
                    None,
                );
            }
            ui.ctx().request_repaint();
        }
    }
}

impl View<'_> {
    fn metrics(&self, ui: &mut Ui, area: Rect, compact: bool) {
        let s = self.s;
        let p = self.p;
        let sample = s.samples.last();
        let data = readings(&s.samples, sample_time(s, self.now));
        let (stale, state) = (data.stale, data.state);
        let latest = data.points.last();
        let time = sample.map_or_else(|| "等待读数".into(), |v| stamp(v.at, self.now));
        if area.height() < 40. {
            let at = area.left_center();
            let cpu = latest
                .and_then(|pt| pt.cpu)
                .filter(|v| (0.0..=100.0).contains(v))
                .map_or_else(|| "—".into(), |v| format!("{v:.1}%"));
            let memory = latest.and_then(|pt| pt.used).map_or_else(
                || "—".into(),
                |v| format!("{:.1} GiB", v as f64 / 1073741824.),
            );
            text(
                ui,
                at,
                Align2::LEFT_CENTER,
                &format!("CPU  {cpu}     内存  {memory}"),
                regular(13.),
                p.ink,
            );
            text(
                ui,
                area.right_center(),
                Align2::RIGHT_CENTER,
                if stale { state } else { &time },
                regular(12.),
                if stale { p.alert } else { p.soft },
            );
            return;
        }
        let mut metrics = area;
        let narrow = area.width() < 410.;
        let font = 12.;
        let note = if sample.is_none() {
            time
        } else if compact {
            format!("{state}\n{}", time.replace(' ', "\n"))
        } else {
            format!("{state}  ·  {time}")
        };
        if compact {
            metrics.set_right(area.right() - 74.);
            text(
                ui,
                area.right_center(),
                Align2::RIGHT_CENTER,
                &note,
                regular(font),
                if stale { p.alert } else { p.quiet },
            );
        } else {
            let y = area.top() + if area.height() < 135. { 15. } else { 29. };
            text(
                ui,
                pos2(area.left(), y),
                Align2::LEFT_CENTER,
                "本机读数",
                bold(15.),
                p.ink,
            );
            text(
                ui,
                pos2(area.right(), y),
                Align2::RIGHT_CENTER,
                &note,
                regular(font),
                if stale { p.alert } else { p.quiet },
            );
            metrics.set_top(y + if area.height() < 135. { 14. } else { 23. });
        }
        let gutter = if compact {
            8.
        } else if narrow {
            17.
        } else {
            32.
        };
        let width = (metrics.width() - gutter) * if narrow { 0.43 } else { 0.5 };
        let mut left = metrics;
        left.set_width(width);
        let right = Rect::from_min_max(pos2(left.right() + gutter, left.top()), metrics.max);
        for (cpu, box_) in [(true, left), (false, right)] {
            let label = if cpu { "CPU 使用率" } else { "已用内存" };
            let value = if cpu {
                latest
                    .and_then(|v| v.cpu)
                    .filter(|n| (0.0..=100.0).contains(n))
            } else {
                latest
                    .and_then(|v| v.used.zip(v.total))
                    .filter(|(used, total)| used <= total && *total > 0)
                    .map(|(used, _)| used as f64 / 1073741824.)
            };
            let amount = value.map_or_else(|| "—".into(), |n| format!("{n:.1}"));
            let unit = if value.is_none() {
                if stale {
                    "已过期".into()
                } else if cpu && data.points.len() < 2 {
                    "采样中".into()
                } else {
                    "暂无读数".into()
                }
            } else if cpu {
                "%".into()
            } else {
                format!(
                    "/ {:.1} GiB",
                    latest.and_then(|n| n.total).unwrap_or_default() as f64 / 1073741824.
                )
            };
            let digits = if compact {
                19.
            } else if box_.height() < 85. {
                22.
            } else {
                26.
            };
            let mut y = if compact {
                box_.center().y - 11.
            } else {
                box_.top() + 10.
            };
            text(
                ui,
                pos2(box_.left(), y),
                Align2::LEFT_CENTER,
                label,
                regular(if compact { 12. } else { 13. }),
                p.soft,
            );
            y += if compact { 20. } else { 25. };
            let font = bold(digits);
            let amount_w = ui
                .painter()
                .layout_no_wrap(amount.clone(), font.clone(), p.ink)
                .size()
                .x;
            let rest = box_.width() - amount_w - 5.;
            let small = regular(if compact || narrow { 12. } else { 13. });
            let unit = if rest
                < ui.painter()
                    .layout_no_wrap(unit.clone(), small.clone(), p.soft)
                    .size()
                    .x
                && !cpu
                && value.is_some()
            {
                "GiB".into()
            } else {
                unit
            };
            text(
                ui,
                pos2(box_.left(), y),
                Align2::LEFT_CENTER,
                &amount,
                font,
                p.ink,
            );
            text(
                ui,
                pos2(
                    box_.left() + amount_w + 4.,
                    y + (digits - small.size) * 0.32,
                ),
                Align2::LEFT_CENTER,
                &unit,
                small,
                p.soft,
            );
            if !compact {
                let bottom = box_.bottom() - if box_.height() < 85. { 6. } else { 13. };
                let plot = Rect::from_min_max(
                    pos2(box_.left() + 3., y + digits * 0.8),
                    pos2(box_.right() - 3., bottom),
                );
                if plot.height() > 6. {
                    self.plot(ui, plot, cpu, &data);
                }
            }
        }
    }

    fn plot(&self, ui: &mut Ui, area: Rect, cpu: bool, data: &Readings<'_>) {
        let color = if cpu { self.p.chart } else { self.p.chart_b };
        let painter = ui.painter_at(area.expand(4.));
        let bottom = area.bottom() - 3.;
        let mut x = area.left();
        while x < area.right() {
            painter.hline(
                x..=x + 2.,
                bottom,
                Stroke::new(1_f32, color.gamma_multiply(0.38)),
            );
            x += 5.;
        }
        let trend = data.trend(cpu);
        let project = |(x, v): (f32, f32)| {
            pos2(
                area.left() + x * area.width(),
                bottom - v * (area.height() - 5.),
            )
        };
        for path in trend.paths {
            if path.len() < 2 {
                continue;
            }
            let points: Vec<_> = path.into_iter().map(project).collect();
            if !self.contrast {
                let mut fill = egui::Mesh::default();
                for (i, pt) in points.iter().enumerate() {
                    fill.colored_vertex(*pt, color.gamma_multiply(0.22));
                    fill.colored_vertex(pos2(pt.x, bottom + 2.), color.gamma_multiply(0.02));
                    let n = 2 * i as u32;
                    if n > 0 {
                        fill.add_triangle(n - 2, n - 1, n);
                        fill.add_triangle(n - 1, n, n + 1);
                    }
                }
                painter.add(fill);
            }
            painter.add(egui::Shape::line(points, Stroke::new(1.8_f32, color)));
        }
        if let Some(point) = trend.endpoint {
            painter.circle_filled(project(point), 2.8, color);
        }
        let label = if cpu {
            "CPU 使用率"
        } else {
            "内存使用率"
        };
        caption(ui, area, &format!("{label}，{}", trend.summary));
    }

    pub(super) fn journal(&mut self, ui: &mut Ui, area: Rect) -> f32 {
        let p = self.p;
        let mut y = area.top();
        if self.s.receipts.is_empty() {
            let center = pos2(area.center().x, y + 76.);
            self.art.glyph(ui.painter(), center, 46., "note", p.accent);
            text(
                ui,
                center + vec2(0., 56.),
                Align2::CENTER_CENTER,
                "还没有分享记录",
                bold(17.),
                p.ink,
            );
            y += 155.;
            y += paragraph(
                ui,
                lane(area, y, 100.),
                "开始分享后，可以在这里核对发送时间、内容类型和服务器确认。",
                regular(14.),
                p.soft,
            );
        } else {
            for r in &self.s.receipts {
                let row = lane(area, y, ROW_HEIGHT);
                y += ROW_HEIGHT;
                let caution = uncertain(r);
                let color = if caution { p.alert } else { p.ink };
                let symbol = match r.outcome {
                    Outcome::Confirmed if !caution => "confirm",
                    Outcome::Pending => "clock",
                    _ => "warning",
                };
                self.art.glyph(
                    ui.painter(),
                    row.min + vec2(9., 20.),
                    17.,
                    symbol,
                    if caution { p.alert } else { p.accent },
                );
                let at = row.min + vec2(26., 20.);
                let start = stamp(r.at, self.now);
                let sent = format!("{start} 发送");
                let received = r.acknowledged_at.map(|v| stamp(v, self.now));
                let confirmed = !caution && r.outcome == Outcome::Confirmed && received.is_some();
                let paired = confirmed
                    && start.len() == 8
                    && received.as_ref().is_some_and(|v| v.len() == 8);
                let primary = if confirmed {
                    sent.as_str()
                } else {
                    delivery(r)
                };
                let secondary = if paired {
                    format!("{} 收到确认", received.as_deref().unwrap_or_default())
                } else if confirmed {
                    String::new()
                } else {
                    sent.clone()
                };
                let left = text(ui, at, Align2::LEFT_CENTER, primary, bold(13.), color);
                if !secondary.is_empty() {
                    let right = text(
                        ui,
                        pos2(row.right(), at.y),
                        Align2::RIGHT_CENTER,
                        &secondary,
                        regular(12.),
                        p.quiet,
                    );
                    debug_assert!(
                        left.right() + 4. <= right.left(),
                        "receipt times overlapped"
                    );
                }
                let frame = if r.image_result == ImageResult::Failed {
                    "保护图可能已保留"
                } else {
                    image(r.screen, r.image_result)
                };
                let mut detail = format!("设备状态 · {} · {frame}", title(r.title));
                if !paired && let Some(when) = received {
                    detail.push_str(&format!("\n{when} 收到状态确认"));
                }
                let body =
                    Rect::from_min_max(at + vec2(0., if paired { 16. } else { 12. }), row.max);
                let used = paragraph(ui, body, &detail, regular(13.), p.soft);
                debug_assert!(used <= body.height(), "receipt text overflow");
                line(ui, lane(area, y, 0.), p.rule);
            }
        }
        y += 18.;
        y + paragraph(
            ui,
            lane(area, y, 70.),
            "时间以本机为准。仅保留本次运行最近 12 次发送的类型和结果，不保存标题和图片。退出或移除配对后清空。",
            regular(13.),
            p.soft,
        ) + 22.
    }

    // The list stays at twelve entries. If its oldest row is dropped while
    // someone is reading near the end, keep the same surviving receipt in
    // place. Keep at least two real rows visible even during a burst.
    pub(super) fn anchor_history(
        &mut self,
        ui: &mut Ui,
        area: Rect,
        height: f32,
        offset: f32,
        key: &str,
    ) -> f32 {
        let extra =
            (offset + area.height() - height).clamp(0., (area.height() - 2. * ROW_HEIGHT).max(0.));
        if extra <= 0. || height <= area.height() {
            return height;
        }
        if extra >= 45. {
            let bar = lane(
                area.shrink2(vec2(self.pad, 0.)),
                area.top() + height + 3.,
                39.,
            );
            let r = self.identified(ui, bar, key, "返回最新记录", true, None);
            ui.painter().rect_filled(bar, 8., self.p.tint);
            ui.painter().text(
                bar.center(),
                Align2::CENTER_CENTER,
                "返回最新记录",
                bold(13.),
                self.p.accent,
            );
            self.ring(ui, &r);
            if r.clicked() {
                ui.scroll_to_rect(lane(area, area.top(), 1.), Some(egui::Align::Min));
            }
        }
        height + extra
    }

    pub(super) fn rail(&mut self, ui: &mut Ui, area: Rect) {
        let p = self.p;
        ui.painter()
            .vline(area.left(), area.y_range(), Stroke::new(1_f32, p.edge));
        let area = area.shrink2(vec2(25., 0.));
        text(
            ui,
            area.left_top() + vec2(0., 32.),
            Align2::LEFT_CENTER,
            "分享记录",
            bold(16.),
            p.ink,
        );
        if self.button(
            ui,
            rect(area.right() - 66., area.top() + 14., 66., 36.),
            Target::new("查看全部", "", Plain),
        ) {
            self.d.enter(History, self.s);
        }
        let start = area.top() + 65.;
        line(ui, lane(area, start, 1.), p.edge);
        let body_height = area.height() - 65.;
        let mut body = child(ui, lane(area, start, area.height() - 65.), "rail");
        let mut scroll = egui::ScrollArea::vertical()
            .auto_shrink([false, false])
            .id_salt("receipts");
        let mut anchor = self.d.rail_y;
        if self.d.rail_y > 0.
            && let Some(id) = self.d.rail_last
            && let Some(index) = self.s.receipts.iter().position(|r| r.id == id)
            && index > 0
        {
            anchor += index as f32 * ROW_HEIGHT;
            scroll = scroll.vertical_scroll_offset(anchor);
        }
        self.d.rail_last = self.s.receipts.first().map(|r| r.id);
        let out = scroll.show(&mut body, |ui| {
            let mut area = ui.max_rect();
            area.set_width(area.width() - 5.);
            let y = self.journal(ui, area);
            area.set_height(body_height);
            let height = self.anchor_history(ui, area, y - area.top(), anchor, "rail-first");
            ui.set_min_height(height);
        });
        self.d.rail_y = out.state.offset.y;
    }
}
