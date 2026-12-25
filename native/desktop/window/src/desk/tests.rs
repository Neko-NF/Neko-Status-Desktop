use super::*;
use crate::canvas::Canvas;
use egui::{Event, PointerButton, RawInput};
use std::{env, path::PathBuf, time::Duration};

fn fixture() -> Snapshot {
    let mut s: Snapshot =
        serde_json::from_str(include_str!("../../../../../tests/next/daily.json")).unwrap();
    s.runtime = Runtime::Native;
    s
}

fn disconnected(age: u64) -> Snapshot {
    let mut s = fixture();
    s.stage = Stage::Waiting;
    s.issue = Some(Issue::Offline);
    s.next_at = Some(s.now + 30_000);
    s.last_ack = Some(s.now - age);
    s.scope.screen = true;
    s.receipts.truncate(2);
    let recent = &mut s.receipts[0];
    recent.outcome = Outcome::Unknown;
    recent.acknowledged_at = None;
    recent.image_result = ImageResult::Unknown;
    recent.screen = Frame::Mosaic;
    s.receipts[1].at = s.now - age - 1000;
    s.receipts[1].acknowledged_at = s.last_ack;
    s
}

fn confirmed_after(s: &mut Snapshot, basic_only: bool) {
    let mut next = s.receipts[0];
    s.now += if basic_only { 900 } else { 30_900 };
    s.next_at = Some(s.now + 30_000);
    next.id += 1;
    next.at = s.now - 850;
    next.title = if basic_only {
        Title::Retry
    } else {
        Title::Shared
    };
    next.screen = if basic_only {
        Frame::Retry
    } else {
        Frame::Mosaic
    };
    next.image_result = if basic_only {
        ImageResult::None
    } else {
        ImageResult::Stored
    };
    next.acknowledged_at = Some(s.now);
    next.outcome = Outcome::Confirmed;
    s.receipts.insert(0, next);
    s.stage = Stage::Confirmed;
    s.issue = None;
    s.last_ack = Some(s.now);
    let latest = s.samples.last_mut().unwrap();
    latest.at = s.now;
}

struct Viewport {
    ctx: Context,
    desk: Desk,
    state: Snapshot,
    canvas: Canvas,
    art: Art,
    clock: f64,
    size: [usize; 2],
    scale: f32,
    pixels: Vec<u32>,
    delay: Duration,
    contrast: Option<Palette>,
    raster: bool,
    tree: Option<egui::accesskit::TreeUpdate>,
    shapes: usize,
}

impl Viewport {
    fn new() -> Self {
        let ctx = Context::default();
        ctx.options_mut(|options| options.warn_on_id_clash = true);
        let art = Art::new(&ctx);
        Self {
            ctx,
            desk: Desk::default(),
            state: fixture(),
            canvas: Canvas::new(),
            art,
            clock: 0.,
            size: [520, 716],
            scale: 1.,
            pixels: Vec::new(),
            delay: Duration::MAX,
            contrast: None,
            raster: true,
            tree: None,
            shapes: 0,
        }
    }
    fn run(&mut self, events: Vec<Event>) -> Option<Effect> {
        self.clock += 1. / 30.;
        Art::theme(&self.ctx, self.state.prefs.theme, self.contrast);
        let [w, h] = self.size;
        let mut input = RawInput {
            time: Some(self.clock),
            events,
            screen_rect: Some(Rect::from_min_size(Pos2::ZERO, vec2(w as f32, h as f32))),
            ..RawInput::default()
        };
        input
            .viewports
            .get_mut(&egui::ViewportId::ROOT)
            .unwrap()
            .native_pixels_per_point = Some(self.scale);
        let mut action = None;
        let mut frame = self.ctx.run_ui(input, |ui| {
            let out = self.desk.render(
                ui,
                &mut self.art,
                &self.state,
                self.state.now,
                self.contrast,
            );
            if out.is_some() {
                assert!(action.is_none());
                action = out;
            }
        });
        // egui draws duplicate IDs into the frame and otherwise succeeds.
        // Catch collisions even for panels that have no screenshot baseline.
        fn check_shape(shape: &egui::Shape, page: Route) {
            match shape {
                egui::Shape::Vec(list) => list.iter().for_each(|s| check_shape(s, page)),
                egui::Shape::Text(text) => {
                    let line = text.galley.text();
                    assert!(
                        !line.starts_with("🔥 ") || !line.contains("use of widget ID"),
                        "ambiguous interaction on {page:?}: {line}"
                    );
                }
                _ => {}
            }
        }
        for shape in &frame.shapes {
            check_shape(&shape.shape, self.desk.place.page);
        }
        self.tree = frame.platform_output.accesskit_update.take();
        self.shapes = frame.shapes.len();
        if !self.raster {
            return action;
        }
        let size = self.size.map(|x| (x as f32 * self.scale).round() as usize);
        self.pixels.resize(size[0] * size[1], 0);
        self.delay = self
            .canvas
            .paint(&self.ctx, frame, &mut self.pixels, size)
            .1;
        action
    }
    fn layout() -> Self {
        let mut v = Self::new();
        v.raster = false;
        v
    }
    fn key(&mut self, key: Key, modifiers: Modifiers) -> Option<Effect> {
        let event = |pressed| Event::Key {
            key,
            pressed,
            physical_key: None,
            repeat: false,
            modifiers,
        };
        self.run(vec![event(true), event(false)])
    }
    fn idle(&mut self) {
        for _ in 0..3 {
            assert!(self.run(vec![]).is_none());
        }
    }
    fn at(&self, label: &str) -> (Rect, bool) {
        self.desk
            .hits
            .iter()
            .find(|(s, _, _)| s == label)
            .map(|(_, r, b)| (*r, *b))
            .unwrap_or_else(|| panic!("missing {label} on {:?}", self.desk.place.page))
    }
    fn click(&mut self, label: &str) -> Option<Effect> {
        self.idle();
        let (rect, enabled) = self.at(label);
        assert!(enabled, "{label} disabled");
        self.point(rect.center())
    }
    fn point(&mut self, pos: Pos2) -> Option<Effect> {
        let press = |pressed| Event::PointerButton {
            pos,
            button: PointerButton::Primary,
            pressed,
            modifiers: Modifiers::NONE,
        };
        self.run(vec![Event::PointerMoved(pos), press(true)]);
        self.run(vec![press(false)])
    }
    fn capture(&mut self, name: &str) {
        self.idle();
        let [w, h] = self.size.map(|x| (x as f32 * self.scale).round() as u32);
        assert!(self.pixels.iter().any(|&c| c != self.pixels[0]));
        for (name, r, _) in &self.desk.hits {
            assert!(
                r.is_finite()
                    && r.width() > 0.
                    && r.height() > 0.
                    && r.left() >= -1.
                    && r.right() <= self.size[0] as f32 + 1.,
                "invalid {name} {r:?} in {:?}",
                self.desk.place.page
            );
        }
        let Some(out) = env::var_os("NEKO_NATIVE_EVIDENCE") else {
            return;
        };
        let root = PathBuf::from(out);
        std::fs::create_dir_all(&root).unwrap();
        let mut encoder = png::Encoder::new(
            std::fs::File::create(root.join(format!("{name}.png"))).unwrap(),
            w,
            h,
        );
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        let bytes: Vec<u8> = self
            .pixels
            .iter()
            .flat_map(|p| [(p >> 16) as u8, (p >> 8) as u8, *p as u8])
            .collect();
        encoder
            .write_header()
            .unwrap()
            .write_image_data(&bytes)
            .unwrap();
    }
}

