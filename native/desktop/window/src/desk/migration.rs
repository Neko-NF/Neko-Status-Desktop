//! A preview lives only on this screen. An import uses the reviewed snapshot
//! and stays bound to its original settings and grant context.
use super::{
    widgets::{Target, Tone::*, *},
    *,
};

fn source_text(source: MigrationSource) -> (&'static str, &'static str) {
    use MigrationSource::*;
    match source {
        Primary => ("旧版主设置", ""),
        Backup => ("旧版备份", "主设置不可用。备份可能遗漏近期的排除项。"),
        Other => (
            "历史目录中的主设置",
            "旧版常用目录没有可用的主设置。请确认这组偏好属于你。",
        ),
        OtherBackup => (
            "历史目录中的备份",
            "这份备份可能来自其他安装，也可能遗漏近期的排除项。",
        ),
        Missing => (
            "未找到旧设置",
            "文件可能已经移动。请检查旧客户端的配置目录后再试。",
        ),
        Damaged => (
            "无法完整读取旧设置",
            "请先备份原文件，检查读取权限和排除名单。修复后可以重新读取。",
        ),
        Imported => (
            "已经导入过旧设置",
            "本机不会重复导入。可以在设置中调整已导入的内容。",
        ),
    }
}

fn theme_name(theme: Theme) -> &'static str {
    match theme {
        Theme::System => "跟随系统",
        Theme::Dark => "深色",
        Theme::Light => "浅色",
    }
}

pub(super) fn former(features: &[PriorFeature]) -> String {
    features
        .iter()
        .map(|item| match item {
            PriorFeature::Activity => "关注与通知",
            PriorFeature::Screen => "图像",
            PriorFeature::Stream => "直播",
            PriorFeature::Diagnostics => "诊断",
            PriorFeature::Lab => "界面实验",
            PriorFeature::Automatic => "自动任务",
        })
        .collect::<Vec<_>>()
        .join("、")
}

struct Plan {
    known: bool,
    changed: bool,
    confirm: bool,
    total: usize,
}
impl Plan {
    fn read(m: &MigrationReview, s: &Snapshot) -> Self {
        Self {
            known: !matches!(
                m.source,
                MigrationSource::Damaged | MigrationSource::Missing | MigrationSource::Imported
            ),
            changed: !m.added.is_empty()
                || m.theme != s.prefs.theme
                || m.interval != s.prefs.interval,
            confirm: m.source != MigrationSource::Primary,
            total: s.scope.excluded.len() + m.added.len(),
        }
    }
    fn ready(&self) -> bool {
        self.known && self.changed && self.total <= 64
    }
}

impl Desk {
    pub(super) fn review_import(&mut self, s: &Snapshot) {
        self.opened_at = s.context;
        self.send(
            Command::ReviewMigration { context: s.context },
            Finish::Reviewed,
        );
    }
    pub(super) fn show_review(&mut self, reply: Reply) {
        let s = &reply.state;
        if !matches!(self.place.page, Handoff | ImportReview)
            || self.opened_at != s.context
            || s.stage.active()
            || reply.migration.is_none()
        {
            self.reset();
            self.warn("设置已变化。请重新核对导入内容。");
            return;
        }
        if self.place.page == ImportReview {
            self.retire();
            self.place = Place {
                page: ImportReview,
                ..Place::default()
            };
        } else {
            self.enter(ImportReview, s);
        }
        self.migration = reply.migration;
        self.focus_back = true;
    }
    fn approve_import(&mut self, s: &Snapshot, apply: bool) {
        let Some(m) = &self.migration else {
            return;
        };
        let plan = Plan::read(m, s);
        if self.busy
            || !plan.known
            || self.opened_at != s.context
            || s.stage.active()
            || (apply && (!plan.ready() || (plan.confirm && !self.confirmed_source)))
        {
            return;
        }
        self.send(
            Command::Migrate {
                apply,
                review_id: m.review_id.clone(),
                context: self.opened_at,
            },
            Finish::Home(if apply {
                "已导入本机偏好，分享仍关闭。"
            } else {
                "已保留旧设置，可在设置中再次预览。"
            }),
        );
    }
}

