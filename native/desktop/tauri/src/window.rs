//! The tray owns the process. A hidden browser has a short reopening grace
//! period. Its generation, channel and outstanding timer all expire together.
use crate::{
    Host,
    bridge::{self, Notice},
    dispatch, quit, startup_issue,
};
use neko_core::{
    model::{Command, Issue, Place, Snapshot, Theme},
    service,
};
use std::{borrow::Cow, time::Duration};
use tauri::{
    AppHandle, LogicalSize, Manager, PhysicalPosition, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
    async_runtime::JoinHandle,
    ipc::Channel,
    webview::{NewWindowResponse, PermissionResponse},
    window::Color,
};

const GRACE: Duration = Duration::from_secs(20);
const TIME_TO_READY: Duration = Duration::from_secs(20);

#[derive(Default)]
pub(crate) struct View {
    id: u64,
    label: Option<String>,
    pub(crate) shown: bool,
    withdrawn: bool,
    pub(crate) epoch: u64,
    painted: bool,
    pub(crate) channel: Option<Channel<Notice>>,
    pub(crate) place: Option<Place>,
    bounds: Option<Bounds>,
    theme: Option<Theme>,
    timeout: Option<JoinHandle<()>>,
    release: Option<JoinHandle<()>>,
}

impl View {
    pub(crate) fn matches(&self, label: &str) -> bool {
        self.label.as_deref() == Some(label)
    }

    pub(crate) fn available(&self) -> bool {
        self.shown && !self.withdrawn
    }

    fn attach(&mut self) -> String {
        self.id = self.id.wrapping_add(1);
        let label = format!("neko-{}", self.id);
        self.label = Some(label.clone());
        self.shown = true;
        self.withdrawn = false;
        self.epoch = self.epoch.wrapping_add(1);
        self.painted = false;
        label
    }

    fn stop(task: &mut Option<JoinHandle<()>>) {
        if let Some(job) = task.take() {
            job.abort();
        }
    }

    fn detach(&mut self) -> Option<Channel<Notice>> {
        Self::stop(&mut self.release);
        Self::stop(&mut self.timeout);
        self.label = None;
        self.theme = None;
        self.shown = false;
        self.painted = false;
        self.channel.take()
    }

    pub(crate) fn ready(&mut self, label: &str) -> bool {
        if !self.matches(label) || !self.shown || self.painted {
            return false;
        }
        self.painted = true;
        Self::stop(&mut self.timeout);
        true
    }

    fn visibility(&mut self, open: bool) -> bool {
        if open && self.withdrawn {
            // Focus/resize messages can arrive while hiding the native view.
            // Only an explicit reactivation can restore a dismissed window.
            return false;
        }
        if open {
            Self::stop(&mut self.release);
        }
        if self.shown == open {
            return false;
        }
        self.shown = open;
        self.epoch = self.epoch.wrapping_add(1);
        self.painted = false;
        if !open {
            Self::stop(&mut self.timeout);
        }
        true
    }

    fn current(&self, label: &str, epoch: u64) -> bool {
        // Aborting a timer cannot retract a closure already posted to the UI.
        self.matches(label) && self.epoch == epoch
    }
}

#[derive(Clone, Copy)]
struct Bounds {
    // Windows screen coordinates are physical and can be negative. Preserve
    // the content size in logical units across a change in display scale.
    x: i32,
    y: i32,
    width: f64,
    height: f64,
}

struct Layout {
    position: PhysicalPosition<i32>,
    content: LogicalSize<f64>,
    minimum: LogicalSize<f64>,
}

