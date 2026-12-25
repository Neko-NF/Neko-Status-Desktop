//! Window, input, fonts, texture atlas and all backing buffers can be dropped
//! together without invalidating the service or the tray menu.
use crate::{
    Proxy,
    art::Art,
    canvas::Canvas,
    desk::{Desk, Effect},
    platform,
};
use egui::{Context, ViewportId};
use egui_winit::{State, accesskit_winit};
use neko_core::model::{Issue, Snapshot, Theme};
use softbuffer::{Context as Display, Surface};
use std::{num::NonZeroU32, rc::Rc, time::Duration};
use winit::{
    dpi::{LogicalSize, PhysicalPosition},
    event_loop::{ActiveEventLoop, OwnedDisplayHandle},
    window::{Icon, Window},
};

const DEFAULT_SIZE: LogicalSize<f64> = LogicalSize::new(520., 716.);
const MINIMUM: LogicalSize<f64> = LogicalSize::new(344., 401.);

// All inputs are physical pixels on the same monitor. Keep a usable saved
// position unchanged. If even the minimum frame cannot fit, anchor the
// title at the start of the work area rather than hiding it above the taskbar.
#[cfg(any(windows, test))]
fn fit_axis(
    work: std::ops::Range<i32>,
    origin: i32,
    desired: u32,
    minimum: u32,
    outer: u32,
    client: u32,
) -> Option<(i32, u32)> {
    if work.is_empty() || client == 0 {
        return None;
    }
    let span = u32::try_from(i64::from(work.end) - i64::from(work.start)).ok()?;
    let available = span.saturating_sub(outer.checked_sub(client)?);
    let size = desired.min(available).max(minimum);
    let end = i64::from(work.start) + i64::from(available.saturating_sub(size));
    Some((origin.clamp(work.start, end.try_into().ok()?), size))
}

#[cfg(windows)]
#[derive(PartialEq)]
struct WorkArea {
    x: std::ops::Range<i32>,
    y: std::ops::Range<i32>,
    scale: f64,
}

#[cfg(windows)]
impl WorkArea {
    fn read(window: &Window) -> Option<Self> {
        use windows_sys::Win32::Graphics::Gdi::{GetMonitorInfoW, MONITORINFO};
        use winit::platform::windows::MonitorHandleExtWindows;

        // winit selects the nearest attached monitor even when the previous
        // coordinates belonged to a display that has since been unplugged.
        let monitor = window.current_monitor()?;
        // SAFETY: MONITORINFO consists only of integer fields.
        let mut info: MONITORINFO = unsafe { std::mem::zeroed() };
        info.cbSize = size_of::<MONITORINFO>() as u32;
        // SAFETY: the live winit monitor supplies HMONITOR. The writable
        // struct has its documented length. A stale handle fails the query.
        if unsafe { GetMonitorInfoW(monitor.hmonitor() as _, &mut info) } == 0 {
            return None;
        }
        let area = info.rcWork;
        Some(Self {
            x: area.left..area.right,
            y: area.top..area.bottom,
            scale: window.scale_factor(),
        })
    }

    fn fit(self, window: &Window, requested: LogicalSize<f64>) {
        use winit::dpi::PhysicalSize;

        if window.is_maximized() || window.is_minimized() == Some(true) {
            return;
        }
        let Ok(at) = window.outer_position() else {
            return;
        };
        let outer = window.outer_size();
        let inner = window.inner_size();
        let want = requested.to_physical::<u32>(self.scale);
        let min = MINIMUM.to_physical::<u32>(self.scale);
        let Some((x, w)) = fit_axis(
            self.x,
            at.x,
            want.width,
            min.width,
            outer.width,
            inner.width,
        ) else {
            return;
        };
        let Some((y, h)) = fit_axis(
            self.y,
            at.y,
            want.height,
            min.height,
            outer.height,
            inner.height,
        ) else {
            return;
        };
        let size = PhysicalSize::new(w, h);
        if inner != size {
            let _ = window.request_inner_size(size);
        }
        let position = PhysicalPosition::new(x, y);
        if at != position {
            window.set_outer_position(position);
        }
    }
}