#[test]
fn visual_states_use_the_real_rasterizer() {
    let mut v = Viewport::new();
    v.capture("daily");
    v.state.prefs.theme = Theme::Dark;
    v.capture("dark");
    v.state.prefs.theme = Theme::Light;
    v.size = [960, 716];
    v.capture("wide");
    v.size = [360, 440];
    v.capture("compact");
    v.state.endpoint = format!(
        "https://{}example",
        ("studio-reference-".to_owned() + &"test-".repeat(8) + ".").repeat(3)
    );
    v.state.device = "设计实验室 · 书桌上的电脑".repeat(4);
    v.size = [344, 401];
    v.capture("long");
    let origin = v
        .desk
        .hits
        .iter()
        .find(|(name, _, _)| name.starts_with("查看完整服务地址"))
        .unwrap()
        .0
        .clone();
    v.state.prefs.reduced = true;
    v.click(&origin);
    v.capture("long-open");
    v.desk.reset();
    v.state = fixture();
    v.state.previous = Previous::Configured;
    v.state.stage = Stage::Paused;
    v.capture("old-small");
    v.state = disconnected(192_000);
    v.state.storage_warning = true;
    v.capture("offline-small");
    v.desk.enter(Preferences, &v.state);
    v.capture("settings-small");
    v.size = [520, 760];
    v.state.windows = true;
    v.state.storage_warning = false;
    v.state.startup_problem = Some(StartupProblem::Other);
    v.capture("startup-other");
    v.state.startup_problem = Some(StartupProblem::Unavailable);
    v.capture("startup-blocked");
    v.desk.reset();
    v.size = [520, 716];
    v.state = disconnected(192_000);
    v.capture("offline");
    v.state.stage = Stage::Paused;
    v.state.next_at = None;
    v.state.issue = None;
    v.capture("paused");
    v.state.stage = Stage::Denied;
    v.state.issue = Some(Issue::Denied);
    v.capture("binding-change");
    v.state = disconnected(86_400_000);
    v.size = [344, 401];
    v.capture("overnight");
    confirmed_after(&mut v.state, true);
    v.capture("resumed");
    confirmed_after(&mut v.state, false);
    v.capture("next-image");
    v.desk.enter(History, &v.state);
    v.capture("cross-day");
    v.desk.reset();
    v.state.receipts[0].image_result = ImageResult::Failed;
    v.size = [960, 716];
    v.capture("partial");
    v.state.stage = Stage::Waiting;
    v.state.before_report = true;
    v.state.prior_ack = true;
    v.state.scope = Scope::default();
    v.state.issue = Some(Issue::Offline);
    v.size = [360, 440];
    v.capture("preflight");
    v.size = [520, 716];
    v.state = fixture();
    v.contrast = Some(Palette::contrast(
        Color32::BLACK,
        Color32::WHITE,
        Color32::YELLOW,
        Color32::BLACK,
    ));
    v.capture("contrast");
    v.desk.enter(Forget, &v.state);
    v.contrast = Some(Palette::contrast(
        Color32::BLACK,
        Color32::from_rgb(0, 255, 255),
        Color32::YELLOW,
        Color32::BLACK,
    ));
    v.capture("contrast-remove");
    v.desk.reset();
    v.state.stage = Stage::Ready;
    v.desk.enter(Consent, &v.state);
    v.contrast = Some(Palette::contrast(
        Color32::WHITE,
        Color32::BLACK,
        Color32::BLACK,
        Color32::WHITE,
    ));
    v.capture("contrast-consent");
    v.desk.reset();
    v.state = fixture();
    v.contrast = None;
    v.state.scope.screen = true;
    v.desk.enter(Access, &v.state);
    v.capture("withdraw");
    v.desk.enter(Trial, &v.state);
    v.capture("trial");
    v.desk.trial.example = Example::Notes;
    v.capture("excluded");
    v.desk.trial.example = Example::Untitled;
    v.capture("untitled");
    v.desk.trial.example = Example::Unavailable;
    v.capture("unknown-foreground");
    v.desk.reset();
    v.state.stage = Stage::Local;
    v.state.paired = false;
    v.state.saved = false;
    v.state.scope = Scope::default();
    v.state.receipts.clear();
    v.state.last_ack = None;
    v.capture("first");
    let point_history = std::mem::take(&mut v.state.samples);
    v.capture("startup-empty");
    v.state.session_monitor_unavailable = true;
    v.size = [344, 401];
    v.capture("monitor");
    v.desk.enter(Preferences, &v.state);
    v.capture("monitor-recovery");
    v.desk.reset();
    v.state.session_monitor_unavailable = false;
    v.state.samples = point_history;
    v.state.storage_blocked = true;
    v.state.storage_warning = true;
    v.capture("settings-unreadable");
    v.desk.enter(Preferences, &v.state);
    v.capture("settings-recovery");
    v.desk.reset();
    v.state.storage_blocked = false;
    v.state.storage_warning = false;
    v.size = [520, 716];
    v.desk.enter(Pair, &v.state);
    v.capture("pair");
    v.desk.pairing.login = true;
    v.capture("login");
    v.desk.reset();
    v.state = fixture();
    v.state.stage = Stage::Ready;
    v.state.scope.title = false;
    v.state.next_at = None;
    v.state.receipts.clear();
    v.state.last_ack = None;
    for (route, name) in [
        (Consent, "scope"),
        (Preferences, "settings"),
        (Help, "keys"),
        (Handoff, "handoff"),
        (Forget, "forget"),
        (Updates, "update"),
    ] {
        v.desk.reset();
        v.desk.enter(route, &v.state);
        v.capture(name);
    }
    v.desk.reset();
    v.state.prefs.interval = 300;
    v.desk.enter(Consent, &v.state);
    v.capture("slow-consent");
    v.desk.reset();
    v.state = fixture();
    v.desk.enter(History, &v.state);
    v.capture("history");
    v.state.stage = Stage::Paused;
    v.state.next_at = None;
    for (previous, name) in [
        (Previous::Running, "old-running"),
        (Previous::Configured, "old-configured"),
        (Previous::Unknown, "old-unknown"),
    ] {
        v.state.previous = previous;
        v.desk.reset();
        v.desk.enter(Handoff, &v.state);
        v.capture(name);
    }
    v.desk.reset();
    v.state = fixture();
    v.size = [360, 440];
    for (scale, name) in [(1.25, "125"), (1.5, "150"), (2., "200")] {
        v.scale = scale;
        v.capture(name);
    }
}

#[test]
fn portable_results_cannot_offer_an_install_or_rollback() {
    for (size, name) in [([520, 716], "manual-update"), ([344, 401], "manual-short")] {
        let mut v = Viewport::new();
        v.ctx.enable_accesskit();
        v.state.windows = true;
        v.state.isolated = false;
        v.size = size;
        v.state.stage = Stage::Paused;
        v.state.update = Update {
            phase: Phase::Manual,
            version: Some("2.0.1".into()),
            // Stale metadata must never make another copy's rollback accessible.
            rollback: true,
            issue: None,
        };
        v.desk.enter(Updates, &v.state);
        v.capture(name);
        assert!(v.at("检查更新").1);
        let labels = format!("{:?}", v.tree);
        assert!(labels.contains("可手动更新至便携版 2.0.1"));
        for key in ["下载并验证", "准备安装", "回退到已验证的上一版本"] {
            assert!(!v.desk.hits.iter().any(|(label, _, _)| label == key));
            assert!(!labels.contains(key));
        }
        v.state.update.version = None;
        v.idle();
        let labels = format!("{:?}", v.tree);
        assert!(labels.contains("未找到较新的匹配便携包"));
        assert!(!labels.contains("2.0.1"));
        v.desk.enter(Rollback, &v.state);
        v.idle();
        assert!(!v.at("确认并退出").1);
    }
}

#[test]
fn click_stop_is_a_direct_safe_command() {
    let mut v = Viewport::new();
    assert!(matches!(
        v.click("暂停分享"),
        Some(Effect::Send(Command::Pause {}, Finish::Paused))
    ));
}

fn answer(s: &Snapshot) -> Reply {
    Reply {
        state: s.clone(),
        issue: None,
        preview: None,
        migration: None,
    }
}

#[test]
fn hidden_verification_or_grant_discards_the_intent_and_ignores_late_replies() {
    let mut v = Viewport::layout();
    v.state.stage = Stage::Local;
    v.state.paired = false;
    assert!(v.click("连接服务").is_none());
    assert_eq!(v.desk.place.page, Pair);
    v.desk.pairing.secret = Zeroizing::new("fixture-temporary".into());
    let verification = v.click("验证并配对");
    assert!(matches!(
        verification,
        Some(Effect::Send(Command::Pair(_), Finish::Verified))
    ));
    assert!(v.desk.pairing.secret.is_empty());
    v.desk.busy = true;
    let old = v.desk.generation;
    assert!(
        matches!(v.desk.hidden(),Some(Command::CancelPair{context}) if context==v.state.context)
    );
    v.state.connecting = true;
    assert!(
        v.desk
            .complete(old, Finish::Verified, answer(&v.state))
            .is_none()
    );
    assert_eq!(v.desk.place.page, Home);
    assert!(v.desk.pairing.user.is_empty() && v.desk.pairing.secret.is_empty());

    v.state = fixture();
    v.state.stage = Stage::Ready;
    v.click("核对分享范围");
    v.idle();
    assert!(!v.at("确认并开始").1);
    assert!(!v.at("屏幕截图").1);
    v.click("设备状态");
    v.click("屏幕截图");
    v.click("15 分钟");
    let start = v.click("确认并开始");
    assert!(
        matches!(start,Some(Effect::Send(Command::Start{scope,minutes:15,context},Finish::Home(_))) if context==v.state.context&&scope.screen&&!scope.title)
    );
    v.desk.busy = true;
    let old = v.desk.generation;
    assert!(matches!(v.desk.hidden(), Some(Command::Pause {})));
    assert!(
        v.desk
            .complete(old, Finish::Home("late"), answer(&v.state))
            .is_none()
    );
    assert!(v.desk.info.is_none() && !v.desk.grant.basic && !v.desk.grant.scope.screen);
}

#[test]
fn only_a_current_verification_advances_to_an_empty_consent_form() {
    let mut v = Viewport::layout();
    v.state.stage = Stage::Local;
    v.state.paired = false;
    v.desk.enter(Pair, &v.state);
    v.state.connecting = true;
    let ticket = v.desk.generation;
    let next = v.desk.complete(ticket, Finish::Verified, answer(&v.state));
    assert!(
        matches!(next,Some(Effect::Send(Command::AcceptPair{context},Finish::Linked)) if context==v.state.context)
    );
    v.desk.busy = true;
    v.key(Key::Escape, Modifiers::NONE);
    assert_eq!(v.desk.place.page, Pair);
    v.state.connecting = false;
    v.state.paired = true;
    v.state.stage = Stage::Ready;
    v.state.context += 1;
    assert!(
        v.desk
            .complete(ticket, Finish::Linked, answer(&v.state))
            .is_none()
    );
    v.idle();
    assert_eq!(v.desk.place.page, Consent);
    assert!(!v.desk.grant.basic && !v.desk.grant.scope.title && !v.desk.grant.scope.screen);
    v.click("设备状态");
    v.click("应用与窗口标题");
    v.click("屏幕截图");
    v.click("设备状态");
    assert!(!v.desk.grant.basic && !v.desk.grant.scope.title && !v.desk.grant.scope.screen);
}

#[test]
fn pause_has_no_empty_frame_and_invalidates_an_open_forget_confirmation() {
    let mut v = Viewport::layout();
    v.desk.enter(Forget, &v.state);
    v.idle();
    assert!(v.at("移除本机配对").1);
    assert!(matches!(
        v.key(Key::Period, Modifiers::CTRL),
        Some(Effect::Send(Command::Pause {}, Finish::Paused))
    ));
    assert!(v.shapes > 8);
    v.state.stage = Stage::Paused;
    v.state.context += 1;
    v.desk
        .complete(v.desk.generation, Finish::Paused, answer(&v.state));
    v.idle();
    assert_eq!(v.desk.place.page, Home);
    assert!(matches!(v.desk.info, Some((_, true))));
    assert!(
        v.desk
            .hits
            .iter()
            .all(|(name, _, _)| name != "移除本机配对")
    );
}