fn fit(work: (i32, i32, u32, u32), scale: f64, frame: (u32, u32), prior: Option<Bounds>) -> Layout {
    let axis =
        |origin: i32, span: u32, trim: u32, min: f64, default: f64, old: Option<(i32, f64)>| {
            let limit = span.saturating_sub(trim).max(1);
            let minimum = min.min(limit as f64 / scale);
            let length = old
                .map_or(default, |(_, s)| s)
                .clamp(minimum, limit as f64 / scale);
            let free = limit
                .saturating_sub((length * scale).round() as u32)
                .min(i32::MAX as u32) as i32;
            let start = old.map_or_else(|| origin.saturating_add(free / 2), |(x, _)| x);
            (
                start.clamp(origin, origin.saturating_add(free)),
                length,
                minimum,
            )
        };
    let (x, width, min_w) = axis(
        work.0,
        work.2,
        frame.0,
        360.,
        520.,
        prior.map(|p| (p.x, p.width)),
    );
    let (y, height, min_h) = axis(
        work.1,
        work.3,
        frame.1,
        440.,
        716.,
        prior.map(|p| (p.y, p.height)),
    );
    Layout {
        position: PhysicalPosition::new(x, y),
        content: LogicalSize::new(width, height),
        minimum: LogicalSize::new(min_w, min_h),
    }
}

fn restore(view: &WebviewWindow, prior: Option<Bounds>) -> tauri::Result<()> {
    if view.is_maximized()? || view.is_fullscreen()? {
        return Ok(());
    }
    let screen = prior
        .and_then(|p| {
            view.monitor_from_point(p.x as f64, p.y as f64)
                .ok()
                .flatten()
        })
        .or(view.primary_monitor()?);
    let Some(screen) = screen else {
        return view.center();
    };
    let area = screen.work_area();
    let (origin, size) = if area.size.width > 0 && area.size.height > 0 {
        (area.position, area.size)
    } else {
        (*screen.position(), *screen.size())
    };
    let outer = view.outer_size()?;
    let inner = view.inner_size()?;
    let trim = (
        outer.width.saturating_sub(inner.width),
        outer.height.saturating_sub(inner.height),
    );
    let layout = fit(
        (origin.x, origin.y, size.width, size.height),
        screen.scale_factor(),
        trim,
        prior,
    );
    view.set_position(layout.position)?;
    view.set_min_size(Some(layout.minimum))?;
    view.set_size(layout.content)
}

fn bounds(view: &WebviewWindow) -> Option<Bounds> {
    if view.is_minimized().ok()? || view.is_maximized().ok()? || view.is_fullscreen().ok()? {
        return None;
    }
    let position = view.outer_position().ok()?;
    let size = view
        .inner_size()
        .ok()?
        .to_logical::<f64>(view.scale_factor().ok()?);
    Some(Bounds {
        x: position.x,
        y: position.y,
        width: size.width,
        height: size.height,
    })
}

pub(crate) fn publish(host: &Host, snapshot: &Snapshot) {
    let channel = {
        let state = host.view();
        if !state.shown || !state.painted {
            return;
        }
        state.channel.clone()
    };
    if let Some(channel) = channel {
        let _ = channel.send(Notice::State {
            payload: Box::new(host.for_window(snapshot.clone())),
        });
    }
}

fn visibility(host: &Host, open: bool) {
    let (channel, epoch) = {
        let mut state = host.view();
        if !state.visibility(open) {
            return;
        }
        if !open && !state.withdrawn {
            // Minimize has no preceding Hide request. Signal synchronously
            // while sharing the admission lock with the IPC handler.
            host.client().dismiss();
        }
        (state.channel.clone(), state.epoch)
    };
    if !open {
        service::interactive(false);
    }
    if let Some(channel) = channel {
        let _ = channel.send(Notice::Visibility {
            payload: open,
            epoch,
        });
    }
}

fn discard(app: &AppHandle, host: &Host, label: &str) {
    let channel = {
        let mut state = host.view();
        if !state.matches(label) {
            return;
        }
        if state.available() {
            // A renderer can also disappear without a native close event.
            host.client().dismiss();
        }
        state.detach()
    };
    drop(channel);
    if let Some(view) = app.get_webview_window(label) {
        let _ = view.destroy();
    }
}

fn unavailable(app: &AppHandle, label: &str) {
    let Some(host) = app.try_state::<Host>() else {
        return;
    };
    if host.closing() || !host.view().matches(label) {
        return;
    }
    host.pause();
    discard(app, &host, label);
    startup_issue(Issue::Unavailable);
    if !host.tray_available() {
        quit(app, None);
    }
}

