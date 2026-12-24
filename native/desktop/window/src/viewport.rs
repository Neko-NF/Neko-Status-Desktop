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
    fn options(&self, el: &ActiveEventLoop) -> winit::window::WindowAttributes {
        // Let Windows choose placement unless the old title bar still has
        // enough visible area on one of the currently attached displays.
        let mut size = self.size.unwrap_or(LogicalSize::new(520., 716.));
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
            size.width = size.width.min(work.width - 32.).max(344.);
            size.height = size.height.min(work.height - 92.).max(401.);
        }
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
            .with_min_inner_size(LogicalSize::new(344., 401.))
            .with_maximized(self.maximized);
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
    theme: Option<Theme>,
}
impl Viewport {
    pub fn new(el: &ActiveEventLoop, proxy: Proxy, geometry: &Geometry) -> Result<Self, Issue> {
        let window = Rc::new(
            el.create_window(geometry.options(el))
                .map_err(|_| Issue::Unavailable)?,
        );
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
