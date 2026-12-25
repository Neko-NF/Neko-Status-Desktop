//! Both Linux hosts use the same status notifier. A successful constructor
//! alone is not proof of a panel. Wait for registration and a live watcher,
//! and never block the UI or the reporting actor on a session bus round trip.
use super::Presentation;
use futures_util::StreamExt;
use ksni::{TrayMethods, menu::StandardItem};
use std::{sync::Arc, time::Duration};
use tokio::{sync::watch, time::timeout};
use zbus::fdo::DBusProxy;

const WATCHER: &str = "org.kde.StatusNotifierWatcher";
const LIMIT: Duration = Duration::from_secs(2);

pub enum Action {
    Open,
    Pause,
    Quit,
    Lost,
}
type Dispatch = Arc<dyn Fn(Action) + Send + Sync>;

struct Menu {
    state: Presentation,
    icon: ksni::Icon,
    dispatch: Dispatch,
}

impl ksni::Tray for Menu {
    fn id(&self) -> String {
        "neko-next".into()
    }
    fn title(&self) -> String {
        "Neko Next".into()
    }
    fn tool_tip(&self) -> ksni::ToolTip {
        ksni::ToolTip {
            title: self.title(),
            description: self.state.label(),
            ..Default::default()
        }
    }
    fn activate(&mut self, _x: i32, _y: i32) {
        (self.dispatch)(Action::Open);
    }
    fn icon_pixmap(&self) -> Vec<ksni::Icon> {
        vec![self.icon.clone()]
    }
    fn menu(&self) -> Vec<ksni::MenuItem<Self>> {
        vec![
            StandardItem {
                label: self.state.label(),
                enabled: false,
                ..Default::default()
            }
            .into(),
            StandardItem {
                label: "打开 Neko".into(),
                activate: Box::new(|s: &mut Self| (s.dispatch)(Action::Open)),
                ..Default::default()
            }
            .into(),
            StandardItem {
                label: "暂停分享".into(),
                enabled: self.state.active(),
                activate: Box::new(|s: &mut Self| (s.dispatch)(Action::Pause)),
                ..Default::default()
            }
            .into(),
            ksni::MenuItem::Separator,
            StandardItem {
                label: "退出 Neko".into(),
                activate: Box::new(|s: &mut Self| (s.dispatch)(Action::Quit)),
                ..Default::default()
            }
            .into(),
        ]
    }

    fn watcher_offline(&self, _: ksni::OfflineReason) -> bool {
        // A replaced panel has to be verified afresh. The owner monitor
        // below also detects the entire bus disappearing without a signal.
        false
    }
}

// Keep a single small network-byte-order ARGB pixmap. Downsample in
// premultiplied space so the transparent border never darkens the artwork.
fn pixmap(rgba: &[u8], width: usize, height: usize) -> Option<ksni::Icon> {
    if width == 0 || width != height || width > 1024 || rgba.len() != width * height * 4 {
        return None;
    }
    let size = width.min(32);
    let mut data = Vec::with_capacity(size * size * 4);
    let span = |i| i * width / size..(i + 1) * width / size;
    for y in 0..size {
        for x in 0..size {
            let mut sum = [0u32; 3];
            let mut alpha = 0;
            let mut count = 0;
            for row in span(y) {
                for col in span(x) {
                    let offset = 4 * (row * width + col);
                    let a = u32::from(rgba[offset + 3]);
                    alpha += a;
                    count += 1;
                    for (out, &v) in sum.iter_mut().zip(&rgba[offset..]) {
                        *out += u32::from(v) * a;
                    }
                }
            }
            data.push(((alpha + count / 2) / count) as u8);
            data.extend(sum.map(|v| ((v + alpha / 2) / alpha.max(1)) as u8));
        }
    }
    Some(ksni::Icon {
        width: size as i32,
        height: size as i32,
        data,
    })
}

pub struct Tray(watch::Sender<Presentation>);

impl Tray {
    pub fn new(
        state: Presentation,
        rgba: &[u8],
        width: usize,
        height: usize,
        dispatch: impl Fn(Action) + Send + Sync + 'static,
    ) -> Option<Self> {
        std::env::var_os("DBUS_SESSION_BUS_ADDRESS").filter(|v| !v.is_empty())?;
        let dispatch: Dispatch = Arc::new(dispatch);
        let menu = Menu {
            state,
            icon: pixmap(rgba, width, height)?,
            dispatch: dispatch.clone(),
        };
        let (tx, mut rx) = watch::channel(state);
        std::thread::Builder::new()
            .name("neko-panel".into())
            .spawn(move || {
                if let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    runtime.block_on(serve(menu, &mut rx));
                    runtime.shutdown_timeout(Duration::from_millis(100));
                }
                if rx.has_changed().is_ok() {
                    dispatch(Action::Lost);
                }
            })
            .ok()?;
        Some(Self(tx))
    }

    pub fn refresh(&self, state: Presentation) -> bool {
        self.0.send_if_modified(|current| {
            let changed = state != *current;
            *current = state;
            changed
        });
        !self.0.is_closed()
    }
}

async fn serve(menu: Menu, rx: &mut watch::Receiver<Presentation>) -> Option<()> {
    // ksni reports a missing host, but a disconnected bus need not emit
    // watcher_offline. Subscribe independently *before* registering the
    // item so an owner transition cannot be lost during startup.
    let connect = async {
        let bus = zbus::Connection::session().await.ok()?;
        let proxy = DBusProxy::new(&bus).await.ok()?;
        let owners = proxy
            .receive_name_owner_changed_with_args(&[(0, WATCHER)])
            .await
            .ok()?;
        let handle = menu.spawn().await.ok()?;
        Some((bus, owners, handle))
    };
    let (_bus, mut owners, handle) = timeout(LIMIT, connect).await.ok()??;
    loop {
        tokio::select! {
            biased;
            // Replacement, disappearance and EOF all invalidate the menu.
            _ = owners.next() => break,
            changed = rx.changed() => {
                if changed.is_err() {
                    break;
                }
                let next = *rx.borrow_and_update();
                timeout(LIMIT, handle.update(|m| m.state = next)).await.ok()??;
            }
        }
    }
    let _ = timeout(Duration::from_millis(100), handle.shutdown()).await;
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn icon_is_small_argb_and_transparent_pixels_do_not_tint_edges() {
        let pixels = [255, 0, 0, 0, 12, 88, 179, 255].repeat(64 * 32);
        let icon = pixmap(&pixels, 64, 64).unwrap();
        assert_eq!((icon.width, icon.height), (32, 32));
        assert_eq!(icon.data, [128, 12, 88, 179].repeat(32 * 32));
        assert!(pixmap(&pixels[..31], 64, 64).is_none());
        assert!(pixmap(&[], usize::MAX, usize::MAX).is_none());
    }
}