#[test]
fn protected_input_is_absent_from_accessibility_output_and_clears_on_account_change() {
    let mut v = Viewport::layout();
    v.state.stage = Stage::Local;
    v.state.paired = false;
    v.ctx.enable_accesskit();
    v.desk.enter(Pair, &v.state);
    let private = "fixture-x-not-for-readers";
    v.desk.pairing.secret = Zeroizing::new(private.into());
    v.idle();
    let tree = v.tree.as_ref().unwrap();
    assert!(
        tree.nodes
            .iter()
            .any(|(_, node)| node.role() == egui::accesskit::Role::PasswordInput)
    );
    assert!(!format!("{tree:?}").contains(private));
    v.click("账号登录");
    assert!(v.desk.pairing.login && v.desk.pairing.secret.is_empty());
    v.desk.pairing.user = Zeroizing::new("synthetic".into());
    v.desk.pairing.secret = Zeroizing::new(private.into());
    v.key(Key::Escape, Modifiers::NONE);
    assert_eq!(v.desk.place.page, Home);
    assert!(v.desk.pairing.user.is_empty() && v.desk.pairing.secret.is_empty());
}

#[test]
fn one_or_all_revocations_target_the_intended_scope() {
    for (name, item) in [
        ("撤回标题", Item::Title),
        ("撤回截图", Item::Screen),
        ("撤回全部并停发", Item::All),
    ] {
        let mut v = Viewport::layout();
        v.state.scope.screen = true;
        v.click("查看与撤回");
        let action = v.click(name);
        let Some(Effect::Send(
            Command::Withdraw {
                item: sent,
                context,
            },
            finish,
        )) = action
        else {
            panic!("missing reduction")
        };
        assert_eq!(sent, item);
        assert_eq!(context, v.state.context);
        v.state.context += 1;
        v.state.scope.title = item == Item::Screen;
        v.state.scope.screen = item == Item::Title;
        if item == Item::All {
            v.state.stage = Stage::Paused;
        }
        assert!(
            v.desk
                .complete(v.desk.generation, finish, answer(&v.state))
                .is_none()
        );
        v.idle();
        if item == Item::All {
            assert_eq!(v.desk.place.page, Home);
        } else {
            assert_eq!(v.desk.place.page, Access);
            assert!(!v.desk.hits.iter().any(|(n, _, _)| n == name));
            assert!(v.key(Key::Enter, Modifiers::NONE).is_none());
            assert_eq!(v.desk.place.page, Home);
        }
    }
}

#[test]
fn no_permission_is_under_the_fixed_footer_at_any_supported_short_height() {
    let mut v = Viewport::layout();
    for warning in [false, true] {
        v.state.storage_warning = warning;
        if warning {
            v.state = disconnected(192_000);
            v.state.storage_warning = true;
        }
        for width in [344, 360, 520] {
            for h in 401..=700 {
                v.size = [width, h];
                assert!(v.run(vec![]).is_none());
                let dock = v
                    .desk
                    .hits
                    .iter()
                    .find(|(n, _, _)| n.starts_with("分享记录，"))
                    .unwrap()
                    .1;
                let mut prior = 47.;
                for name in ["权限 屏幕截图", "权限 设备状态", "权限 应用与窗口标题"]
                {
                    let (row, _) = v.at(name);
                    assert!(
                        row.top() >= prior - 0.01 && row.bottom() <= dock.top() + 0.25,
                        "{name} at {width}x{h} warning={warning} {row:?} dock={dock:?}"
                    );
                    prior = row.bottom();
                }
                assert!(v.at("暂停分享").0.bottom() <= h as f32);
            }
        }
    }
}

#[test]
fn receipt_focus_survives_live_acknowledgements_and_returns_after_escape() {
    let mut v = Viewport::layout();
    v.idle();
    let link = v
        .desk
        .hits
        .iter()
        .find(|(s, _, _)| s.starts_with("分享记录，"))
        .unwrap()
        .1;
    let focus = |v: &Viewport| v.ctx.memory(|m| m.focused());
    let mut found = false;
    for _ in 0..10 {
        v.key(Key::Tab, Modifiers::NONE);
        v.idle();
        if focus(&v)
            .and_then(|id| v.ctx.read_response(id))
            .is_some_and(|r| r.rect == link)
        {
            found = true;
            break;
        }
    }
    assert!(found);
    let before = focus(&v).unwrap();
    for _ in 0..3 {
        v.state.last_ack = Some(v.state.last_ack.unwrap() + 1000);
        v.state.now += 1000;
        v.idle();
        assert_eq!(focus(&v), Some(before));
    }
    v.key(Key::Enter, Modifiers::NONE);
    v.idle();
    assert_eq!(v.desk.place.page, History);
    v.key(Key::Escape, Modifiers::NONE);
    v.idle();
    assert_eq!(v.desk.place.page, Home);
    assert_eq!(focus(&v), Some(before));
}

#[test]
fn reading_position_tracks_the_same_receipt_when_a_new_one_arrives() {
    let mut v = Viewport::layout();
    v.state.prefs.reduced = true;
    v.desk.enter(History, &v.state);
    v.idle();
    v.key(Key::PageDown, Modifiers::NONE);
    v.idle();
    let original = v.desk.place.offset;
    assert!(original > 0.);
    let mut first = v.state.receipts[0];
    first.id += 1;
    v.state.receipts.insert(0, first);
    v.state.receipts.truncate(RECEIPTS);
    v.idle();
    assert!(
        (v.desk.place.offset - original - home::ROW_HEIGHT).abs() <= 1.,
        "offset {original} -> {}",
        v.desk.place.offset
    );
    v.click("返回最新记录");
    v.idle();
    assert!(v.desk.place.offset <= 1.);
}

#[test]
fn hidden_windows_drop_sensitive_routes_and_keep_only_safe_positions() {
    let mut v = Viewport::layout();
    for page in [
        Home,
        History,
        Preferences,
        Trial,
        Pair,
        Consent,
        Forget,
        Updates,
        Help,
        Access,
    ] {
        v.desk.reset();
        v.desk.enter(page, &v.state);
        v.desk.place.offset = 41.;
        v.desk.pairing.secret = Zeroizing::new("fixture".into());
        v.desk.grant.basic = true;
        v.desk.trial.rule = "fixture.exe".into();
        assert!(v.desk.hidden().is_none());
        assert!(
            !v.desk.grant.basic && v.desk.pairing.secret.is_empty() && v.desk.trial.rule.is_empty()
        );
        if matches!(page, Home | History | Preferences) {
            assert_eq!(v.desk.place.page, page);
            assert_eq!(v.desk.place.offset, 41.);
        } else {
            assert_eq!(v.desk.place.page, Home);
            assert_eq!(v.desk.place.offset, 0.);
        }
    }
    v.desk.enter(Install, &v.state);
    v.desk.busy = true;
    v.key(Key::Escape, Modifiers::NONE);
    assert_eq!(v.desk.place.page, Install);
    assert!(v.desk.hidden().is_none());
    assert!(v.desk.busy && v.desk.place.page == Install);
}

#[test]
fn trial_radio_selection_is_visible_to_the_keyboard_and_accesskit() {
    use egui::accesskit::{Action, ActionRequest, Role, Toggled, TreeId};
    let labels = ["编辑器", "便笺", "无标题", "未识别"];
    let radio = |v: &Viewport, label: &str| {
        let tree = v.tree.as_ref().unwrap();
        let mut matches = tree
            .nodes
            .iter()
            .filter(|(_, n)| n.role() == Role::RadioButton && n.label() == Some(label));
        let (id, node) = matches.next().unwrap();
        assert!(matches.next().is_none() && !node.is_disabled());
        assert!(node.supports_action(Action::Click) && node.supports_action(Action::Focus));
        (*id, node.toggled(), tree.focus == *id)
    };
    let event = |target_node, action| {
        Event::AccessKitActionRequest(ActionRequest {
            action,
            target_node,
            target_tree: TreeId::ROOT,
            data: None,
        })
    };
    for size in [[344, 401], [520, 681], [520, 716]] {
        let mut v = Viewport::layout();
        v.size = size;
        v.state.stage = Stage::Local;
        v.state.paired = false;
        v.state.scope = Scope::default();
        v.ctx.enable_accesskit();
        v.desk.enter(Trial, &v.state);
        v.idle();
        for label in labels {
            let cell = v.at(label).0;
            assert!(cell.top() >= v.at("返回").0.bottom());
            assert!(cell.bottom() <= v.at("完成").0.top());
        }
        assert_eq!(radio(&v, labels[0]).1, Some(Toggled::True));
        for (i, key) in [
            (1, None),
            (2, Some(Key::Space)),
            (3, Some(Key::Enter)),
            (0, None),
        ] {
            let target = radio(&v, labels[i]).0;
            if let Some(key) = key {
                assert!(v.run(vec![event(target, Action::Focus)]).is_none());
                v.idle();
                assert!(radio(&v, labels[i]).2);
                assert!(v.key(key, Modifiers::NONE).is_none());
            } else {
                assert!(v.run(vec![event(target, Action::Click)]).is_none());
            }
            assert!(v.run(vec![]).is_none());
            for (j, label) in labels.iter().enumerate() {
                let expected = if i == j {
                    Toggled::True
                } else {
                    Toggled::False
                };
                assert_eq!(radio(&v, label).1, Some(expected));
            }
        }
    }
}

