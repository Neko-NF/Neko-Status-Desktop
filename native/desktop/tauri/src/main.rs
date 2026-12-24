#![cfg_attr(windows, windows_subsystem = "windows")]
#![deny(unsafe_op_in_unsafe_fn, clippy::undocumented_unsafe_blocks)]

mod bridge;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
use linux as tray;
#[cfg(windows)]
mod tray;
mod window;
#[cfg(windows)]
mod windows;

use neko_core::{
    model::{Command, ExitSource, Issue, Runtime, Snapshot},
    service::{Client, Event, Service},
};
use std::{
    path::PathBuf,
    sync::{
        Mutex, MutexGuard,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tauri::{AppHandle, Manager, RunEvent};

struct Host {
    service: Service,
    tray: Option<tray::Tray>,
    tray_failed: AtomicBool,
    view: Mutex<window::View>,
    data: PathBuf,
    closing: AtomicBool,
    finished: AtomicBool,
}

impl Host {
    fn view(&self) -> MutexGuard<'_, window::View> {
        self.view.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn client(&self) -> &Client {
        &self.service.client
    }

    fn closing(&self) -> bool {
        self.closing.load(Ordering::Acquire)
    }

    fn tray_available(&self) -> bool {
        self.tray.is_some() && !self.tray_failed.load(Ordering::Acquire)
    }

    fn for_window(&self, mut state: Snapshot) -> Snapshot {
        state.tray_unavailable = !self.tray_available();
        state
    }

    fn refresh(&self, app: &AppHandle, state: &Snapshot, check: bool) {
        if self.tray_available()
            && let Some(menu) = &self.tray
            && !menu.refresh(state, check)
        {
            tray_lost(app);
        }
    }

    fn pause(&self) {
        // If even the reserved urgent slots are full, stop the service.
        // A failed tray action must never silently leave sharing enabled.
        if self.client().submit(Command::Pause {}).is_err() {
            self.client().quit(None);
        }
    }
}

fn tray_lost(app: &AppHandle) {
    let Some(host) = app.try_state::<Host>() else {
        return;
    };
    if host.closing() || host.tray_failed.swap(true, Ordering::AcqRel) {
        return;
    }
    if !host.view().available() {
        if host.client().latest().stage.active() {
            host.pause();
        }
        window::open(app);
    }
    window::publish(&host, &host.client().latest());
}

/// All UI work remains on the native event loop. In particular, no possibly
/// blocking WebView call is made on the sampler / reporting thread.
fn dispatch(app: &AppHandle, action: impl FnOnce(&AppHandle) + Send + 'static) {
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || action(&ui));
}

fn watch_exit(app: &AppHandle) {
    let Some(host) = app.try_state::<Host>() else {
        return;
    };
    if host.closing.swap(true, Ordering::AcqRel) {
        return;
    }
    // Normally Event::Stopped follows the bounded lifecycle request. This
    // fallback also covers a stuck native call during desktop shutdown.
    let ui = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(6)).await;
        if let Some(host) = ui.try_state::<Host>()
            && !host.finished.swap(true, Ordering::AcqRel)
        {
            ui.exit(2);
        }
    });
}

fn quit(app: &AppHandle, source: Option<ExitSource>) {
    if let Some(host) = app.try_state::<Host>() {
        watch_exit(app);
        host.client().quit(source);
    }
}

fn update(app: &AppHandle, event: Event) {
    let Some(host) = app.try_state::<Host>() else {
        return;
    };
    match event {
        Event::Changed(snapshot) if !host.closing() => {
            host.refresh(app, &snapshot, false);
            window::appearance(app, &host, snapshot.prefs.theme);
            window::publish(&host, &snapshot);
        }
        Event::Hide if !host.closing() => window::hide(app, &host),
        Event::Stopped => {
            host.finished.store(true, Ordering::Release);
            host.closing.store(true, Ordering::Release);
            app.exit(0);
        }
        _ => {}
    }
}

