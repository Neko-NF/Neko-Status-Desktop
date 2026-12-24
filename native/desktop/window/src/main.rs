#![cfg_attr(windows, windows_subsystem = "windows")]
#![deny(unsafe_op_in_unsafe_fn, clippy::undocumented_unsafe_blocks)]

mod art;
mod canvas;
mod desk;
#[cfg(target_os = "linux")]
mod linux;
mod presentation;
mod viewport;
#[cfg(windows)]
mod windows;
#[cfg(target_os = "linux")]
use linux as platform;
#[cfg(windows)]
use windows as platform;

use desk::{Desk, Effect, Finish};
use egui_winit::accesskit_winit;
use neko_core::{
    desktop::Presentation,
    model::{Command, ExitSource, Issue, Reply, Runtime, Snapshot},
    service::{self, Client, Event, Service},
};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::oneshot;
use viewport::{Geometry, Viewport};
use winit::{
    application::ApplicationHandler,
    event::WindowEvent,
    event_loop::{ActiveEventLoop, ControlFlow, EventLoop, EventLoopProxy},
    window::WindowId,
};

enum Signal {
    Service(Event),
    TrayLost,
    Open,
    Pause,
    Quit,
    #[cfg(target_os = "linux")]
    Failed,
    Access(Box<accesskit_winit::Event>),
}
impl From<accesskit_winit::Event> for Signal {
    fn from(value: accesskit_winit::Event) -> Self {
        Self::Access(Box::new(value))
    }
}
type Proxy = EventLoopProxy<Signal>;

struct Pending {
    receiver: oneshot::Receiver<Reply>,
    generation: u64,
    after: Finish,
}

struct Host {
    client: Client,
    proxy: Proxy,
    snapshot: Arc<Snapshot>,
    changed: Instant,
    view: Option<Viewport>,
    geometry: Geometry,
    desk: Desk,
    tray: Option<platform::Tray>,
    pending: Option<Pending>,
    repaint: Option<Instant>,
    release: Option<Instant>,
    closing: Option<Instant>,
    started: bool,
    stopped: bool,
    visible: bool,
    failed: bool,
}

impl Host {
    fn new(client: Client, proxy: Proxy) -> Self {
        Self {
            snapshot: client.latest(),
            changed: Instant::now(),
            client,
            proxy,
            view: None,
            geometry: Geometry::default(),
            desk: Desk::default(),
            tray: None,
            pending: None,
            repaint: None,
            release: None,
            closing: None,
            started: false,
            stopped: false,
            visible: false,
            failed: false,
        }
    }

    fn shutdown(&mut self, source: Option<ExitSource>) {
        if self.closing.is_none() {
            self.client.quit(source);
            self.closing = Some(Instant::now() + Duration::from_secs(8));
            self.pending = None;
            self.release = None;
            self.repaint = None;
            self.view = None;
            self.desk = Desk::default();
            self.visible = false;
        }
    }
    fn fault(&mut self) {
        self.failed = true;
        self.shutdown(None);
    }
    fn redraw(&self) {
        if self.visible
            && let Some(view) = &self.view
        {
            view.window.request_redraw();
        }
    }

    fn changed(&mut self, s: Arc<Snapshot>) {
        if self.snapshot.revision >= s.revision {
            return;
        }
        if let Some(tray) = &mut self.tray
            && !tray.refresh(Presentation::from(s.as_ref()), false)
        {
            let _ = self.proxy.send_event(Signal::TrayLost);
        }
        if self.snapshot.now != s.now {
            self.changed = Instant::now();
        }
        self.snapshot = s;
        self.redraw();
    }

