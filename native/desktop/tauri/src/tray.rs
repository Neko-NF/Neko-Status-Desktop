//! The tray remains useful while the browser is gone. Reuse native menu items
//! and avoid allocating a tooltip on unchanged local readings.
use crate::{Host, quit, window};
use neko_core::{
    desktop::Presentation,
    model::{ExitSource, Snapshot},
};
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{
    AppHandle, Manager, Wry,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent},
};

pub(crate) struct Tray {
    icon: TrayIcon,
    status: MenuItem<Wry>,
    pause: MenuItem<Wry>,
    last: Mutex<Option<(Presentation, Instant)>>,
}

impl Tray {
    pub(crate) fn create(app: &AppHandle, _state: &Snapshot) -> tauri::Result<Self> {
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

    pub(crate) fn refresh(&self, state: &Snapshot, check: bool) -> bool {
        let next = Presentation::from(state);
        let previous = *self.last.lock().unwrap_or_else(|e| e.into_inner());
        let changed = previous.is_none_or(|(last, _)| last != next);
        if !changed
            && !check
            && previous.is_some_and(|(_, at)| at.elapsed() < Duration::from_secs(15))
        {
            return true;
        }
        let text = next.label();
        // Pause remains independently actionable if drawing the label fails.
        let pause = !changed || self.pause.set_enabled(next.active()).is_ok();
        let status = !changed || self.status.set_text(&text).is_ok();
        let tooltip = self.icon.set_tooltip(Some(format!("Neko · {text}")));
        // A failed notification-area update is not a usable stop control.
        let ok = pause && status && tooltip.is_ok();
        if !ok {
            let _ = self.icon.set_visible(false);
        }
        *self.last.lock().unwrap_or_else(|e| e.into_inner()) = ok.then_some((next, Instant::now()));
        ok
    }
}