#[test]
fn the_trial_keeps_one_polite_result_visible_with_the_four_controls() {
    use egui::accesskit::Live;
    for size in [[344, 401], [610, 401], [360, 440], [520, 716]] {
        let mut v = Viewport::new();
        v.size = size;
        v.ctx.enable_accesskit();
        v.state.stage = Stage::Local;
        v.state.paired = false;
        v.state.scope = Scope::default();
        v.desk.enter(Trial, &v.state);
        let mut previous = None;
        for (label, subject) in [
            ("编辑器", "Editor.exe"),
            ("便笺", "Notes.exe"),
            ("无标题", "Reader.exe"),
            ("未识别", "无法识别前台"),
        ] {
            assert!(v.click(label).is_none());
            v.idle();
            let tree = v.tree.as_ref().unwrap();
            let mut updates = tree
                .nodes
                .iter()
                .filter(|(_, n)| n.live() == Some(Live::Polite));
            let (id, result) = updates.next().unwrap();
            assert!(updates.next().is_none());
            assert_eq!(previous.get_or_insert(*id), id);
            let note = result.label().or_else(|| result.value()).unwrap_or("");
            assert!(note.contains(subject), "{label}: {note}");
            let bounds = result.bounds().unwrap();
            assert!(bounds.y0 >= f64::from(v.at(label).0.bottom()));
            assert!(bounds.y1 <= f64::from(v.at("完成").0.top() - 10.));
            if label == "便笺" {
                match size {
                    [344, 401] => v.capture("trial-small"),
                    [610, 401] => v.capture("trial-short"),
                    [520, 716] => v.capture("trial-local"),
                    _ => {}
                }
            }
        }
    }
}

#[test]
fn synthetic_foregrounds_obey_stacking_order_and_do_not_mutate_the_grant() {
    let mut v = Viewport::layout();
    v.state.scope.screen = true;
    let grant = v.state.scope.clone();
    v.desk.enter(Trial, &v.state);
    v.idle();
    let left = v.at("编辑器").0;
    let right = v.at("未识别").0;
    let center = left.left().midpoint(right.right());
    let width = (center - left.left() + 4. - 18.).min(193.);
    let point = |x: f32, y: f32| {
        pos2(
            center - 18. - width + x * width / 160.,
            left.top() + 55. + y * width / 160.,
        )
    };
    for (x, y, expected) in [
        (73., 52., Example::Regular),
        (30., 35., Example::Untitled),
        (73., 52., Example::Untitled),
        (153., 72., Example::Untitled),
        (70., 94., Example::Untitled),
        (120., 62., Example::Regular),
        (123., 24., Example::Notes),
        (116., 41., Example::Notes),
        (142., 17., Example::Notes),
        (115., 70., Example::Regular),
        (116., 41., Example::Regular),
    ] {
        assert!(v.point(point(x, y)).is_none());
        v.idle();
        assert_eq!(v.desk.trial.example, expected);
        assert!(v.state.scope == grant);
    }
}

#[test]
fn privacy_preview_never_changes_an_existing_grant() {
    let mut v = Viewport::layout();
    v.state.scope.screen = true;
    let original = v.state.scope.clone();
    v.desk.enter(Trial, &v.state);
    for label in [
        "便笺",
        "无标题",
        "未识别",
        "编辑器",
        "模拟允许截图",
        "模拟允许标题",
    ] {
        assert!(v.click(label).is_none());
        assert!(v.state.scope == original);
    }
    assert!(v.click("完成").is_none());
    assert_eq!(v.desk.place.page, Home);
    assert!(v.state.scope == original);
}

#[test]
fn state_copy_separates_operational_status_from_historical_results() {
    let mut s = fixture();
    s.receipts[0].outcome = Outcome::Unknown;
    s.receipts[0].acknowledged_at = None;
    s.stage = Stage::Denied;
    let status = heading(&s, s.now);
    assert_eq!(status.headline, "设备验证异常");
    assert_eq!(status.note, "内容可能已送达");
    assert!(status.attention && status.warning);
    s.stage = Stage::Paused;
    assert_eq!(heading(&s, s.now).note, "上次发送结果未知");
    s.stage = Stage::Sending;
    s.until = Some(s.now + 50);
    assert_eq!(crate::stale_delay(&s, s.now), Duration::from_millis(50));
    assert_eq!(heading(&s, s.now + 50).headline, "已到停止时间");
    assert!(heading(&s, s.now + 50).line.contains("尚未确认"));
    assert!(expired(s.now, s.now + 1, 15_000));
}

#[test]
fn contrast_uses_system_foreground_background_pairs_and_not_one_channel() {
    for (bg, text) in [
        (Color32::BLACK, Color32::WHITE),
        (Color32::WHITE, Color32::BLACK),
        (Color32::BLACK, Color32::from_rgb(0, 255, 255)),
    ] {
        let p = Palette::contrast(bg, text, text, bg);
        assert_eq!(p.dark, bg == Color32::BLACK);
        assert_eq!(p.ink, text);
        assert_eq!(p.paper, bg);
        assert_eq!(p.action, text);
        assert_eq!(p.on, bg);
        assert_eq!(p.danger, text);
        assert_eq!(p.focus, text);
    }
}

#[test]
fn overlong_paste_must_never_become_a_valid_pairing_target_or_secret() {
    let mut v = Viewport::layout();
    v.state.stage = Stage::Local;
    v.state.paired = false;
    v.desk.enter(Pair, &v.state);
    let origin = format!("https://{}example", "a.".repeat(120));
    assert_eq!(origin.len(), 255);
    assert!(validate::endpoint(&origin).is_ok());
    v.desk.pairing.address.clear();
    v.desk.pairing.secret = Zeroizing::new("synthetic".into());
    v.click("服务地址");
    v.run(vec![Event::Paste(format!("{origin}.invalid"))]);
    assert!(v.click("验证并配对").is_none());
    assert!(v.desk.info.is_some());
    // The rejected address also invalidates credentials for the old one.
    assert!(v.desk.pairing.secret.is_empty());
    v.desk.pairing.address = v.state.endpoint.clone();
    v.desk.pairing.secret.zeroize();
    v.click("账号登录");
    v.click("设备密钥");
    v.run(vec![Event::Paste("x".repeat(2500))]);
    assert!(v.desk.pairing.secret.len() > 2048);
    assert!(v.click("验证并配对").is_none());
    v.click("账号登录");
    v.desk.pairing.user = Zeroizing::new("🧪".repeat(65));
    v.desk.pairing.secret = Zeroizing::new("y".repeat(2048));
    assert!(v.click("验证并配对").is_none());
    assert_eq!(v.desk.pairing.secret.len(), 2048);
    v.desk.pairing.user = Zeroizing::new("🧪".repeat(64));
    assert!(matches!(
        v.click("验证并配对"),
        Some(Effect::Send(Command::Pair(_), Finish::Verified))
    ));
}

#[test]
fn failed_removal_preserves_disk_warning_and_a_safe_retry_path() {
    let mut v = Viewport::layout();
    v.state.saved = true;
    v.desk.enter(Preferences, &v.state);
    v.click("管理配对");
    let Some(Effect::Send(Command::Forget { .. }, finish)) = v.click("移除本机配对") else {
        panic!("expected removal command")
    };
    v.desk.busy = true;
    v.state.context += 1;
    v.state.paired = false;
    v.state.stage = Stage::Local;
    v.state.locked_credential = true;
    v.state.storage_warning = true;
    let mut failed = answer(&v.state);
    failed.issue = Some(Issue::Storage);
    v.desk.complete(v.desk.generation, finish, failed);
    v.idle();
    assert!(matches!(v.desk.info,Some((msg,true)) if msg.contains("密钥可能仍在本机")));
    assert_eq!(v.desk.place.page, Home);
    v.click("处理配对");
    v.idle();
    assert_eq!(v.desk.place.page, Forget);
    assert!(v.at("移除本机配对").1);
}

#[test]
fn recoverable_warning_never_prefills_a_fallback_destination() {
    let mut v = Viewport::layout();
    v.state.stage = Stage::Local;
    v.state.paired = false;
    v.state.storage_warning = true;
    assert!(!v.state.endpoint.is_empty());
    v.desk.begin(&v.state);
    v.idle();
    assert_eq!(v.desk.place.page, Pair);
    assert!(v.desk.pairing.address.is_empty());
    v.desk.pairing.secret = Zeroizing::new("synthetic".into());
    assert!(v.click("验证并配对").is_none());
    v.desk.reset();
    v.state.storage_warning = false;
    v.desk.begin(&v.state);
    assert_eq!(v.desk.pairing.address, v.state.endpoint);
}

#[test]
fn unreadable_profile_dismisses_secrets_and_only_opens_read_only_recovery() {
    let mut v = Viewport::layout();
    v.state.stage = Stage::Local;
    v.state.paired = false;
    v.state.scope = Scope::default();
    v.desk.enter(Pair, &v.state);
    v.desk.pairing.secret = Zeroizing::new("fixture".into());
    v.state.storage_warning = true;
    v.state.storage_blocked = true;
    v.idle();
    assert!(v.desk.pairing.secret.is_empty());
    assert_eq!(v.desk.place.page, Home);
    assert!(v.at("查看原因").1);
    v.click("隐私试算");
    v.idle();
    assert_eq!(v.desk.place.page, Trial);
    assert!(!v.desk.trial.can_edit);
    v.click("完成");
    v.idle();
    v.key(Key::Enter, Modifiers::CTRL);
    v.idle();
    assert_eq!(v.desk.place.page, Preferences);
    assert!(
        !v.desk
            .hits
            .iter()
            .any(|(name, _, _)| name == "连接服务" || name == "深色")
    );
    assert!(matches!(v.click("退出 Neko"), Some(Effect::Exit)));
}