fn setup(
    app: &AppHandle,
    data: PathBuf,
    #[cfg(windows)] requested: &AtomicBool,
    #[cfg(target_os = "linux")] incoming: linux::Incoming,
) -> Result<(), Issue> {
    let ui = app.clone();
    let service = Service::start(Runtime::Tauri, move |event| {
        dispatch(&ui, move |app| update(app, event));
    })?;
    let tray = tray::Tray::create(app, &service.client.latest()).ok();
    let show = tray.is_none() || !std::env::args_os().any(|arg| arg == "--background");
    app.manage(Host {
        service,
        tray,
        tray_failed: AtomicBool::new(false),
        data,
        view: Mutex::default(),
        closing: AtomicBool::new(false),
        finished: AtomicBool::new(false),
    });
    let host = app.state::<Host>();
    #[cfg(windows)]
    neko_core::desktop::windows::observe(host.client().clone(), None)?;
    #[cfg(target_os = "linux")]
    incoming.listen(app)?;
    host.refresh(app, &host.client().latest(), true);
    #[cfg(windows)]
    let show = show || requested.load(Ordering::Acquire);
    if show {
        window::open(app);
    }
    Ok(())
}

fn startup_issue(issue: Issue) {
    let note = if issue == Issue::Busy {
        "已有 Neko 正在运行。请从托盘打开它，或先退出现有版本。"
    } else {
        "无法打开 Neko。请检查应用文件和系统网页运行时，再重新启动。"
    };
    #[cfg(windows)]
    if std::env::var_os("NEKO_NEXT_HOME").is_none() {
        neko_core::desktop::windows::message(note);
        return;
    }
    eprintln!("{note}");
}

fn run() -> Result<i32, Issue> {
    #[cfg(target_os = "linux")]
    let Some(incoming) = linux::instance()? else {
        return Ok(0);
    };
    // Keep ownership outside Tauri's state graph, so it is released even
    // when a platform retains a callback until after the event loop ends.
    #[cfg(target_os = "linux")]
    let data_dir = linux::profile()?;
    #[cfg(target_os = "linux")]
    let data = data_dir.path().to_owned();
    #[cfg(not(target_os = "linux"))]
    let data = neko_core::service::Paths::user()?.folder.join("webview");
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(4)
        .thread_keep_alive(Duration::from_secs(8))
        .enable_all()
        .build()
        .map_err(|_| Issue::Unavailable)?;
    tauri::async_runtime::set(runtime.handle().clone());
    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let requested = std::sync::Arc::new(AtomicBool::new(false));
    #[cfg(windows)]
    let builder = {
        let pending = requested.clone();
        builder.plugin(tauri_plugin_single_instance::init(move |app, _, _| {
            // A double launch may reach the plugin before setup. Remember
            // the request even if the first process starts in the tray.
            // Never interpret the second process's command line or directory.
            pending.store(true, Ordering::Release);
            if app.try_state::<Host>().is_some() {
                window::activate(app);
            }
        }))
    };
    let app = builder
        .invoke_handler(tauri::generate_handler![
            bridge::request,
            bridge::watch_view,
            bridge::resume_view,
            bridge::remember_view,
            bridge::interactive,
        ])
        .setup(move |app| {
            if let Err(issue) = setup(
                app.handle(),
                data,
                #[cfg(windows)]
                &requested,
                #[cfg(target_os = "linux")]
                incoming,
            ) {
                startup_issue(issue);
                if app.try_state::<Host>().is_some() {
                    quit(app.handle(), None);
                } else {
                    app.handle().exit(1);
                }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .map_err(|_| Issue::Unavailable)?;
    let code = app.run_return(|app, event| match event {
        RunEvent::ExitRequested { api, code, .. } => {
            if let Some(host) = app.try_state::<Host>()
                && !host.finished.load(Ordering::Acquire)
            {
                // Releasing the last hidden WebView is not a user exit.
                api.prevent_exit();
                if code.is_some() {
                    quit(app, None);
                }
            }
        }
        RunEvent::Exit => {
            #[cfg(windows)]
            neko_core::desktop::windows::stop();
            if let Some(host) = app.try_state::<Host>() {
                host.client().quit(None);
            }
        }
        _ => {}
    });
    runtime.shutdown_timeout(Duration::from_millis(500));
    Ok(code)
}

fn main() {
    match run() {
        Ok(0) => {}
        Ok(code) => std::process::exit(code),
        Err(issue) => {
            startup_issue(issue);
            std::process::exit(1);
        }
    }
}