    fn open(&mut self, el: &ActiveEventLoop) {
        if self.closing.is_some() {
            return;
        }
        self.release = None;
        if self.view.is_none() {
            let Ok(view) = Viewport::new(el, self.proxy.clone(), &self.geometry) else {
                self.fault();
                return;
            };
            self.view = Some(view);
        }
        self.changed(self.client.latest());
        let view = self.view.as_mut().unwrap();
        if view.window.is_minimized() == Some(true) {
            view.window.set_minimized(false);
        }
        let was_visible = self.visible;
        self.visible = true;
        view.window.set_visible(true);
        view.window.focus_window();
        if !was_visible {
            view.resume_input();
        }
        if !was_visible && self.paint() {
            service::interactive(true);
        }
        self.redraw();
    }
    fn hide(&mut self, minimized: bool) {
        if self.visible {
            self.client.dismiss();
            self.retire_view(minimized);
        }
    }

    fn retire_view(&mut self, minimized: bool) {
        if !self.visible {
            return;
        }
        if !minimized
            && let Some(tray) = &mut self.tray
            && !tray.refresh(Presentation::from(self.snapshot.as_ref()), true)
        {
            self.tray = None;
            self.desk.tray_lost();
        }
        let fallback = !minimized && self.tray.is_none();
        self.visible = fallback;
        self.repaint = None;
        let sensitive = self.desk.sensitive();
        if let Some(v) = self.view.as_mut() {
            self.geometry.remember(&v.window);
            if !minimized && !fallback {
                v.prepare_hide();
            }
        }
        // The operation may not yet have produced a snapshot. Cancel by
        // intent, with no dependency on the current service stage.
        if let Some(cmd) = self.desk.hidden()
            && self.client.submit(cmd).is_err()
        {
            self.fault();
            return;
        }
        if self
            .pending
            .as_ref()
            .is_some_and(|p| p.generation != self.desk.generation)
        {
            self.pending = None;
        }
        if fallback {
            // With no tray only the taskbar can restore the app. A WM
            // may ignore minimization entirely. Retire sensitive input
            // immediately, but wait for a real minimize event to go idle.
            if let Some(view) = &mut self.view {
                view.clear_input();
            }
            if self.paint()
                && let Some(view) = &mut self.view
            {
                view.window.set_minimized(true);
                view.resume_input();
                view.window.request_redraw();
            }
            return;
        } else if minimized {
            // Keep the normal taskbar restore target. No stale text or
            // focused field survives a minimize/restore transition.
            if let Some(view) = &mut self.view {
                view.clear_input();
            }
        } else if sensitive {
            self.view = None;
            self.release = None;
        } else {
            self.release = Some(Instant::now() + Duration::from_secs(20));
        }
        service::interactive(false);
    }

    fn effect(&mut self, event: Effect) {
        match event {
            Effect::Hide => self.hide(false),
            Effect::Exit => self.shutdown(Some(ExitSource::WindowClose)),
            Effect::Send(command, after) => {
                let critical = matches!(
                    command,
                    Command::Pause {}
                        | Command::Withdraw { .. }
                        | Command::CancelPair { .. }
                        | Command::Forget { .. }
                );
                let accept = matches!(command, Command::AcceptPair { .. });
                match self.client.submit(command) {
                    Ok(receiver) => {
                        self.desk.busy = true;
                        self.pending = Some(Pending {
                            receiver,
                            after,
                            generation: self.desk.generation,
                        });
                    }
                    Err(_) if critical => self.fault(),
                    Err(e) => {
                        if accept
                            && self
                                .client
                                .submit(Command::CancelPair {
                                    context: self.snapshot.context,
                                })
                                .is_err()
                        {
                            self.fault();
                            return;
                        }
                        self.desk.fail(e);
                    }
                }
                self.redraw();
            }
        }
    }

    fn check_reply(&mut self) {
        let Some(mut req) = self.pending.take() else {
            return;
        };
        match req.receiver.try_recv() {
            Ok(reply) => {
                self.changed(Arc::new(reply.state.clone()));
                if let Some(event) = self.desk.complete(req.generation, req.after, reply) {
                    self.effect(event);
                }
                self.redraw();
            }
            Err(oneshot::error::TryRecvError::Empty) => self.pending = Some(req),
            Err(oneshot::error::TryRecvError::Closed) => self.fault(),
        }
    }

