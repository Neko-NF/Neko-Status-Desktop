//! The tray remains useful while the browser is gone. Reuse native menu items
//! and avoid allocating a tooltip on unchanged local readings.
use crate::{Host, quit, window};
use neko_core::{
    desktop::Presentation,
    model::{ExitSource, Snapshot},
};
use std::sync::Mutex;
use tauri::{
    AppHandle, Manager, Wry,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent},
};

pub(crate) struct Tray {
    icon: TrayIcon,
    status: MenuItem<Wry>,
    pause: MenuItem<Wry>,
    last: Mutex<Option<Presentation>>,
}

impl Tray {
    pub(crate) fn create(app: &AppHandle) -> tauri::Result<Self> {
        let status = MenuItem::new(app, "只在本机", false, None::<&str>)?;
        let open = MenuItem::with_id(app, "open", "打开 Neko", true, None::<&str>)?;
        let pause = MenuItem::with_id(app, "pause", "暂停分享", false, None::<&str>)?;
        let exit = MenuItem::with_id(app, "quit", "退出 Neko", true, None::<&str>)?;
        let separator = PredefinedMenuItem::separator(app)?;
        let menu = Menu::with_items(app, &[&status, &open, &pause, &separator, &exit])?;
        // Reuse the application resource at the current system icon size.
        // This avoids a second embedded 512×512 RGBA image on Windows.
        let image = app
            .default_window_icon()
            .cloned()
            .ok_or_else(|| tauri::Error::AssetNotFound("neko".into()))?;
        let icon = TrayIconBuilder::with_id("neko")
            .icon(image)
            .menu(&menu)
            .show_menu_on_left_click(false)
            .tooltip("Neko · 只在本机")
            .on_menu_event(|app, event| match event.id.as_ref() {
                "open" => window::activate(app),
                "pause" => {
                    if let Some(host) = app.try_state::<Host>() {
                        host.pause();
                    }
                }
                "quit" => quit(app, Some(ExitSource::Tray)),
                _ => {}
            })
            .on_tray_icon_event(|tray, event| {
                if matches!(
                    event,
                    TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } | TrayIconEvent::DoubleClick {
                        button: MouseButton::Left,
                        ..
                    }
                ) {
                    window::activate(tray.app_handle());
                }
            })
            .build(app)?;
        Ok(Self {
            icon,
            status,
            pause,
            last: Mutex::default(),
        })
    }

    pub(crate) fn refresh(&self, state: &Snapshot) {
        let next = Presentation::from(state);
        if *self.last.lock().unwrap_or_else(|e| e.into_inner()) == Some(next) {
            return;
        }
        let text = next.label();
        // Pause remains independently actionable if drawing the label fails.
        let pause = self.pause.set_enabled(next.active());
        let status = self.status.set_text(&text);
        let tooltip = self.icon.set_tooltip(Some(format!("Neko · {text}")));
        // Linux shell implementations may not support tray tooltips.
        // On Windows keep trying a failed update to avoid stale consent text.
        let updated = !cfg!(windows) || tooltip.is_ok();
        // Retry partial transitions on the next sample.
        *self.last.lock().unwrap_or_else(|e| e.into_inner()) =
            (pause.is_ok() && status.is_ok() && updated).then_some(next);
    }
}