#[test]
fn missing_session_monitor_erases_credentials_and_explains_how_to_exit() {
    let mut v = Viewport::layout();
    v.state.stage = Stage::Local;
    v.state.paired = false;
    v.state.scope = Scope::default();
    v.desk.enter(Pair, &v.state);
    v.desk.pairing.secret = Zeroizing::new("fixture".into());
    v.state.session_monitor_unavailable = true;
    v.idle();
    assert!(v.desk.pairing.secret.is_empty());
    assert_eq!(v.desk.place.page, Home);
    assert!(v.at("查看原因").1);
    v.key(Key::Enter, Modifiers::CTRL);
    v.idle();
    assert_eq!(v.desk.place.page, Preferences);
    assert!(
        !v.desk
            .hits
            .iter()
            .any(|(name, _, _)| name == "连接服务" || name == "深色")
    );
    assert!(matches!(v.click("退出 Neko"), Some(Effect::Exit)));
}

#[test]
fn synthetic_profile_never_prefills_or_accepts_a_live_pairing_origin() {
    let mut v = Viewport::layout();
    v.state.stage = Stage::Local;
    v.state.paired = false;
    v.state.isolated = true;
    v.state.storage_warning = false;
    v.state.endpoint = "https://service.invalid".into();
    v.desk.enter(Pair, &v.state);
    v.idle();
    assert!(v.desk.pairing.address.is_empty());
    v.desk.pairing.address = v.state.endpoint.clone();
    v.desk.pairing.secret = Zeroizing::new("neko-test-only".into());
    assert!(v.click("验证并配对").is_none());
    assert!(v.desk.info.is_some_and(|(m, _)| m.contains("隔离试用")));
    v.desk.pairing.address = "http://127.0.0.1:3200".into();
    assert!(matches!(
        v.click("验证并配对"),
        Some(Effect::Send(Command::Pair(_), Finish::Verified))
    ));
}

#[test]
fn tray_loss_keeps_a_distinct_minimize_control_even_after_erasing_a_form() {
    let mut v = Viewport::layout();
    v.state.stage = Stage::Local;
    v.state.paired = false;
    v.state.scope = Scope::default();
    v.desk.tray_lost();
    v.idle();
    assert!(v.at("最小化").1);
    assert!(v.desk.info.is_some_and(|(text, _)| text.contains("将退出")));
    v.desk.enter(Pair, &v.state);
    v.desk.pairing.secret = Zeroizing::new("fixture".into());
    v.desk.hidden();
    v.idle();
    assert!(v.desk.pairing.secret.is_empty());
    assert!(matches!(v.click("最小化"), Some(Effect::Hide)));
    assert!(!v.desk.hits.iter().any(|(label, _, _)| label == "收回托盘"));
}

#[test]
fn delayed_accessibility_clicks_cannot_grant_a_reopened_consent_form() {
    use egui::accesskit::{Action, ActionRequest, NodeId, TreeId};
    let mut v = Viewport::layout();
    v.state.stage = Stage::Ready;
    v.state.scope = Scope::default();
    v.ctx.enable_accesskit();
    v.desk.enter(Consent, &v.state);
    v.idle();
    v.click("设备状态");
    v.idle();
    let target = |v: &Viewport, title: &str| {
        v.tree
            .as_ref()
            .unwrap()
            .nodes
            .iter()
            .find(|(_, n)| n.label() == Some(title) && n.supports_action(Action::Click))
            .map(|(id, _)| *id)
            .expect("No such consent button")
    };
    let event = |target_node: NodeId| {
        Event::AccessKitActionRequest(ActionRequest {
            target_node,
            action: Action::Click,
            target_tree: TreeId::ROOT,
            data: None,
        })
    };
    let old_generation = v.desk.generation;
    let basic = target(&v, "设备状态");
    let screen = target(&v, "屏幕截图");
    let start = target(&v, "确认并开始");
    assert!(v.desk.hidden().is_none());
    v.idle();
    // A real pause invalidates old commands, but a UI action resolves its
    // command only after being delivered to the current page.
    v.state.stage = Stage::Paused;
    v.state.context += 1;
    v.desk.enter(Consent, &v.state);
    v.idle();
    assert_ne!(old_generation, v.desk.generation);
    assert_ne!(basic, target(&v, "设备状态"));
    assert!(v.run(vec![event(basic)]).is_none());
    assert!(!v.desk.grant.basic);
    // Even after a new, deliberate selection enables the remaining
    // controls, neither a stale optional scope nor a stale Start is valid.
    let current = target(&v, "设备状态");
    assert!(v.run(vec![event(current)]).is_none());
    v.idle();
    assert!(v.desk.grant.basic);
    assert_ne!(screen, target(&v, "屏幕截图"));
    assert_ne!(start, target(&v, "确认并开始"));
    assert!(v.run(vec![event(screen)]).is_none());
    assert!(!v.desk.grant.scope.screen);
    assert!(v.run(vec![event(start)]).is_none());
    let submit = target(&v, "确认并开始");
    assert!(matches!(
        v.run(vec![event(submit)]),
        Some(Effect::Send(Command::Start { context, scope, .. }, _))
            if context == v.state.context && !scope.title && !scope.screen
    ));
}

#[test]
fn assistive_text_replacement_is_write_only_scoped_and_cannot_submit() {
    use egui::accesskit::{Action, ActionData, ActionRequest, NodeId, Role, TreeId};
    let mut v = Viewport::layout();
    v.state.stage = Stage::Local;
    v.state.paired = false;
    v.ctx.enable_accesskit();
    v.desk.enter(Pair, &v.state);
    v.idle();
    let field = |v: &Viewport, role| {
        v.tree
            .as_ref()
            .unwrap()
            .nodes
            .iter()
            .find(|(_, n)| n.role() == role && n.supports_action(Action::SetValue))
            .map(|(id, _)| *id)
            .expect("missing editable field")
    };
    let set = |v: &mut Viewport, target_node: NodeId, text: &str| {
        let request = ActionRequest {
            target_node,
            action: Action::SetValue,
            target_tree: TreeId::ROOT,
            data: Some(ActionData::Value(text.into())),
        };
        v.desk.replace_accessible_value(request, &v.state).is_some()
    };
    let origin = field(&v, Role::TextInput);
    let key = field(&v, Role::PasswordInput);
    assert!(set(&mut v, origin, "https://fixture.example"));
    assert!(!set(&mut v, key, "previous-destination"));
    v.idle();
    let key = field(&v, Role::PasswordInput);
    assert!(set(&mut v, key, "synthetic-key-write-only"));
    v.idle();
    assert_eq!(v.desk.pairing.address, "https://fixture.example");
    assert_eq!(v.desk.pairing.secret.as_str(), "synthetic-key-write-only");
    assert!(!format!("{:?}", v.tree).contains("synthetic-key-write-only"));
    assert!(v.desk.action.is_none());
    v.desk.busy = true;
    assert!(!set(&mut v, key, "not-while-busy"));
    v.idle();
    assert!(
        !v.tree
            .as_ref()
            .unwrap()
            .nodes
            .iter()
            .any(|(_, n)| n.role() == Role::PasswordInput && n.supports_action(Action::SetValue))
    );
    v.desk.busy = false;
    assert!(set(&mut v, origin, "https://wrong.\nexample"));
    assert!(v.desk.pairing.address.is_empty() && v.desk.info.is_some());
    assert!(!set(&mut v, key, "previous-destination"));
    assert!(v.desk.pairing.secret.is_empty());
    v.idle();
    let key = field(&v, Role::PasswordInput);
    assert!(set(&mut v, key, &"x".repeat(2049)));
    assert!(v.desk.pairing.secret.is_empty());
    v.click("账号登录");
    v.idle();
    assert!(!set(&mut v, key, "previous"));
    let password = field(&v, Role::PasswordInput);
    assert_ne!(key, password);
    assert!(set(&mut v, password, "per-account"));
    v.desk.hidden();
    v.desk.enter(Pair, &v.state);
    v.idle();
    assert!(!set(&mut v, password, "late"));
    assert!(v.desk.pairing.secret.is_empty());
    assert_ne!(key, field(&v, Role::PasswordInput));
    v.state.session_monitor_unavailable = true;
    let newest = field(&v, Role::PasswordInput);
    assert!(!set(&mut v, newest, "blocked"));
    v.idle();
    assert!(v.desk.pairing.secret.is_empty());
}

#[test]
fn privacy_trial_matches_the_shared_bgra_and_all_160_protected_cells() {
    // The web regression pins these same two FNV-1a checksums. PNG
    // compression and scanline filters are allowed to differ.
    fn checksum(bytes: impl Iterator<Item = u8>) -> u32 {
        bytes.fold(2166136261, |h, n| (h ^ u32::from(n)).wrapping_mul(16777619))
    }
    for (kind, raw, protected) in [
        (Example::Regular, 0x6be3d3dc, 0x89fb8f65),
        (Example::Notes, 0x1649e44f, 0x31ef48e5),
        (Example::Untitled, 0xbbc86cdb, 0x30b9e265),
    ] {
        let mut source = scene::pixels(kind).unwrap();
        assert_eq!((source.width, source.height), (160, 100));
        assert!(source.pixels.as_chunks::<4>().0.iter().all(|p| p[3] == 255));
        assert_eq!(checksum(source.pixels.iter().copied()), raw);
        let output = scene::mosaic(&source).unwrap();
        assert_eq!(output.size, [16, 10]);
        let rgb = output.pixels.iter().flat_map(|c| [c.r(), c.g(), c.b()]);
        assert_eq!(checksum(rgb), protected);
        source.pixels[3] = 127;
        assert!(scene::mosaic(&source).is_none());
    }
}

