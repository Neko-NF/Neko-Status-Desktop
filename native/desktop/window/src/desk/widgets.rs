use super::*;

pub(super) fn rect(x: f32, y: f32, w: f32, h: f32) -> Rect {
    Rect::from_min_size(pos2(x, y), vec2(w.max(0.), h.max(0.)))
}
pub(super) fn lane(target: Rect, y: f32, h: f32) -> Rect {
    rect(target.left(), y, target.width(), h)
}

pub(super) fn child(ui: &mut Ui, area: Rect, key: &str) -> Ui {
    let mut item = ui.new_child(
        UiBuilder::new()
            .id_salt(key)
            .max_rect(area)
            .layout(egui::Layout::top_down(egui::Align::Min)),
    );
    item.set_clip_rect(ui.clip_rect().intersect(area));
    item
}

pub(super) fn line(ui: &Ui, bounds: Rect, color: Color32) {
    ui.painter()
        .hline(bounds.x_range(), bounds.top(), Stroke::new(1_f32, color));
}

pub(super) fn caption(ui: &mut Ui, rect: Rect, text: &str) -> Id {
    let id = ui.next_auto_id();
    ui.skip_ahead_auto_ids(1);
    ui.interact(rect, id, Sense::hover())
        .widget_info(|| WidgetInfo::labeled(WidgetType::Label, true, text));
    id
}

pub(super) fn text(
    ui: &mut Ui,
    at: Pos2,
    align: Align2,
    value: &str,
    font: FontId,
    color: Color32,
) -> Rect {
    let area = ui.painter().text(at, align, value, font, color);
    caption(ui, area, value);
    area
}

pub(super) fn paragraph(ui: &mut Ui, area: Rect, value: &str, font: FontId, color: Color32) -> f32 {
    let galley = ui.painter().layout(value.into(), font, color, area.width());
    let size = galley.size();
    ui.painter().galley(area.min, galley, color);
    caption(ui, Rect::from_min_size(area.min, size), value);
    size.y
}

pub(super) fn fit(ui: &Ui, s: &str, font: FontId, width: f32) -> String {
    let fits = |t: &str| {
        ui.painter()
            .layout_no_wrap(t.to_string(), font.clone(), Color32::WHITE)
            .size()
            .x
            <= width
    };
    if fits(s) {
        return s.into();
    }
    let mut chars = s.chars();
    let mut short = String::new();
    for c in chars.by_ref() {
        short.push(c);
        if !fits(&format!("{short}…")) {
            short.pop();
            break;
        }
    }
    short.push('…');
    short
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Tone {
    Main,
    Quiet,
    Plain,
    Tool,
    Danger,
    Destructive,
    Selected,
    Row,
}

pub(super) struct Target<'a> {
    pub name: &'a str,
    pub icon: &'a str,
    pub tone: Tone,
    pub enabled: bool,
}
impl<'a> Target<'a> {
    pub fn new(name: &'a str, icon: &'a str, tone: Tone) -> Self {
        Self {
            name,
            icon,
            tone,
            enabled: true,
        }
    }
    pub fn enabled(mut self, value: bool) -> Self {
        self.enabled = value;
        self
    }
}