impl View<'_> {
    pub(super) fn migration_footer(&mut self, ui: &mut Ui, row: Rect) {
        let Some(m) = &self.d.migration else {
            return;
        };
        let plan = Plan::read(m, self.s);
        if !plan.known {
            if self.button(ui, row, Target::new("返回上一级", "", Main)) {
                self.d.back(self.s);
            }
            return;
        }
        let mut right = row;
        let show_dismiss = self.s.legacy != Legacy::Dismissed;
        if plan.ready() || show_dismiss {
            let left = rect(
                row.left(),
                row.top(),
                (row.width() - 12.) * 0.42,
                row.height(),
            );
            let label = if show_dismiss {
                "不再提示"
            } else {
                "取消导入"
            };
            if self.button(
                ui,
                left,
                Target::new(label, "", Quiet).enabled(!self.d.busy),
            ) {
                if show_dismiss {
                    self.d.approve_import(self.s, false);
                } else {
                    self.d.back(self.s);
                }
                return;
            }
            right.set_left(left.right() + 12.);
        }
        if !plan.ready() {
            if self.button(
                ui,
                right,
                Target::new("完成", "", Main).enabled(!self.d.busy),
            ) {
                self.d.back(self.s);
            }
            return;
        }
        let enabled = !self.d.busy && (!plan.confirm || self.d.confirmed_source);
        if self.button(
            ui,
            right,
            Target::new("确认导入", "archive", Main).enabled(enabled),
        ) {
            self.d.approve_import(self.s, true);
        }
    }

    pub(super) fn migration_page(&mut self, ui: &mut Ui, area: Rect) -> f32 {
        let p = self.p;
        let s = self.s;
        let Some(m) = &self.d.migration else {
            return area.top();
        };
        let plan = Plan::read(m, s);
        let (heading, warn) = source_text(m.source);
        let short = area.height() < 350.;
        let spacing = if short { 6. } else { 12. };
        let row_height = if short { 30. } else { 38. };
        let mut y = area.top() + paragraph(ui, area, heading, bold(19.), p.ink) + spacing;
        if !warn.is_empty() {
            y += paragraph(ui, lane(area, y, 64.), warn, regular(14.), p.alert) + spacing;
        }
        if plan.known {
            let count = m.added.len();
            let names = former(&m.prior_features);
            let current = s.scope.excluded.len();
            for (label, before, after) in [
                ("", "本机".into(), "导入后".into()),
                (
                    "外观",
                    theme_name(s.prefs.theme).into(),
                    theme_name(m.theme).into(),
                ),
                ("发送间隔", period(s.prefs.interval), period(m.interval)),
                (
                    "排除应用",
                    format!("{current} 个"),
                    format!("{} 个", plan.total),
                ),
            ] {
                let mid = y + row_height / 2.;
                let same = before == after;
                let changed = !label.is_empty() && !same;
                if !label.is_empty() {
                    text(
                        ui,
                        pos2(area.left(), mid),
                        Align2::LEFT_CENTER,
                        label,
                        bold(14.),
                        p.ink,
                    );
                }
                text(
                    ui,
                    pos2(area.left() + area.width() * 0.64, mid),
                    Align2::RIGHT_CENTER,
                    &before,
                    regular(13.),
                    p.soft,
                );
                text(
                    ui,
                    pos2(area.right(), mid),
                    Align2::RIGHT_CENTER,
                    if same { "不变" } else { &after },
                    if changed { bold(13.) } else { regular(13.) },
                    if changed { p.accent } else { p.soft },
                );
                y += row_height;
                line(ui, lane(area, y, 0.), p.rule);
            }
            y += spacing;
            if plan.total > 64 {
                y += paragraph(
                    ui,
                    lane(area, y, 64.),
                    "合并后超过 64 项，无法导入。请先核对两份名单，不会截断或替换。",
                    regular(14.),
                    p.alert,
                ) + 8.;
            } else if !plan.changed {
                y += paragraph(
                    ui,
                    lane(area, y, 54.),
                    "两边支持的设置一致，没有需要导入的改动。",
                    regular(14.),
                    p.soft,
                ) + 8.;
            }
            if count > 0 {
                let label = if self.d.place.expanded {
                    "收起新增名单".to_owned()
                } else {
                    format!("新增 {count} 个应用，保留本机 {current} 个")
                };
                if self.button(
                    ui,
                    lane(area, y, 36.),
                    Target::new(
                        &label,
                        if self.d.place.expanded { "" } else { "right" },
                        Plain,
                    ),
                ) {
                    self.d.place.expanded = !self.d.place.expanded;
                }
                y += 42.;
                if self.d.place.expanded
                    && let Some(m) = &self.d.migration
                {
                    for name in &m.added {
                        y += paragraph(ui, lane(area, y, 36.), name, regular(13.), p.soft) + 8.;
                        line(ui, lane(area, y, 0.), p.rule);
                        y += 8.;
                    }
                }
            } else {
                y += paragraph(
                    ui,
                    lane(area, y, 32.),
                    "排除名单保持不变。",
                    regular(13.),
                    p.soft,
                ) + 10.;
            }
            if !names.is_empty() {
                y += paragraph(
                    ui,
                    lane(area, y, 54.),
                    &format!("旧版曾开启{names}。这些功能不会在这里启动。"),
                    regular(13.),
                    p.soft,
                ) + 10.;
            }
            y += paragraph(
                ui,
                lane(area, y, 64.),
                "不导入地址、密钥和授权。不会自动开始分享。原文件保持不变，回退程序版本不会撤销导入。",
                regular(13.),
                p.soft,
            ) + 12.;
            if plan.confirm && plan.ready() {
                if self.choice(
                    ui,
                    lane(area, y, 38.),
                    "已核对来源和排除名单",
                    "",
                    self.d.confirmed_source,
                    !self.d.busy,
                ) {
                    self.d.confirmed_source = !self.d.confirmed_source;
                }
                y += 43.;
            }
        }
        if self
            .d
            .migration
            .as_ref()
            .is_some_and(|m| m.source != MigrationSource::Imported)
        {
            if self.button(
                ui,
                rect(area.left(), y, 108., 36.),
                Target::new("重新读取", "retry", Plain).enabled(!self.d.busy),
            ) {
                self.d.review_import(s);
            }
            y += 40.;
        }
        y
    }
}