#[test]
fn privacy_trial_never_paints_cached_cells_when_the_example_withholds_the_image() {
    let mut v = Viewport::new();
    v.ctx.enable_accesskit();
    v.state.scope.screen = true;
    v.state.scope.excluded = vec!["Notes.exe".into()];
    let grant = v.state.scope.clone();
    v.desk.enter(Trial, &v.state);
    let pixels =
        |v: &Viewport, rgb: u32| v.pixels.iter().filter(|&&c| c & 0x00ff_ffff == rgb).count();
    for (mode, screen, include, reason) in [
        (Example::Regular, true, true, "仅保护图"),
        (Example::Private, true, false, "截图已排除"),
        (Example::Notes, true, false, "截图已排除"),
        (Example::Untitled, true, true, "仅保护图"),
        (Example::Unavailable, true, false, "截图保护性跳过"),
        (Example::Regular, false, false, "截图关闭"),
        (Example::Regular, true, true, "仅保护图"),
    ] {
        v.desk.trial.example = mode;
        v.desk.trial.scope.screen = screen;
        v.idle();
        assert!(pixels(&v, 0xa8cae9) > 500, "synthetic desktop");
        assert_eq!(pixels(&v, 0xb0d0f0) > 500, include, "protected sky");
        let labels = format!("{:?}", v.tree);
        assert!(labels.contains("分享任务照常继续"));
        assert!(labels.contains("只用合成画面试算"));
        assert!(labels.contains(reason));
        assert!(v.state.scope == grant);
    }
    v.state.stage = Stage::Expired;
    v.state.context += 1;
    v.idle();
    let labels = format!("{:?}", v.tree);
    assert!(labels.contains("本版本当前未分享"));
    assert!(!labels.contains("请先暂停"));
    v.desk.reset();
    v.state.stage = Stage::Local;
    v.state.paired = false;
    v.state.scope = Scope::default();
    v.contrast = Some(Palette::contrast(
        Color32::BLACK,
        Color32::WHITE,
        Color32::YELLOW,
        Color32::BLACK,
    ));
    v.desk.enter(Trial, &v.state);
    v.idle();
    assert!(pixels(&v, 0xb0d0f0) > 500);
    assert!(format!("{:?}", v.tree).contains("本版本当前未分享"));
    assert!(v.state.scope == Scope::default());
}

#[test]
fn access_keeps_pause_global_and_clear_of_single_permissions() {
    for size in [[344, 401], [520, 716], [980, 752]] {
        let mut v = Viewport::layout();
        v.size = size;
        v.state.scope.screen = true;
        v.desk.enter(Access, &v.state);
        v.idle();
        let (pause, enabled) = v.at("暂停分享");
        assert!(enabled && pause.bottom() <= 65.);
        assert!(v.at("撤回标题").0.top() > pause.bottom());
        assert!(!v.desk.hits.iter().any(|(name, _, _)| name == "暂停"));
        assert!(matches!(
            v.click("暂停分享"),
            Some(Effect::Send(Command::Pause {}, Finish::Paused))
        ));
        v.state.stage = Stage::Paused;
        v.desk
            .complete(v.desk.generation, Finish::Paused, answer(&v.state));
        v.idle();
        assert_eq!(v.desk.place.page, Home);
        assert!(!v.desk.hits.iter().any(|(name, _, _)| name == "暂停分享"));
    }
}

#[test]
fn segmented_preferences_have_radio_semantics_and_restore_keyboard_focus() {
    use egui::accesskit::{Role, Toggled};
    let mut v = Viewport::layout();
    v.size = [540, 1100];
    v.state.prefs.theme = Theme::Light;
    v.ctx.enable_accesskit();
    v.desk.enter(Preferences, &v.state);
    v.idle();
    let theme = |v: &Viewport, label: &str| {
        let tree = v.tree.as_ref().unwrap();
        let (id, node) = tree
            .nodes
            .iter()
            .find(|(_, n)| n.label() == Some(label) && n.role() == Role::RadioButton)
            .expect("theme selector must expose single-choice semantics");
        (node.toggled(), tree.focus == *id)
    };
    assert_eq!(theme(&v, "浅色").0, Some(Toggled::True));
    assert_eq!(theme(&v, "深色").0, Some(Toggled::False));
    let Some(Effect::Send(Command::Settings { prefs, .. }, finish)) = v.click("深色") else {
        panic!("no change")
    };
    v.desk.busy = true;
    v.idle();
    v.state.prefs = prefs;
    v.desk.complete(v.desk.generation, finish, answer(&v.state));
    v.idle();
    assert_eq!(theme(&v, "深色"), (Some(Toggled::True), true));
    assert_eq!(theme(&v, "浅色"), (Some(Toggled::False), false));
}

#[test]
fn chinese_login_edits_and_keyboard_return_stay_in_the_intended_field() {
    use egui::accesskit::{Action, ActionData, ActionRequest, Role, TreeId};
    let mut v = Viewport::layout();
    v.state.stage = Stage::Local;
    v.state.paired = false;
    v.state.isolated = true;
    v.ctx.enable_accesskit();
    let focus = |v: &Viewport| {
        let tree = v.tree.as_ref().unwrap();
        let (_, item) = tree
            .nodes
            .iter()
            .find(|(id, _)| *id == tree.focus)
            .expect("missing focused node");
        (tree.focus, item.role(), item.label().map(str::to_owned))
    };
    assert!(v.click("连接服务").is_none());
    assert!(v.click("账号登录").is_none());
    v.idle();
    let (target_node, role, _) = focus(&v);
    assert_eq!(role, Role::TextInput);
    let request = ActionRequest {
        target_node,
        action: Action::SetValue,
        target_tree: TreeId::ROOT,
        data: Some(ActionData::Value("示例用户".into())),
    };
    let id = v.desk.replace_accessible_value(request, &v.state).unwrap();
    egui::text_edit::TextEditState::default().store(&v.ctx, id);
    v.idle();
    assert_eq!(v.desk.pairing.user.as_str(), "示例用户");
    assert!(v.key(Key::Backspace, Modifiers::NONE).is_none());
    v.idle();
    assert_eq!(v.desk.pairing.user.as_str(), "示例用");
    assert!(v.key(Key::Tab, Modifiers::NONE).is_none());
    v.idle();
    assert_eq!(focus(&v).1, Role::PasswordInput);
    assert!(v.click("设备密钥").is_none());
    assert!(v.click("账号登录").is_none());
    v.idle();
    assert!(v.desk.pairing.user.is_empty());
    assert_eq!(focus(&v).1, Role::TextInput);
    assert!(v.key(Key::Escape, Modifiers::NONE).is_none());
    v.idle();
    assert_eq!(focus(&v).2.as_deref(), Some("连接服务"));
    assert!(v.click("设置").is_none());
    assert!(v.key(Key::Escape, Modifiers::NONE).is_none());
    v.idle();
    assert_eq!(focus(&v).2.as_deref(), Some("设置"));
    assert!(v.key(Key::Enter, Modifiers::NONE).is_none());
    assert_eq!(v.desk.place.page, Preferences);
}

#[test]
fn stable_history_separates_attempts_and_never_revives_a_previous_ack() {
    let mut s = disconnected(86_400_000);
    confirmed_after(&mut s, true);
    assert_eq!(s.receipts[0].screen, Frame::Retry);
    assert_eq!(s.receipts[1].acknowledged_at, None);
    confirmed_after(&mut s, false);
    assert_eq!(s.receipts[0].image_result, ImageResult::Stored);
    assert_eq!(s.receipts[1].screen, Frame::Retry);
    assert_eq!(s.receipts[2].image_result, ImageResult::Unknown);
    assert!(
        s.receipts
            .windows(2)
            .all(|p| p[0].id > p[1].id && p[0].at > p[1].at)
    );
    s.prefs.interval = 300;
    s.samples.clear();
    assert_eq!(crate::stale_delay(&s, s.now), Duration::from_secs(300));
    assert_eq!(heading(&s, s.now + 299999).headline, "正在分享");
    assert_eq!(heading(&s, s.now + 300000).headline, "确认已过期");
    s.stage = Stage::Sending;
    s.before_report = true;
    assert_eq!(heading(&s, s.now).note, "保护图已保存");
    s.prior_ack = true;
    let before = heading(&s, s.now + 360000);
    assert_eq!(before.headline, "准备发送");
    assert!(before.ack.starts_with("上轮确认"));
    assert!(before.note.is_empty());
    s.stage = Stage::Waiting;
    assert_eq!(heading(&s, s.now).note, "本次未发状态");
    s.stage = Stage::Sending;
    s.before_report = false;
    s.receipts[0].outcome = Outcome::Pending;
    assert_eq!(heading(&s, s.now).headline, "等待确认");
    s.stage = Stage::Paused;
    s.receipts[0].outcome = Outcome::Rejected;
    assert_eq!(heading(&s, s.now).note, "上次发送被拒绝");
}

#[test]
fn mixed_delivery_details_fit_a_narrow_journal_and_do_not_touch_the_next_row() {
    let mut v = Viewport::layout();
    v.size = [344, 401];
    v.state = disconnected(86_400_000);
    confirmed_after(&mut v.state, true);
    confirmed_after(&mut v.state, false);
    v.desk.enter(History, &v.state);
    for image in [
        ImageResult::Stored,
        ImageResult::Failed,
        ImageResult::Unknown,
    ] {
        for age in [0, 86_400_000] {
            v.state.receipts[0].image_result = image;
            v.state.receipts[0].at = v.state.now - 200 - age;
            v.state.receipts[0].acknowledged_at = Some(v.state.now - age);
            v.state.receipts[1].title = Title::Unavailable;
            v.state.receipts[1].screen = Frame::Unavailable;
            v.idle();
        }
    }
}