/// A renderer process can exit inside a WebView callback. Defer destruction
/// until after the callback has unwound, and never touch a replacement view.
pub(crate) fn failed(app: &AppHandle, label: String) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        dispatch(&app, move |ui| unavailable(ui, &label));
    });
}

pub(crate) fn hide(app: &AppHandle, host: &Host) {
    let Some(label) = host.view().label.clone() else {
        return;
    };
    let Some(view) = app.get_webview_window(&label) else {
        return;
    };
    host.refresh(app, &host.client().latest(), true);
    {
        let mut state = host.view();
        if state.withdrawn {
            return;
        }
        state.withdrawn = true;
    }
    if let Some(now) = bounds(&view) {
        host.view().bounds = Some(now);
    }
    visibility(host, false);
    if !host.tray_available() || view.hide().is_err() {
        host.view().withdrawn = false;
        if view.minimize().is_err() || !view.is_minimized().unwrap_or(false) {
            visibility(host, true);
        }
        return;
    }
    let ui = app.clone();
    let mut state = host.view();
    let epoch = state.epoch;
    View::stop(&mut state.release);
    state.release = Some(tauri::async_runtime::spawn(async move {
        tokio::time::sleep(GRACE).await;
        dispatch(&ui, move |app| {
            let host = app.state::<Host>();
            let expired = {
                let state = host.view();
                state.withdrawn && !state.shown && state.current(&label, epoch)
            };
            if expired {
                discard(app, &host, &label);
            }
        });
    }));
}

fn handle(app: &AppHandle, label: &str, event: &WindowEvent) {
    let Some(host) = app.try_state::<Host>() else {
        return;
    };
    if host.closing() || !host.view().matches(label) {
        return;
    }
    match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            if !host.tray_available() {
                quit(app, Some(neko_core::model::ExitSource::WindowClose));
                return;
            }
            if host.client().submit(Command::Hide {}).is_err() {
                host.pause();
                hide(app, &host);
            }
        }
        WindowEvent::Resized(_) | WindowEvent::Focused(_) => {
            if let Some(view) = app.get_webview_window(label)
                && view.is_visible().unwrap_or(false)
                && let Ok(minimized) = view.is_minimized()
                && (minimized || !matches!(event, WindowEvent::Focused(false)))
            {
                visibility(&host, !minimized);
            }
        }
        WindowEvent::Destroyed => failed(app, label.to_owned()),
        _ => {}
    }
}

fn resource(
    request: tauri::http::Request<Vec<u8>>,
    response: &mut tauri::http::Response<Cow<'static, [u8]>>,
) {
    use tauri::http::{HeaderValue, StatusCode, header};
    if request.method() != "GET"
        || request.uri().query().is_some()
        || !matches!(
            request.uri().path(),
            "/" | "/index.html" | "/app.js" | "/app.css"
        )
    {
        *response.status_mut() = StatusCode::NOT_FOUND;
        *response.body_mut() = Cow::Borrowed(&[]);
        response.headers_mut().clear();
    }
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
}

const BROWSER_OPTIONS: &str = concat!(
    "--disable-background-networking --disable-sync --no-first-run ",
    "--disable-features=AutofillServerCommunication"
);

fn native(theme: Theme) -> Option<tauri::Theme> {
    match theme {
        Theme::System => None,
        Theme::Dark => Some(tauri::Theme::Dark),
        Theme::Light => Some(tauri::Theme::Light),
    }
}

fn paper(theme: Option<tauri::Theme>) -> Color {
    if theme == Some(tauri::Theme::Dark) {
        Color(25, 29, 38, 255)
    } else {
        Color(251, 251, 253, 255)
    }
}

pub(crate) fn appearance(app: &AppHandle, host: &Host, theme: Theme) {
    let label = {
        let mut state = host.view();
        if state.theme == Some(theme) || !state.shown {
            return;
        }
        state.theme = Some(theme);
        state.label.clone()
    };
    if let Some(view) = label.and_then(|label| app.get_webview_window(&label)) {
        let choice = native(theme);
        let _ = view.set_theme(choice);
        let _ = view.set_background_color(Some(paper(choice.or_else(|| view.theme().ok()))));
    }
}