#[derive(Default)]
pub struct Geometry {
    size: Option<LogicalSize<f64>>,
    origin: Option<PhysicalPosition<i32>>,
    maximized: bool,
}

impl Geometry {
    pub fn remember(&mut self, window: &Window) {
        if window.is_minimized() == Some(true) {
            return;
        }
        self.maximized = window.is_maximized();
        let size = window.inner_size();
        if !self.maximized && size.width > 0 && size.height > 0 {
            self.size = Some(size.to_logical(window.scale_factor()));
            self.origin = window.outer_position().ok();
        }
    }
    #[cfg(not(windows))]
    fn suggested(&self, el: &ActiveEventLoop) -> (LogicalSize<f64>, Option<PhysicalPosition<i32>>) {
        let mut size = self.size.unwrap_or(DEFAULT_SIZE);
        let mut position = None;
        let mut monitor = el.primary_monitor();
        if let Some(pos) = self.origin {
            for candidate in el.available_monitors() {
                let start = candidate.position();
                let extent = candidate.size();
                let x = i64::from(pos.x) - i64::from(start.x);
                let y = i64::from(pos.y) - i64::from(start.y);
                if x >= 0
                    && x + 120 <= i64::from(extent.width)
                    && y >= 0
                    && y + 64 <= i64::from(extent.height)
                {
                    position = Some(pos);
                    monitor = Some(candidate);
                    break;
                }
            }
        }
        if let Some(m) = monitor {
            let work = m.size().to_logical::<f64>(m.scale_factor());
            size.width = size.width.min(work.width - 32.).max(MINIMUM.width);
            size.height = size.height.min(work.height - 92.).max(MINIMUM.height);
        }
        (size, position)
    }
    fn options(&self, _el: &ActiveEventLoop) -> winit::window::WindowAttributes {
        #[cfg(not(windows))]
        let (size, position) = self.suggested(_el);
        #[cfg(windows)]
        let (size, position) = (self.size.unwrap_or(DEFAULT_SIZE), self.origin);
        let image = crate::art::icon();
        let rgba = image
            .pixels
            .iter()
            .flat_map(|p| p.to_srgba_unmultiplied())
            .collect();
        let icon = Icon::from_rgba(rgba, image.width() as u32, image.height() as u32).ok();
        let opts = Window::default_attributes()
            .with_title("Neko Next")
            .with_window_icon(icon)
            .with_visible(false)
            .with_inner_size(size)
            .with_min_inner_size(MINIMUM)
            .with_maximized(self.maximized && !cfg!(windows));
        if let Some(at) = position {
            opts.with_position(at)
        } else {
            opts
        }
    }
}