impl View<'_> {
    pub(super) fn hit(
        &mut self,
        ui: &mut Ui,
        area: Rect,
        name: &str,
        enabled: bool,
        selected: Option<(WidgetType, bool)>,
    ) -> Response {
        self.identified(ui, area, name, name, enabled, selected)
    }

    pub(super) fn identified(
        &mut self,
        ui: &mut Ui,
        area: Rect,
        key: &str,
        name: &str,
        enabled: bool,
        selected: Option<(WidgetType, bool)>,
    ) -> Response {
        // Keep the navigation anchor stable for Back, but never allow an
        // old accessibility click to act on a reopened consent form.
        let anchor = ui.make_persistent_id((self.d.place.page, key));
        let id = if self.d.sensitive() {
            anchor.with(self.d.generation)
        } else {
            anchor
        };
        let mut accepted = ui.interact(
            area,
            id,
            if enabled {
                Sense::click()
            } else {
                Sense::hover()
            },
        );
        if let Some((role, on)) = selected {
            accepted.widget_info(|| WidgetInfo::selected(role, enabled, on, name));
        } else {
            accepted.widget_info(|| WidgetInfo::labeled(WidgetType::Button, enabled, name));
        }
        if enabled {
            accepted = accepted.on_hover_cursor(egui::CursorIcon::PointingHand);
            if self.focus == Some(anchor) {
                accepted.request_focus();
            }
            if self.d.focus_back && key == "返回" {
                accepted.request_focus();
                self.d.focus_back = false;
            }
            if accepted.gained_focus() {
                accepted.scroll_to_me(None);
            }
            if accepted.clicked() {
                self.d.place.origin = Some(anchor);
                self.d.info = None;
            }
        }
        #[cfg(test)]
        self.d.hits.push((name.into(), area, enabled));
        accepted
    }

    pub(super) fn ring(&self, ui: &Ui, r: &Response) {
        if r.has_focus() {
            ui.painter().rect_stroke(
                r.rect.expand(1.),
                8.,
                Stroke::new(2_f32, self.p.focus),
                StrokeKind::Outside,
            );
        }
    }

    pub(super) fn button(&mut self, ui: &mut Ui, area: Rect, button: Target<'_>) -> bool {
        use Tone::*;
        let p = self.p;
        let Target {
            name,
            icon,
            tone,
            enabled,
        } = button;
        let response = self.hit(ui, area, name, enabled, None);
        let hovering = enabled && response.hovered();
        let active = hovering || response.has_focus();
        let (fill, ink) = if !enabled {
            (p.wash, p.quiet)
        } else {
            match tone {
                Main => (if hovering { p.press } else { p.action }, p.on),
                Destructive if self.contrast => (p.ink, p.paper),
                Destructive => (
                    p.danger,
                    if p.dark {
                        Color32::BLACK
                    } else {
                        Color32::WHITE
                    },
                ),
                Quiet => (if hovering { p.edge } else { p.tint }, p.ink),
                Selected => (p.field, p.ink),
                Plain | Danger | Tool | Row => (
                    if active { p.tint } else { Color32::TRANSPARENT },
                    match tone {
                        Danger => p.danger,
                        Tool | Row => p.soft,
                        _ => p.accent,
                    },
                ),
            }
        };
        if fill != Color32::TRANSPARENT {
            ui.painter().rect_filled(
                area,
                if matches!(tone, Main | Quiet | Destructive) {
                    10.
                } else {
                    7.
                },
                fill,
            );
        }
        if self.contrast
            || (enabled && tone == Selected)
            || (tone == Danger && area.height() >= 40.)
        {
            let edge = if tone == Danger { p.danger } else { p.edge };
            ui.painter()
                .rect_stroke(area, 8., Stroke::new(1_f32, edge), StrokeKind::Inside);
        }
        let center = area.center()
            + vec2(
                0.,
                if response.is_pointer_button_down_on() {
                    1.
                } else {
                    0.
                },
            );
        if tone == Tool {
            self.art.glyph(ui.painter(), center, 20., icon, ink);
        } else {
            let size = if matches!(tone, Main | Quiet | Destructive) && area.width() >= 158. {
                15.
            } else {
                13.
            };
            let space = if icon.is_empty() {
                0.
            } else if tone == Plain || tone == Danger {
                20.
            } else {
                24.
            };
            let font = if matches!(tone, Plain | Danger | Row) {
                regular(size)
            } else {
                bold(size)
            };
            let label = fit(ui, name, font.clone(), area.width() - space - 6.);
            let galley = ui.painter().layout_no_wrap(label, font, ink);
            let group = galley.size().x + space;
            let x = if tone == Row {
                area.left()
            } else {
                center.x - group / 2.
            };
            if !icon.is_empty() {
                self.art
                    .glyph(ui.painter(), pos2(x + 8., center.y), 16., icon, ink);
            }
            let y = center.y - galley.size().y / 2.;
            ui.painter().galley(pos2(x + space, y), galley, ink);
        }
        self.ring(ui, &response);
        let clicked = enabled && response.clicked();
        if tone == Tool {
            response.on_hover_text(name);
        }
        clicked
    }

    pub(super) fn choice(
        &mut self,
        ui: &mut Ui,
        area: Rect,
        name: &str,
        description: &str,
        on: bool,
        enabled: bool,
    ) -> bool {
        let p = self.p;
        let r = self.hit(ui, area, name, enabled, Some((WidgetType::Checkbox, on)));
        if r.hovered() && enabled {
            ui.painter().rect_filled(area, 7., p.wash);
        }
        let mark = rect(area.left() + 1., area.top() + 5., 18., 18.);
        if !enabled && !on {
            self.art
                .glyph(ui.painter(), mark.center(), 16., "lock", p.quiet);
        } else if on {
            ui.painter().rect_filled(mark, 5., p.action);
            self.art
                .glyph(ui.painter(), mark.center(), 15., "check", p.on);
        } else {
            ui.painter().rect_stroke(
                mark,
                5.,
                Stroke::new(1.4_f32, if enabled { p.field_edge } else { p.edge }),
                StrokeKind::Inside,
            );
        }
        let at = area.min + vec2(30., 3.);
        text(
            ui,
            at,
            Align2::LEFT_TOP,
            name,
            bold(14.),
            if enabled { p.ink } else { p.quiet },
        );
        if !description.is_empty() {
            paragraph(
                ui,
                Rect::from_min_max(at + vec2(0., 24.), area.max),
                description,
                regular(13.),
                p.soft,
            );
        }
        self.ring(ui, &r);
        r.clicked() && enabled
    }

    pub(super) fn choice_height(&self, ui: &Ui, w: f32, note: &str) -> f32 {
        if note.is_empty() {
            return 32.;
        }
        38. + ui
            .painter()
            .layout(note.into(), regular(13.), self.p.soft, w - 30.)
            .size()
            .y
    }

    pub(super) fn link(
        &mut self,
        ui: &mut Ui,
        area: Rect,
        name: &str,
        note: &str,
        icon: &str,
        route: Route,
    ) {
        let p = self.p;
        let r = self.hit(ui, area, name, true, None);
        if r.hovered() {
            ui.painter().rect_filled(area, 8., p.wash);
        }
        self.art.glyph(
            ui.painter(),
            area.left_center() + vec2(10., 0.),
            19.,
            icon,
            p.soft,
        );
        self.art.glyph(
            ui.painter(),
            area.right_center() - vec2(9., 0.),
            16.,
            "right",
            p.quiet,
        );
        let at = area.left_center() + vec2(32., 0.);
        ui.painter().text(
            at - vec2(0., if note.is_empty() { 0. } else { 10. }),
            Align2::LEFT_CENTER,
            name,
            bold(14.),
            p.ink,
        );
        if !note.is_empty() {
            let short = fit(ui, note, regular(13.), area.width() - 56.);
            ui.painter().text(
                at + vec2(0., 11.),
                Align2::LEFT_CENTER,
                short,
                regular(13.),
                p.soft,
            );
            caption(ui, area, note);
        }
        self.ring(ui, &r);
        if r.clicked() {
            self.d.enter(route, self.s);
        }
    }

    pub(super) fn tabs<T: Copy + PartialEq>(
        &mut self,
        ui: &mut Ui,
        area: Rect,
        values: &[(T, &str)],
        current: T,
        enabled: bool,
    ) -> Option<T> {
        let p = self.p;
        let mut out = None;
        ui.painter().rect_filled(area, 9., p.wash);
        let inner = area.shrink(4.);
        let w = inner.width() / values.len() as f32;
        for (i, (value, name)) in values.iter().enumerate() {
            let cell = rect(inner.left() + i as f32 * w, inner.top(), w, inner.height());
            let checked = *value == current;
            let r = self.hit(
                ui,
                cell,
                name,
                enabled,
                Some((WidgetType::RadioButton, checked)),
            );
            if checked || r.hovered() && enabled {
                ui.painter()
                    .rect_filled(cell, 6., if checked { p.field } else { p.tint });
            }
            if self.contrast && checked {
                ui.painter()
                    .rect_stroke(cell, 6., Stroke::new(2_f32, p.ink), StrokeKind::Inside);
            }
            if checked {
                // Keep a geometric cue when the hover color is more prominent than the fill.
                let dot =
                    Rect::from_center_size(cell.center_bottom() - vec2(0., 3.5), vec2(16., 3.));
                ui.painter()
                    .rect_filled(dot, 2., if self.contrast { p.ink } else { p.accent });
            }
            let font = if checked { bold(13.) } else { regular(13.) };
            ui.painter().text(
                cell.center(),
                Align2::CENTER_CENTER,
                name,
                font,
                if checked { p.ink } else { p.soft },
            );
            self.ring(ui, &r);
            if r.clicked() && enabled && !checked {
                out = Some(*value);
            }
        }
        out
    }

    pub(super) fn scroll(
        &mut self,
        ui: &mut Ui,
        area: Rect,
        content: impl FnOnce(&mut Self, &mut Ui, Rect) -> f32,
    ) {
        let page = self.d.place.page;
        let mut view = child(ui, area, "content");
        let mut scroll = egui::ScrollArea::vertical()
            .id_salt(page)
            .auto_shrink([false, false])
            .min_scrolled_height(0.);
        let mut restore = self.d.restore.then_some(self.d.place.offset);
        if page == History
            && self.d.place.offset > 0.
            && let Some(id) = self.d.last_row
            && let Some(index) = self.s.receipts.iter().position(|v| v.id == id)
            && index > 0
        {
            restore = Some(self.d.place.offset + index as f32 * home::ROW_HEIGHT);
        }
        if page == History {
            self.d.last_row = self.s.receipts.first().map(|r| r.id);
        }
        let anchor = restore.unwrap_or(self.d.place.offset);
        let jump = ui.input(|i| {
            if i.key_pressed(Key::PageDown) {
                1.
            } else if i.key_pressed(Key::PageUp) {
                -1.
            } else {
                0.
            }
        });
        if jump != 0.0 {
            restore = Some((self.d.place.offset + jump * (area.height() - 36.)).max(0.));
        }
        if let Some(offset) = restore {
            scroll = scroll.vertical_scroll_offset(offset);
        }
        let out = scroll.show(&mut view, |ui| {
            let area = Rect::from_min_size(ui.max_rect().min, area.size());
            let bottom = content(self, ui, area);
            let mut height = (bottom - area.top()).max(0.);
            if page == History {
                height = self.anchor_history(ui, area, height, anchor, "history-first");
            }
            ui.set_min_size(vec2(area.width(), height));
        });
        if page == self.d.place.page {
            self.d.place.offset = out.state.offset.y;
        }
    }
}
