//! The Linux comparison host can run in a private X server without D-Bus.
//! One blocking listener keeps "launch again to show" available with no
//! timeouts. A private second fd lets shutdown join it deterministically.
use crate::{Proxy, Signal, art::Palette};
use ksni::{blocking::TrayMethods, menu::StandardItem};
use neko_core::{desktop::Presentation, model::Issue};
use std::{
    io::ErrorKind,
    os::{fd::AsRawFd, unix::net::UnixDatagram},
    thread,
};

pub fn contrast() -> Option<Palette> {
    None
}

pub struct Listener {
    shutdown: UnixDatagram,
    join: Option<thread::JoinHandle<()>>,
}

impl Listener {
    pub fn new(socket: UnixDatagram, proxy: Proxy) -> Result<Self, Issue> {
        let (shutdown, done) = UnixDatagram::pair().map_err(|_| Issue::Unavailable)?;
        let join = thread::Builder::new()
            .name("neko-reveal".into())
            .stack_size(256 * 1024)
            .spawn(move || {
                let mut fds = [&socket, &done].map(|s| libc::pollfd {
                    fd: s.as_raw_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                });
                loop {
                    // SAFETY: both sockets outlive this blocking call. poll writes
                    // only the two descriptors' revents fields in this local array.
                    let rc = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, -1) };
                    if rc < 0 && std::io::Error::last_os_error().kind() == ErrorKind::Interrupted {
                        continue;
                    }
                    if fds[1].revents != 0 {
                        break;
                    }
                    if rc < 0 || fds[0].revents & libc::POLLIN == 0 {
                        let _ = proxy.send_event(Signal::Failed);
                        break;
                    }
                    let mut buf = [0; 2];
                    match socket.recv(&mut buf) {
                        Ok(1) if buf[0] == b'V' => {
                            if proxy.send_event(Signal::Open).is_err() {
                                break;
                            }
                        }
                        Ok(_) => {}
                        Err(e)
                            if matches!(
                                e.kind(),
                                ErrorKind::WouldBlock | ErrorKind::Interrupted
                            ) => {}
                        Err(_) => {
                            let _ = proxy.send_event(Signal::Failed);
                            break;
                        }
                    }
                }
            })
            .map_err(|_| Issue::Unavailable)?;
        Ok(Self {
            shutdown,
            join: Some(join),
        })
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        let _ = self.shutdown.send(&[0]);
        if let Some(worker) = self.join.take() {
            let _ = worker.join();
        }
    }
}

struct Menu {
    proxy: Proxy,
    state: Presentation,
}
impl ksni::Tray for Menu {
    fn id(&self) -> String {
        "neko-next-native".into()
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
        let _ = self.proxy.send_event(Signal::Open);
    }
    fn icon_pixmap(&self) -> Vec<ksni::Icon> {
        let ico = crate::art::icon();
        let data = ico
            .pixels
            .iter()
            .flat_map(|p| {
                let [r, g, b, a] = p.to_srgba_unmultiplied();
                [a, r, g, b]
            })
            .collect();
        vec![ksni::Icon {
            width: ico.width() as i32,
            height: ico.height() as i32,
            data,
        }]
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
                activate: Box::new(|s: &mut Self| {
                    let _ = s.proxy.send_event(Signal::Open);
                }),
                ..Default::default()
            }
            .into(),
            StandardItem {
                label: "暂停分享".into(),
                enabled: self.state.active(),
                activate: Box::new(|s: &mut Self| {
                    let _ = s.proxy.send_event(Signal::Pause);
                }),
                ..Default::default()
            }
            .into(),
            ksni::MenuItem::Separator,
            StandardItem {
                label: "退出 Neko".into(),
                activate: Box::new(|s: &mut Self| {
                    let _ = s.proxy.send_event(Signal::Quit);
                }),
                ..Default::default()
            }
            .into(),
        ]
    }
}

pub struct Tray {
    handle: ksni::blocking::Handle<Menu>,
    state: Presentation,
}
impl Tray {
    pub fn new(proxy: Proxy, state: Presentation) -> Option<Self> {
        std::env::var_os("DBUS_SESSION_BUS_ADDRESS")?;
        let handle = Menu { proxy, state }.spawn().ok()?;
        Some(Self { handle, state })
    }

    pub fn refresh(&mut self, state: Presentation) {
        if self.state != state && self.handle.update(|m| m.state = state).is_some() {
            self.state = state;
        }
    }
}

impl Drop for Tray {
    fn drop(&mut self) {
        self.handle.shutdown().wait();
    }
}
