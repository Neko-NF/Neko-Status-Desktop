//! A native tray survives renderer disposal. Windows shell notifications
//! contain only a local menu id or a request to reveal the application.
use crate::{Proxy, Signal, art::Palette};
use egui::Color32;
use neko_core::desktop::Presentation;
use tray_icon::{
    MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent,
    menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem},
};
use windows_sys::Win32::{
    Graphics::Gdi::{
        COLOR_HIGHLIGHT, COLOR_HIGHLIGHTTEXT, COLOR_WINDOW, COLOR_WINDOWTEXT, GetSysColor,
    },
    UI::{
        Accessibility::{HCF_HIGHCONTRASTON, HIGHCONTRASTW},
        WindowsAndMessaging::{SPI_GETHIGHCONTRAST, SystemParametersInfoW},
    },
};

pub fn contrast() -> Option<Palette> {
    let mut hc = HIGHCONTRASTW {
        cbSize: size_of::<HIGHCONTRASTW>() as u32,
        dwFlags: 0,
        lpszDefaultScheme: std::ptr::null_mut(),
    };
    // SAFETY: cbSize matches the live, writable HIGHCONTRASTW. No returned
    // pointer is dereferenced or retained.
    let ok =
        unsafe { SystemParametersInfoW(SPI_GETHIGHCONTRAST, hc.cbSize, (&raw mut hc).cast(), 0) };
    if ok == 0 || hc.dwFlags & HCF_HIGHCONTRASTON == 0 {
        return None;
    }
    let color = |kind| {
        // SAFETY: the only arguments are documented system color indices.
        let [r, g, b, _] = unsafe { GetSysColor(kind) }.to_le_bytes();
        Color32::from_rgb(r, g, b)
    };
    Some(Palette::contrast(
        color(COLOR_WINDOW),
        color(COLOR_WINDOWTEXT),
        color(COLOR_HIGHLIGHT),
        color(COLOR_HIGHLIGHTTEXT),
    ))
}

pub struct Tray {
    handle: TrayIcon,
    label: MenuItem,
    pause: MenuItem,
    state: Presentation,
    verified: std::time::Instant,
}
impl Tray {
    pub fn new(proxy: Proxy, state: Presentation) -> Option<Self> {
        let menu = Menu::new();
        let label = MenuItem::new(state.label(), false, None);
        let open = MenuItem::with_id("open", "打开 Neko", true, None);
        let pause = MenuItem::with_id("pause", "暂停分享", state.active(), None);
        let exit = MenuItem::with_id("exit", "退出 Neko", true, None);
        menu.append_items(&[
            &label,
            &open,
            &pause,
            &PredefinedMenuItem::separator(),
            &exit,
        ])
        .ok()?;
        let image = crate::art::icon();
        let bytes = image
            .pixels
            .iter()
            .flat_map(|p| p.to_srgba_unmultiplied())
            .collect();
        let icon =
            tray_icon::Icon::from_rgba(bytes, image.width() as u32, image.height() as u32).ok()?;
        let handle = TrayIconBuilder::new()
            .with_menu(Box::new(menu))
            .with_menu_on_left_click(false)
            .with_icon(icon)
            .with_tooltip(format!("Neko · {}", state.label()))
            .build()
            .ok()?;
        // Shell_NotifyIcon(NIM_ADD) is not reflected in build's result.
        // Verify this process's icon before relying on background access.
        handle
            .set_tooltip(Some(format!("Neko · {}", state.label())))
            .ok()?;
        let launcher = proxy.clone();
        TrayIconEvent::set_event_handler(Some(move |event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                let _ = launcher.send_event(Signal::Open);
            }
        }));
        MenuEvent::set_event_handler(Some(std::sync::Arc::new(move |event: MenuEvent| {
            let signal = match event.id.as_ref() {
                "open" => Signal::Open,
                "pause" => Signal::Pause,
                "exit" => Signal::Quit,
                _ => return,
            };
            let _ = proxy.send_event(signal);
        })));
        Some(Self {
            handle,
            label,
            pause,
            state,
            verified: std::time::Instant::now(),
        })
    }

    pub fn refresh(&mut self, next: Presentation, check: bool) -> bool {
        if self.state != next {
            self.pause.set_enabled(next.active());
            self.label.set_text(next.label());
        } else if !check && self.verified.elapsed() < std::time::Duration::from_secs(15) {
            return true;
        }
        if self
            .handle
            .set_tooltip(Some(format!("Neko · {}", next.label())))
            .is_ok()
        {
            self.state = next;
            self.verified = std::time::Instant::now();
            return true;
        }
        false
    }
}