    fn paint(&mut self) -> bool {
        if !self.visible {
            return false;
        }
        let Some(view) = &mut self.view else {
            return false;
        };
        let now = self
            .snapshot
            .now
            .saturating_add(self.changed.elapsed().as_millis() as u64);
        let Ok((out, delay)) = view.draw(&mut self.desk, &self.snapshot, now) else {
            self.fault();
            return false;
        };
        let next = stale_delay(&self.snapshot, now).min(delay);
        self.repaint = Instant::now().checked_add(next);
        if let Some(event) = out {
            self.effect(event);
        }
        self.visible
    }
}

fn stale_delay(s: &Snapshot, now: u64) -> Duration {
    let limit = presentation::confirmation_limit(s.prefs.interval);
    [
        s.samples.last().map(|v| v.at.saturating_add(15001)),
        s.last_ack
            .filter(|_| s.stage.active() && !s.prior_ack)
            .map(|at| at.saturating_add(limit + 1)),
        s.until,
    ]
    .into_iter()
    .flatten()
    .filter(|at| *at > now)
    .map(|at| Duration::from_millis(at - now))
    .min()
    .unwrap_or(Duration::MAX)
}

impl ApplicationHandler<Signal> for Host {
    fn resumed(&mut self, el: &ActiveEventLoop) {
        if self.started {
            return;
        }
        self.started = true;
        self.tray = platform::Tray::new(
            self.proxy.clone(),
            Presentation::from(self.snapshot.as_ref()),
        );
        if self.tray.is_none() {
            self.desk.tray_lost();
        }
        if self.tray.is_none() || !std::env::args_os().any(|a| a == "--background") {
            self.open(el);
        }
    }
    fn user_event(&mut self, el: &ActiveEventLoop, event: Signal) {
        if matches!(event, Signal::Service(Event::Stopped)) {
            self.stopped = true;
            el.exit();
            return;
        }
        if self.closing.is_some() {
            return;
        }
        match event {
            Signal::TrayLost => {
                if self.tray.take().is_none() {
                    return;
                }
                if !self.visible {
                    // Do not rely on the previous paint for the grant state.
                    // A report may just have started in the background.
                    if self.client.latest().stage.active() {
                        self.effect(Effect::Send(Command::Pause {}, Finish::Paused));
                    }
                    self.open(el);
                }
                self.desk.tray_lost();
                self.redraw();
            }
            Signal::Open => self.open(el),
            Signal::Pause => self.effect(Effect::Send(Command::Pause {}, Finish::Paused)),
            Signal::Quit => self.shutdown(Some(ExitSource::Tray)),
            #[cfg(target_os = "linux")]
            Signal::Failed => self.fault(),
            Signal::Access(request) => {
                if let Some(v) = &mut self.view
                    && self.visible
                {
                    v.access(*request, &mut self.desk, &self.snapshot);
                }
            }
            // The service has already fenced the UI for a lock or Hide.
            Signal::Service(Event::Hide) => self.retire_view(false),
            Signal::Service(Event::Changed(s)) => self.changed(s),
            Signal::Service(Event::Stopped) => unreachable!(),
        }
    }
    fn window_event(&mut self, el: &ActiveEventLoop, id: WindowId, event: WindowEvent) {
        let Some(view) = self.view.as_mut().filter(|v| v.window.id() == id) else {
            return;
        };
        match event {
            WindowEvent::CloseRequested => {
                if self.tray.is_none() {
                    self.shutdown(Some(ExitSource::WindowClose));
                    return;
                }
                self.hide(false);
            }
            WindowEvent::Destroyed => self.fault(),
            WindowEvent::RedrawRequested => {
                self.paint();
            }
            WindowEvent::Resized(_) | WindowEvent::Occluded(_)
                if self.visible && view.window.is_minimized() == Some(true) =>
            {
                self.hide(true)
            }
            WindowEvent::Focused(true) | WindowEvent::Resized(_) | WindowEvent::Occluded(false)
                if !self.visible
                    && self.release.is_none()
                    && view.window.is_minimized() != Some(true) =>
            {
                self.open(el)
            }
            WindowEvent::ThemeChanged(_) | WindowEvent::Focused(false) if !self.visible => {
                let _ = view.input.on_window_event(&view.window, &event);
            }
            _ if self.visible => {
                if matches!(event, WindowEvent::Focused(false)) {
                    view.input.egui_input_mut().modifiers = egui::Modifiers::NONE;
                }
                let response = view.input.on_window_event(&view.window, &event);
                if response.repaint
                    || matches!(
                        event,
                        WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. }
                    )
                {
                    view.window.request_redraw();
                }
            }
            _ => {}
        }
    }
    fn about_to_wait(&mut self, el: &ActiveEventLoop) {
        let now = Instant::now();
        if let Some(until) = self.closing {
            if now >= until {
                self.failed = true;
                el.exit();
            } else {
                el.set_control_flow(ControlFlow::WaitUntil(until));
            }
            return;
        }
        self.check_reply();
        if self.release.is_some_and(|at| at <= now) {
            self.view = None;
            self.release = None;
        }
        if self.repaint.is_some_and(|at| at <= now) {
            self.repaint = None;
            self.redraw();
        }
        let awaiting = self
            .pending
            .as_ref()
            .map(|_| now + Duration::from_millis(12));
        let next = [awaiting, self.repaint, self.release, self.closing]
            .into_iter()
            .flatten()
            .min();
        el.set_control_flow(next.map_or(ControlFlow::Wait, ControlFlow::WaitUntil));
    }
}