pub struct Viewport {
    // Drop the frame buffer and accessibility adapter before the final window.
    surface: Surface<OwnedDisplayHandle, Rc<Window>>,
    pub input: State,
    ctx: Context,
    canvas: Canvas,
    art: Art,
    pub window: Rc<Window>,
    #[cfg(windows)]
    hidden_work: Option<WorkArea>,
    theme: Option<Theme>,
}
impl Viewport {
    pub fn new(el: &ActiveEventLoop, proxy: Proxy, geometry: &Geometry) -> Result<Self, Issue> {
        let window = Rc::new(
            el.create_window(geometry.options(el))
                .map_err(|_| Issue::Unavailable)?,
        );
        #[cfg(windows)]
        {
            // Measure the actual hidden frame before creating any backing
            // buffers, including the restore target of a maximized window.
            if let Some(work) = WorkArea::read(&window) {
                work.fit(&window, geometry.size.unwrap_or(DEFAULT_SIZE));
            }
            if geometry.maximized {
                window.set_maximized(true);
            }
        }
        let display = Display::new(el.owned_display_handle()).map_err(|_| Issue::Unavailable)?;
        let surface = Surface::new(&display, window.clone()).map_err(|_| Issue::Unavailable)?;
        let ctx = Context::default();
        let mut input = State::new(
            ctx.clone(),
            ViewportId::ROOT,
            &window,
            Some(window.scale_factor() as f32),
            window.theme(),
            None,
        );
        input.init_accesskit(el, &window, proxy);
        let art = Art::new(&ctx);
        Ok(Self {
            surface,
            input,
            ctx,
            art,
            window,
            #[cfg(windows)]
            hidden_work: None,
            canvas: Canvas::new(),
            theme: None,
        })
    }
    pub fn access(&mut self, request: accesskit_winit::Event, desk: &mut Desk, state: &Snapshot) {
        if request.window_id != self.window.id() {
            return;
        }
        match request.window_event {
            accesskit_winit::WindowEvent::InitialTreeRequested => self.ctx.enable_accesskit(),
            accesskit_winit::WindowEvent::ActionRequested(action)
                if action.action == egui::accesskit::Action::SetValue =>
            {
                if let Some(id) = desk.replace_accessible_value(action, state) {
                    egui::text_edit::TextEditState::default().store(&self.ctx, id);
                }
            }
            accesskit_winit::WindowEvent::ActionRequested(action) => {
                self.input.on_accesskit_action_request(action)
            }
            accesskit_winit::WindowEvent::AccessibilityDeactivated => self.ctx.disable_accesskit(),
        }
        self.window.request_redraw();
    }
    pub fn draw(
        &mut self,
        desk: &mut Desk,
        s: &Snapshot,
        now: u64,
    ) -> Result<(Option<Effect>, Duration), Issue> {
        let window = &self.window;
        let size = window.inner_size();
        let (Some(w), Some(h)) = (NonZeroU32::new(size.width), NonZeroU32::new(size.height)) else {
            return Ok((None, Duration::MAX));
        };
        if self.theme != Some(s.prefs.theme) {
            let theme = match s.prefs.theme {
                Theme::Light => Some(winit::window::Theme::Light),
                Theme::Dark => Some(winit::window::Theme::Dark),
                Theme::System => None,
            };
            self.theme = Some(s.prefs.theme);
            window.set_theme(theme);
        }
        self.surface.resize(w, h).map_err(|_| Issue::Unavailable)?;
        let mut buffer = self.surface.buffer_mut().map_err(|_| Issue::Unavailable)?;
        let contrast = platform::contrast();
        Art::theme(&self.ctx, s.prefs.theme, contrast);
        let raw = self.input.take_egui_input(window);
        let mut action = None;
        let frame = self.ctx.run_ui(raw, |ui| {
            if let Some(next) = desk.render(ui, &mut self.art, s, now, contrast)
                && action.is_none()
            {
                action = Some(next);
            }
        });
        let (out, delay) = self.canvas.paint(
            &self.ctx,
            frame,
            &mut buffer,
            [size.width as usize, size.height as usize],
        );
        self.input.handle_platform_output(window, out);
        window.pre_present_notify();
        buffer.present().map_err(|_| Issue::Unavailable)?;
        Ok((action, delay))
    }
    pub fn prepare_hide(&mut self) {
        #[cfg(windows)]
        {
            self.hidden_work = WorkArea::read(&self.window);
        }
        self.window.set_visible(false);
        self.clear_input();
    }
    pub fn clear_input(&mut self) {
        self.ctx.memory_mut(|m| m.stop_text_input());
        // Discard queued text and pointer events that preceded a lock/hide.
        self.input.take_egui_input(&self.window);
        discard_focus(self.input.egui_input_mut());
    }
    pub fn resume_input(&mut self) {
        // A quick tray return reuses this window. Leave manual sizing alone
        // unless the available desktop actually changed while it was hidden.
        #[cfg(windows)]
        if let Some(old) = self.hidden_work.take()
            && let Some(current) = WorkArea::read(&self.window)
            && old != current
        {
            let requested = self.window.inner_size().to_logical(current.scale);
            current.fit(&self.window, requested);
        }
        let input = self.input.egui_input_mut();
        input.focused = self.window.has_focus();
        input.events.push(egui::Event::WindowFocused(input.focused));
    }
}

