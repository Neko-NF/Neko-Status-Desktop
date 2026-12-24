//! The tray remains useful while the browser is gone. Reuse native menu items
//! and avoid allocating a tooltip on unchanged local readings.
use crate::{Host, quit, window};
use neko_core::model::{ExitSource, Snapshot, Stage};
use std::sync::Mutex;
use tauri::{
    AppHandle, Manager, Wry,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent},
};

#[derive(Clone, Copy, PartialEq, Eq)]
struct Presentation {
    stage: Stage,
    screen: bool,
}

impl Presentation {
    fn label(self) -> String {
        let status = match self.stage {
            Stage::Waiting => "连接中断，将重试",
            Stage::Limited => "服务限流，将重试",
            Stage::Denied => "凭据失效，已停发",
            Stage::Paused => "分享已暂停",
            Stage::Expired => "分享已到期",
            Stage::Confirmed => "分享中",
            Stage::Queued | Stage::Sending => "正在确认",
            Stage::Local | Stage::Ready => "只在本机",
        };
        if !self.stage.active() {
            status.into()
        } else if self.screen {
            format!("{status} · 允许保护图")
        } else {
            format!("{status} · 截图关闭")
        }
    }
}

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
        let next = Presentation {
            stage: state.stage,
            screen: state.scope.screen,
        };
        if *self.last.lock().unwrap_or_else(|e| e.into_inner()) == Some(next) {
            return;
        }
        let text = next.label();
        // Pause remains independently actionable if drawing the label fails.
        let pause = self.pause.set_enabled(next.stage.active());
        let status = self.status.set_text(&text);
        let _ = self.icon.set_tooltip(Some(format!("Neko · {text}")));
        // Retry partial transitions on the next sample.
        *self.last.lock().unwrap_or_else(|e| e.into_inner()) =
            (pause.is_ok() && status.is_ok()).then_some(next);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tray_never_confuses_local_pending_denied_and_acknowledged() {
        let text = |stage, screen| Presentation { stage, screen }.label();
        assert_eq!(text(Stage::Ready, true), "只在本机");
        assert_eq!(text(Stage::Sending, true), "正在确认 · 允许保护图");
        assert_eq!(text(Stage::Confirmed, false), "分享中 · 截图关闭");
        assert_eq!(text(Stage::Denied, true), "凭据失效，已停发");
        assert_eq!(text(Stage::Paused, true), "分享已暂停");
        assert!(text(Stage::Waiting, true).contains("连接中断"));
        assert!(text(Stage::Limited, false).contains("限流"));
    }
}