fn run() -> Result<(), Issue> {
    #[cfg(windows)]
    if neko_core::desktop::windows::wake_native() {
        return Ok(());
    }
    #[cfg(target_os = "linux")]
    let Some(socket) = neko_core::desktop::linux::instance(Runtime::Native)? else {
        return Ok(());
    };
    let el = EventLoop::<Signal>::with_user_event()
        .build()
        .map_err(|_| Issue::Unavailable)?;
    let proxy = el.create_proxy();
    let bus = proxy.clone();
    let service = Service::start(Runtime::Native, move |event| {
        let _ = bus.send_event(Signal::Service(event));
    })?;
    #[cfg(target_os = "linux")]
    let _listener = linux::Listener::new(socket, proxy.clone())?;
    #[cfg(windows)]
    {
        let open = proxy.clone();
        neko_core::desktop::windows::observe(
            service.client.clone(),
            Some(Box::new(move || {
                let _ = open.send_event(Signal::Open);
            })),
        )?;
    }
    let mut host = Host::new(service.client.clone(), proxy);
    let code = el.run_app(&mut host);
    #[cfg(windows)]
    neko_core::desktop::windows::stop();
    // Only join a worker that already reported completion. On a timeout
    // Drop sends Quit without undoing the exit deadline via an endless join.
    if host.stopped {
        service.close(None);
    } else {
        drop(service);
    }
    if code.is_err() || host.failed {
        Err(Issue::Unavailable)
    } else {
        Ok(())
    }
}

fn main() -> std::process::ExitCode {
    match run() {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(issue) => {
            let text = match issue {
                Issue::Busy => "另一个版本正在使用这份配置。请退出它后再试。",
                Issue::Storage => "暂时无法安全读取本机设置。请检查目录权限。",
                _ => "无法打开 Neko。请检查系统显示与应用文件，再重新启动。",
            };
            #[cfg(windows)]
            neko_core::desktop::windows::message(text);
            #[cfg(not(windows))]
            eprintln!("{text}");
            std::process::ExitCode::FAILURE
        }
    }
}