#[test]
fn invisible_process_names_require_correction_before_leaving_the_trial() {
    let mut v = Viewport::layout();
    v.ctx.enable_accesskit();
    v.state.stage = Stage::Ready;
    v.state.scope = Scope::default();
    v.size = [520, 940];
    v.desk.enter(Trial, &v.state);
    for invalid in [
        "Notes\u{200b}.exe",
        "\u{feff}Private.exe",
        "F\u{202e}iles.exe",
    ] {
        v.desk.trial.rule = invalid.into();
        assert!(v.click("添加").is_none());
        v.idle();
        assert_eq!(v.desk.trial.rule, invalid);
        assert!(v.desk.trial.scope.excluded.is_empty());
        assert!(format!("{:?}", v.tree).contains("隐藏字符"));
        assert!(v.click("完成").is_none());
        assert_eq!(v.desk.place.page, Trial);
    }
    v.desk.trial.rule = "工作笔记.exe".into();
    assert!(v.click("添加").is_none());
    assert_eq!(v.desk.trial.scope.excluded, ["工作笔记.exe"]);
    assert!(v.desk.trial.rule.is_empty());
}

#[test]
fn an_ambiguous_login_item_allows_rechecking_but_never_editing() {
    let mut v = Viewport::layout();
    v.ctx.enable_accesskit();
    v.state.windows = true;
    v.size = [420, 900];
    v.desk.enter(Preferences, &v.state);
    for (problem, reason) in [
        (StartupProblem::Other, "同名登录项已被占用"),
        (StartupProblem::Unavailable, "无法读取登录项"),
    ] {
        v.state.startup_problem = Some(problem);
        v.idle();
        assert!(!v.at("登录 Windows 时启动").1);
        assert!(format!("{:?}", v.tree).contains(reason));
        assert!(matches!(
            v.click("重新检查登录项"),
            Some(Effect::Send(Command::Recheck {}, Finish::Stay))
        ));
    }
    v.desk.busy = true;
    v.idle();
    v.state.startup_problem = None;
    v.state.startup = true;
    v.desk
        .complete(v.desk.generation, Finish::Stay, answer(&v.state));
    v.idle();
    let focused = |v: &Viewport| {
        let tree = v.tree.as_ref().unwrap();
        tree.nodes
            .iter()
            .find(|(id, _)| *id == tree.focus)
            .and_then(|(_, n)| n.label())
            .map(str::to_owned)
    };
    assert_eq!(focused(&v).as_deref(), Some("登录 Windows 时启动"));
    assert!(matches!(
        v.click("登录 Windows 时启动"),
        Some(Effect::Send(
            Command::Startup { enabled: false },
            Finish::LoginItem
        ))
    ));
    v.desk.busy = true;
    v.idle();
    v.state.startup_problem = Some(StartupProblem::Other);
    v.state.startup = false;
    let mut rejected = answer(&v.state);
    rejected.issue = Some(Issue::Storage);
    v.desk
        .complete(v.desk.generation, Finish::LoginItem, rejected);
    v.idle();
    assert!(v.desk.info.unwrap().0.contains("未能更改登录项"));
    assert_eq!(focused(&v).as_deref(), Some("重新检查登录项"));
    v.state.isolated = true;
    v.idle();
    assert!(!v.desk.hits.iter().any(|(name, _, _)| name.contains("登录")));
}

#[test]
fn editing_a_linked_trial_never_writes_until_confirmation_and_its_changes_are_labelled() {
    let mut v = Viewport::layout();
    v.ctx.enable_accesskit();
    v.size = [520, 1010];
    v.state.stage = Stage::Ready;
    v.state.scope = Scope::default();
    v.desk.begin(&v.state);
    assert!(v.click("排除应用与试算").is_none());
    v.desk.trial.rule = "Draft.exe".into();
    assert!(v.click("添加").is_none());
    assert!(v.click("采用名单并返回").is_none());
    v.idle();
    assert_eq!(v.desk.place.page, Consent);
    assert!(format!("{:?}", v.tree).contains("待保存 · 排除 1 个应用"));
    assert!(v.state.scope.excluded.is_empty() && !v.desk.grant.basic);
    assert!(v.key(Key::Escape, Modifiers::NONE).is_none());
    v.desk.begin(&v.state);
    assert!(v.desk.grant.scope.excluded.is_empty());

    v.state.scope.excluded = vec!["Draft.exe".into()];
    v.desk.reset();
    v.desk.begin(&v.state);
    assert!(v.click("排除应用与试算").is_none());
    assert!(v.click("移除 Draft.exe").is_none());
    assert!(v.click("采用名单并返回").is_none());
    v.idle();
    assert!(format!("{:?}", v.tree).contains("待保存 · 清空排除名单"));
    assert_eq!(v.state.scope.excluded, ["Draft.exe"]);
}

#[test]
fn linked_rules_follow_fixed_examples_and_back_discards_pending_edits() {
    let mut v = Viewport::layout();
    v.size = [520, 1010];
    v.ctx.enable_accesskit();
    v.state.stage = Stage::Ready;
    v.state.scope = Scope::default();
    v.desk.begin(&v.state);
    assert!(v.click("排除应用与试算").is_none());
    v.idle();
    assert!(v.at("返回核对范围").1);
    for (name, kind) in [
        ("NOTES.exe", Example::Notes),
        ("READER.exe", Example::Untitled),
        ("DRAFT.exe", Example::Untitled),
        ("Editor.exe", Example::Regular),
    ] {
        v.desk.trial.rule = name.into();
        assert!(v.click("添加").is_none());
        v.idle();
        assert_eq!(v.desk.trial.example, kind);
        assert!(v.at("采用名单并返回").1);
        assert!(format!("{:?}", v.tree).contains("Esc 会放弃本页名单改动"));
        assert!(v.desk.grant.scope.excluded.is_empty());
    }
    assert!(v.key(Key::Escape, Modifiers::NONE).is_none());
    assert_eq!(v.desk.place.page, Consent);
    assert!(v.desk.grant.scope.excluded.is_empty());
    assert!(v.state.scope.excluded.is_empty());
}

#[test]
fn delayed_rules_save_does_not_navigate_away_from_a_new_page() {
    let mut v = Viewport::layout();
    v.size = [520, 960];
    v.state.stage = Stage::Local;
    v.state.paired = false;
    v.state.scope = Scope::default();
    v.desk.enter(Trial, &v.state);
    v.desk.trial.rule = "Draft.exe".into();
    assert!(v.click("添加").is_none());
    let Some(Effect::Send(Command::Rules { excluded, .. }, finish)) = v.click("保存排除名单")
    else {
        panic!("save should send only rules")
    };
    let generation = v.desk.generation;
    v.desk.busy = true;
    v.idle();
    assert!(!v.at("正在保存…").1);
    assert!(v.key(Key::Escape, Modifiers::NONE).is_none());
    v.desk.enter(Preferences, &v.state);
    v.state.context += 1;
    v.state.scope.excluded = excluded;
    v.desk.complete(generation, finish, answer(&v.state));
    v.idle();
    assert_eq!(v.desk.place.page, Preferences);
    assert_eq!(v.state.scope.excluded, ["Draft.exe"]);
}

fn reviewing(source: MigrationSource, raster: bool) -> Viewport {
    let mut v = Viewport::new();
    v.raster = raster;
    v.state.stage = Stage::Local;
    v.state.scope.title = false;
    v.state.paired = false;
    v.state.legacy = Legacy::Available;
    v.state.prior_features = vec![PriorFeature::Activity, PriorFeature::Screen];
    v.desk.enter(Handoff, &v.state);
    assert!(
        matches!(v.click("预览导入偏好"),Some(Effect::Send(Command::ReviewMigration{context},Finish::Reviewed)) if context==v.state.context)
    );
    let mut reply = answer(&v.state);
    reply.migration = Some(MigrationReview {
        review_id: "120ab000-0000-4444-8a00-000000000000".to_owned(),
        source,
        theme: Theme::Dark,
        interval: 10,
        added: vec!["Daily.exe".into(), "私人笔记.exe".into()],
        prior_features: v.state.prior_features.clone(),
    });
    v.desk.complete(v.desk.generation, Finish::Reviewed, reply);
    assert_eq!(v.desk.place.page, ImportReview);
    v
}

#[test]
fn migration_reviews_are_bound_to_one_visible_draft_and_source() {
    let mut v = reviewing(MigrationSource::Backup, false);
    v.idle();
    assert!(!v.at("确认导入").1);
    assert!(v.click("已核对来源和排除名单").is_none());
    let (command, finish) = match v.click("确认导入").unwrap() {
        Effect::Send(cmd, finish) => (cmd, finish),
        _ => panic!("expected migration"),
    };
    assert!(
        matches!(command,Command::Migrate {apply:true,context,review_id} if context==v.state.context && review_id=="120ab000-0000-4444-8a00-000000000000")
    );
    let mut response = answer(&v.state);
    response.issue = Some(Issue::Stale);
    v.desk.complete(v.desk.generation, finish, response);
    assert!(v.desk.migration.is_none() && !v.desk.confirmed_source);
    assert_eq!(v.desk.place.page, Handoff);
    assert!(v.desk.info.unwrap().0.contains("重新核对"));
    let mut v = reviewing(MigrationSource::Primary, false);
    assert!(v.click("新增 2 个应用，保留本机 1 个").is_none());
    assert!(v.desk.place.expanded);
    let ticket = v.desk.generation;
    let mut delayed = answer(&v.state);
    delayed.migration = v.desk.migration.clone();
    v.desk.hidden();
    assert!(v.desk.migration.is_none());
    v.desk.complete(ticket, Finish::Reviewed, delayed);
    assert_eq!(v.desk.place.page, Home);
    assert!(v.desk.migration.is_none());
}