fn create(app: &AppHandle, host: &Host, label: &str) -> tauri::Result<WebviewWindow> {
    let theme = host.client().latest().prefs.theme;
    let choice = native(theme);
    let view = WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title("Neko Next")
        .inner_size(520., 716.)
        .visible(false)
        .theme(choice)
        .background_color(paper(choice))
        .data_directory(host.data.clone())
        .incognito(!cfg!(target_os = "linux"))
        .general_autofill_enabled(false)
        .devtools(false)
        .browser_extensions_enabled(false)
        .browser_accelerator_keys(false)
        .additional_browser_args(BROWSER_OPTIONS)
        .on_navigation(bridge::local)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_permission_request(|_, _| PermissionResponse::Deny)
        .on_download(|_, _| false)
        .on_web_resource_request(resource)
        .initialization_script(include_str!("bridge.js"))
        .build()?;
    host.view().theme = Some(theme);
    if choice.is_none()
        && let Ok(tauri::Theme::Dark) = view.theme()
    {
        let _ = view.set_background_color(Some(paper(Some(tauri::Theme::Dark))));
    }
    #[cfg(windows)]
    crate::windows::configure(&view)?;
    #[cfg(target_os = "linux")]
    crate::linux::configure(&view)?;
    let ui = app.clone();
    let target = label.to_owned();
    view.on_window_event(move |event| handle(&ui, &target, event));
    Ok(view)
}

fn reveal(app: &AppHandle, host: &Host, view: &WebviewWindow) -> tauri::Result<()> {
    host.view().withdrawn = false;
    if view.is_minimized()? {
        view.unminimize()?;
    }
    if !view.is_visible()? {
        let prior = host.view().bounds;
        if restore(view, prior).is_err() {
            let _ = view.center();
        }
        view.show()?;
    }
    let _ = view.set_focus();
    visibility(host, true);
    let ui = app.clone();
    let label = view.label().to_owned();
    let mut state = host.view();
    if !state.painted && state.timeout.is_none() {
        let epoch = state.epoch;
        state.timeout = Some(tauri::async_runtime::spawn(async move {
            tokio::time::sleep(TIME_TO_READY).await;
            dispatch(&ui, move |app| {
                let host = app.state::<Host>();
                let expired = {
                    let state = host.view();
                    state.shown && !state.painted && state.current(&label, epoch)
                };
                if expired {
                    unavailable(app, &label);
                }
            });
        }));
    }
    Ok(())
}

pub(crate) fn open(app: &AppHandle) {
    let Some(host) = app.try_state::<Host>() else {
        return;
    };
    if host.closing() {
        return;
    }
    let prior = host.view().label.clone();
    if let Some(label) = prior {
        if let Some(view) = app.get_webview_window(&label) {
            if reveal(app, &host, &view).is_err() {
                unavailable(app, &label);
            }
            return;
        }
        discard(app, &host, &label);
    }
    let label = host.view().attach();
    if create(app, &host, &label)
        .and_then(|view| reveal(app, &host, &view))
        .is_err()
    {
        unavailable(app, &label);
    }
}