fn discard_focus(input: &mut egui::RawInput) {
    // RawInput::take retains modifiers. A release after Ctrl+W can be
    // delivered while hidden, when keyboard input must be ignored.
    input.modifiers = egui::Modifiers::NONE;
    input.focused = false;
    input.events.clear();
    input.events.push(egui::Event::WindowFocused(false));
}

#[cfg(test)]
mod tests {
    use super::{DEFAULT_SIZE, MINIMUM, fit_axis};

    #[test]
    fn current_work_area_and_measured_frame_override_full_screen_estimates() {
        // 1024×768 display, 48 px bottom taskbar, 39 px of non-client height.
        assert_eq!(fit_axis(0..720, 95, 716, 401, 755, 716), Some((0, 681)));
        // A left taskbar on a negative-coordinate display and a top taskbar.
        assert_eq!(
            fit_axis(-1856..0, -1920, 520, 344, 536, 520),
            Some((-1856, 520))
        );
        assert_eq!(fit_axis(48..1080, 4, 716, 401, 755, 716), Some((48, 716)));
        // An unplugged monitor leaves the old position far outside today's work area.
        assert_eq!(
            fit_axis(32..1280, 2920, 630, 344, 646, 630),
            Some((634, 630))
        );
        assert_eq!(
            fit_axis(-1080..-40, 100, 716, 401, 755, 716),
            Some((-795, 716))
        );
        // Maximal valid manual placement stays put. There is no fixed inset.
        assert_eq!(fit_axis(0..900, 80, 780, 401, 819, 780), Some((80, 780)));
        assert_eq!(fit_axis(0..900, 0, 861, 401, 900, 861), Some((0, 861)));
    }

    #[test]
    fn subminimum_desktops_keep_the_title_and_never_undercut_dpi_scaled_minima() {
        for scale in [1., 1.25, 1.5, 1.75, 2., 2.5] {
            let wanted = DEFAULT_SIZE.to_physical::<u32>(scale);
            let floor = MINIMUM.to_physical::<u32>(scale);
            for (size, min, border) in [
                (wanted.width, floor.width, (16. * scale).round() as u32),
                (wanted.height, floor.height, (39. * scale).round() as u32),
            ] {
                for span in [1, min, min + border, size, size + border, size * 2] {
                    let range = -930..-930 + span as i32;
                    let fitted =
                        fit_axis(range.clone(), 2000, size, min, size + border, size).unwrap();
                    assert_eq!(fitted.1, span.saturating_sub(border).clamp(min, size));
                    assert_eq!(
                        fitted.0,
                        -930 + span.saturating_sub(fitted.1 + border) as i32
                    );
                    assert_eq!(
                        fit_axis(range, fitted.0, fitted.1, min, fitted.1 + border, fitted.1),
                        Some(fitted)
                    );
                }
            }
        }
    }

    #[test]
    fn invalid_desktop_measurements_do_not_request_a_move() {
        assert_eq!(fit_axis(0..0, 0, 520, 344, 536, 520), None);
        assert_eq!(fit_axis(0..1280, 0, 520, 344, 500, 520), None);
        assert_eq!(fit_axis(0..1280, 0, 520, 344, 50, 0), None);
        assert_eq!(
            fit_axis(i32::MIN..i32::MAX, i32::MAX, 520, 344, 536, 520),
            Some((i32::MAX - 536, 520))
        );
    }

    #[test]
    fn releasing_ctrl_while_hidden_cannot_turn_plain_q_into_quit() {
        let mut queued = egui::RawInput {
            modifiers: egui::Modifiers::CTRL,
            events: vec![egui::Event::Text("discard".into())],
            ..Default::default()
        };
        let _ = queued.take();
        assert!(queued.modifiers.ctrl);
        super::discard_focus(&mut queued);
        assert!(queued.modifiers.is_none() && !queued.focused);
        assert!(matches!(
            queued.events.as_slice(),
            [egui::Event::WindowFocused(false)]
        ));
    }
}