#[test]
fn damaged_missing_unchanged_or_overfull_profiles_never_offer_import() {
    for source in [
        MigrationSource::Missing,
        MigrationSource::Damaged,
        MigrationSource::Imported,
    ] {
        let mut v = reviewing(source, false);
        v.idle();
        assert!(
            !v.desk
                .hits
                .iter()
                .any(|(label, _, _)| matches!(label.as_str(), "确认导入" | "不再提示"))
        );
    }
    for count in [0usize, 63, 64] {
        let mut v = reviewing(MigrationSource::Primary, false);
        let m = v.desk.migration.as_mut().unwrap();
        m.added = (0..count).map(|i| format!("New{i}.exe")).collect();
        m.theme = v.state.prefs.theme;
        m.interval = v.state.prefs.interval;
        v.idle();
        assert_eq!(
            v.desk
                .hits
                .iter()
                .any(|(label, _, enabled)| label == "确认导入" && *enabled),
            count == 63
        );
    }
}

#[test]
fn migration_preview_paints_the_real_difference_and_backup_warning() {
    let mut v = reviewing(MigrationSource::Primary, true);
    v.capture("import-preview");
    assert!(v.click("新增 2 个应用，保留本机 1 个").is_none());
    v.capture("import-expanded");
    v.size = [344, 401];
    v.capture("import-short");
    let mut v = reviewing(MigrationSource::OtherBackup, true);
    v.state.prefs.theme = Theme::Dark;
    v.desk.migration.as_mut().unwrap().theme = Theme::Light;
    v.capture("import-backup");
}

#[test]
fn reopening_a_dismissed_import_separates_back_from_cancel_and_fits_the_rule_summary() {
    for source in [
        MigrationSource::Primary,
        MigrationSource::Backup,
        MigrationSource::OtherBackup,
    ] {
        let mut v = reviewing(source, true);
        v.size = [344, 401];
        v.state.legacy = Legacy::Dismissed;
        v.state.prefs.theme = Theme::Dark;
        let frame = match source {
            MigrationSource::Primary => "review-dismissed",
            MigrationSource::Backup => "review-backup",
            _ => "review-other-backup",
        };
        v.capture(frame);
        let (more, _) = v.at("新增 2 个应用，保留本机 1 个");
        let (footer, _) = v.at("确认导入");
        assert!(more.bottom() <= footer.top() - 10., "{more:?}");
        assert!(!v.at("返回").0.intersects(v.at("取消导入").0));
        assert!(v.click("取消导入").is_none());
        assert_eq!(v.desk.place.page, Handoff);
    }
}

#[test]
fn local_values_power_and_accessible_history_expire_together() {
    let mut v = Viewport::new();
    v.ctx.enable_accesskit();
    v.idle();
    let tree = format!("{:?}", v.tree);
    assert_eq!(tree.matches("60 个读数").count(), 2);
    let initial = v.state.now;
    v.state.now -= 1;
    let later = initial + 200;
    assert!(readings(&v.state.samples, sample_time(&v.state, later)).stale);
    assert_eq!(power(&v.state, later), "电源未知");
    for (at, name) in [(initial - 1, "future"), (initial + 86400000, "stale")] {
        v.state.now = at;
        v.capture(name);
        let labels = format!("{:?}", v.tree);
        assert_eq!(labels.matches("读数过期，等待重新采样").count(), 2);
        assert!(!labels.contains("近 5 分钟"));
        assert!(labels.contains("电源未知"));
    }
    v.size = [344, 401];
    v.capture("stale-small");
    v.state.samples.clear();
    v.capture("no-metrics");
}

#[test]
fn changing_the_service_discards_credentials_and_the_remember_choice() {
    for login in [false, true] {
        let mut v = Viewport::layout();
        v.state.stage = Stage::Local;
        v.state.paired = false;
        v.state.endpoint = "http://127.0.0.1:4200".into();
        v.desk.enter(Pair, &v.state);
        v.desk.pairing.login = login;
        v.desk.pairing.remember = true;
        if login {
            v.desk.pairing.user.push_str("example");
        }
        v.desk.pairing.secret.push_str("synthetic");
        v.click("服务地址");
        v.key(Key::End, Modifiers::NONE);
        v.run(vec![Event::Paste("1".into())]);
        assert_eq!(v.desk.pairing.address, "http://127.0.0.1:42001");
        assert!(v.desk.pairing.user.is_empty() && v.desk.pairing.secret.is_empty());
        assert!(!v.desk.pairing.remember);
        assert!(v.click("验证并配对").is_none());
    }
}

#[test]
fn account_edits_retire_password_nodes_and_multiline_paste_never_submits() {
    use egui::accesskit::{Action, ActionData, ActionRequest, Role, TreeId};
    let mut v = Viewport::layout();
    v.ctx.enable_accesskit();
    v.state.stage = Stage::Local;
    v.state.paired = false;
    v.desk.enter(Pair, &v.state);
    v.click("账号登录");
    v.idle();
    let tree = v.tree.as_ref().unwrap();
    let old = tree
        .nodes
        .iter()
        .find(|(_, n)| n.role() == Role::PasswordInput)
        .unwrap()
        .0;
    v.desk.pairing.secret.push_str("synthetic");
    let replace = |target_node| ActionRequest {
        target_node,
        action: Action::SetValue,
        target_tree: TreeId::ROOT,
        data: Some(ActionData::Value("synthetic".into())),
    };
    assert!(
        v.desk
            .replace_accessible_value(replace(tree.focus), &v.state)
            .is_some()
    );
    assert!(
        v.desk
            .replace_accessible_value(replace(old), &v.state)
            .is_none()
    );
    assert!(v.desk.pairing.secret.is_empty());
    for field in ["密码", "用户名", "服务地址"] {
        v.desk.pairing.user = Zeroizing::new("account".into());
        v.desk.pairing.secret = Zeroizing::new("synthetic".into());
        v.click(field);
        v.run(vec![Event::Paste("first\r\nsecond".into())]);
        assert!(v.desk.info.is_some() && v.desk.pairing.secret.is_empty());
        if field == "服务地址" {
            assert!(v.desk.pairing.address.is_empty());
        }
        if field != "密码" {
            assert!(v.desk.pairing.user.is_empty());
        }
        assert!(v.click("验证并配对").is_none());
    }
}

#[test]
fn enter_advances_one_field_and_denied_pairing_returns_to_the_empty_edit() {
    use egui::accesskit::Role;
    for login in [false, true] {
        let mut v = Viewport::layout();
        v.size = [344, 401];
        v.state.stage = Stage::Local;
        v.state.paired = false;
        v.ctx.enable_accesskit();
        v.desk.enter(Pair, &v.state);
        if login {
            v.click("账号登录");
        }
        v.desk.pairing.secret.push_str("synthetic");
        if login {
            v.desk.pairing.user.push_str("example");
        }
        let focus = |v: &Viewport| {
            let tree = v.tree.as_ref().unwrap();
            let (_, node) = tree.nodes.iter().find(|(id, _)| *id == tree.focus).unwrap();
            (node.role(), node.bounds())
        };
        v.click("服务地址");
        assert!(v.key(Key::Enter, Modifiers::NONE).is_none());
        v.idle();
        let first = if login {
            Role::TextInput
        } else {
            Role::PasswordInput
        };
        assert_eq!(focus(&v).0, first);
        if login {
            assert!(v.key(Key::Enter, Modifiers::NONE).is_none());
            v.idle();
            assert_eq!(focus(&v).0, Role::PasswordInput);
        }
        let Some(Effect::Send(Command::Pair(_), finish)) = v.key(Key::Enter, Modifiers::NONE)
        else {
            panic!("missing verification")
        };
        v.desk.busy = true;
        v.state.connecting = true;
        v.idle();
        v.state.context += 1;
        v.state.connecting = false;
        let mut reply = answer(&v.state);
        reply.issue = Some(Issue::Denied);
        assert!(v.desk.complete(v.desk.generation, finish, reply).is_none());
        for _ in 0..20 {
            assert!(v.run(vec![]).is_none());
        }
        let (role, rect) = focus(&v);
        assert_eq!(role, first);
        let field = rect.unwrap();
        assert!(field.y0 >= 52. && field.y1 <= f64::from(v.at("验证并配对").0.top() - 10.));
        assert!(v.desk.info.is_some());
        assert!(v.desk.pairing.user.is_empty() && v.desk.pairing.secret.is_empty());
    }
}

#[test]
fn paused_feedback_is_live_and_stable_without_announcing_the_readings() {
    use egui::accesskit::Live;
    let notices = |v: &Viewport| {
        v.tree
            .as_ref()
            .unwrap()
            .nodes
            .iter()
            .filter_map(|(id, n)| {
                let live = n.live()?;
                Some((
                    *id,
                    live,
                    n.label().or_else(|| n.value()).unwrap_or("").to_owned(),
                ))
            })
            .collect::<Vec<_>>()
    };
    for page in [Home, Access, History, Preferences] {
        let mut v = Viewport::layout();
        v.ctx.enable_accesskit();
        v.size = [344, 401];
        v.desk.enter(page, &v.state);
        v.idle();
        assert!(notices(&v).is_empty());
        let Some(Effect::Send(Command::Pause {}, after)) = v.click("暂停分享") else {
            panic!()
        };
        v.state.stage = Stage::Paused;
        v.state.context += 1;
        v.desk.complete(v.desk.generation, after, answer(&v.state));
        v.idle();
        let announcements = notices(&v);
        assert_eq!(announcements.len(), 1);
        assert_eq!(announcements[0].1, Live::Polite);
        assert!(announcements[0].2.starts_with("已暂停"));
        v.state.now += 5_000;
        v.idle();
        assert_eq!(notices(&v), announcements);
        v.desk.warn("请填写用户名。");
        v.idle();
        let errors = notices(&v);
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].1, Live::Assertive);
        assert!(errors[0].2.starts_with("请填写用户名。"));
    }
}