#[cfg(windows)]
pub(crate) fn activate(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        dispatch(&app, open);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_router_never_serves_the_index_as_an_unknown_asset() {
        use tauri::http::{Request, Response, StatusCode};
        for (method, path, accepted) in [
            ("GET", "/", true),
            ("GET", "/index.html", true),
            ("GET", "/app.js", true),
            ("GET", "/app.css", true),
            ("POST", "/index.html", false),
            ("GET", "/other", false),
            ("GET", "/app.js?next=1", false),
            ("GET", "/app.js.map", false),
        ] {
            let request = Request::builder()
                .method(method)
                .uri(path)
                .body(Vec::new())
                .unwrap();
            let mut reply = Response::new(Cow::Owned(vec![1]));
            resource(request, &mut reply);
            assert_eq!(
                reply.status(),
                if accepted {
                    StatusCode::OK
                } else {
                    StatusCode::NOT_FOUND
                }
            );
            assert_eq!(reply.body().is_empty(), !accepted);
            assert_eq!(reply.headers()["cache-control"], "no-store");
            assert_eq!(reply.headers()["x-content-type-options"], "nosniff");
        }
    }

    #[test]
    fn an_old_webview_invocation_cannot_expand_access_on_a_fast_reopen() {
        use neko_core::{model::Item, validate};
        use serde_json::json;
        let mut state = View::default();
        let label = state.attach();
        let old = Some(state.epoch);
        let grants = [
            Command::Start {
                context: 1,
                scope: Default::default(),
                minutes: 15,
            },
            Command::AcceptPair { context: 1 },
            validate::parse(json!({
                "kind":"pair", "method":"key", "user":"", "secret":"fixture",
                "endpoint":"https://example.invalid", "remember":false, "context":1
            }))
            .unwrap(),
        ];
        let reductions = [
            Command::Pause {},
            Command::CancelPair { context: 1 },
            Command::Forget { context: 1 },
            Command::Withdraw {
                context: 1,
                item: Item::All,
            },
        ];
        for command in &grants {
            assert!(bridge::admitted(&state, &label, old, command));
            assert!(!bridge::admitted(&state, &label, None, command));
        }
        assert!(state.visibility(false));
        for command in &grants {
            assert!(!bridge::admitted(
                &state,
                &label,
                Some(state.epoch),
                command
            ));
        }
        for command in &reductions {
            assert!(bridge::admitted(&state, &label, old, command));
        }
        assert!(state.visibility(true));
        for command in &grants {
            assert!(!bridge::admitted(&state, &label, old, command));
            assert!(bridge::admitted(&state, &label, Some(state.epoch), command));
        }
        for command in &reductions {
            assert!(bridge::admitted(&state, &label, old, command));
        }
        state.detach();
        let next = state.attach();
        for command in grants.iter().chain(&reductions) {
            assert!(!bridge::admitted(
                &state,
                &label,
                Some(state.epoch),
                command
            ));
            assert!(bridge::admitted(&state, &next, Some(state.epoch), command));
        }
    }

    #[test]
    fn browser_generations_are_distinct_and_restore_only_the_last_safe_place() {
        let mut state = View::default();
        let first = state.attach();
        assert!(state.ready(&first));
        assert!(!state.ready(&first));
        assert!(state.visibility(false));
        assert!(!state.ready(&first));
        assert!(state.visibility(true));
        assert!(state.ready(&first));
        state.place = Some(Place {
            page: neko_core::model::Page::History,
            scroll: 42,
        });
        state.detach();
        let second = state.attach();
        assert_ne!(first, second);
        assert!(!state.ready(&first));
        assert!(state.ready(&second));
        assert_eq!(state.place.unwrap().scroll, 42);
    }

    #[test]
    fn stale_focus_and_posted_timeouts_cannot_change_a_new_visibility_cycle() {
        let mut state = View::default();
        let label = state.attach();
        let opened = state.epoch;
        assert!(state.available());
        state.withdrawn = true;
        assert!(!state.available());
        assert!(state.visibility(false));
        let hidden = state.epoch;
        assert!(!state.visibility(true));
        assert!(!state.shown);
        assert!(state.current(&label, hidden));
        state.withdrawn = false;
        assert!(!state.available());
        assert!(state.visibility(true));
        assert!(state.available());
        assert!(!state.current(&label, opened));
        assert!(state.visibility(false));
        assert!(!state.current(&label, hidden));
    }

    #[test]
    fn remembered_geometry_fits_negative_origins_small_work_areas_and_high_dpi() {
        let prior = Some(Bounds {
            x: 3600,
            y: -4000,
            width: 880.,
            height: 942.,
        });
        for scale in [1., 1.25, 1.5, 2.] {
            let result = fit((-1440, 16, 1440, 800), scale, (12, 40), prior);
            assert!(result.position.x >= -1440 && result.position.y >= 16);
            assert!(result.position.x as f64 + result.content.width * scale + 12. <= 0.01);
            assert!(result.position.y as f64 + result.content.height * scale + 40. <= 816.01);
        }
        let small = fit((0, 0, 320, 370), 1., (0, 30), None);
        assert_eq!(small.minimum, LogicalSize::new(320., 340.));
        assert_eq!(small.content, small.minimum);
    }
}
