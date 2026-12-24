//! The Linux comparison host can run in a private X server without D-Bus.
//! One blocking listener keeps "launch again to show" available with no
//! timeouts. A private second fd lets shutdown join it deterministically.
use crate::{Proxy, Signal, art::Palette};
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

pub struct Tray(neko_core::desktop::sni::Tray);

impl Tray {
    pub fn new(proxy: Proxy, state: Presentation) -> Option<Self> {
        use neko_core::desktop::sni::{Action, Tray};
        let icon = crate::art::icon();
        let rgba = icon
            .pixels
            .iter()
            .flat_map(|p| p.to_srgba_unmultiplied())
            .collect::<Vec<_>>();
        Tray::new(state, &rgba, icon.width(), icon.height(), move |action| {
            let _ = proxy.send_event(match action {
                Action::Open => Signal::Open,
                Action::Pause => Signal::Pause,
                Action::Quit => Signal::Quit,
                Action::Lost => Signal::TrayLost,
            });
        })
        .map(Self)
    }

    pub fn refresh(&mut self, next: Presentation, _check: bool) -> bool {
        self.0.refresh(next)
    }
}
