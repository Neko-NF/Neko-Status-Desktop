//! Single byte wake-up channel. Deliberately independent of the exclusive
//! service lease. No CLI arguments, paths or commands are forwarded.
use crate::{
    model::{Issue, Runtime},
    service::Paths,
};
use std::{
    hash::{DefaultHasher, Hash, Hasher},
    io::{self, ErrorKind},
    os::{
        linux::net::SocketAddrExt,
        unix::{
            fs::MetadataExt,
            net::{SocketAddr, UnixDatagram},
        },
    },
};

fn bind(addr: &SocketAddr) -> io::Result<Option<UnixDatagram>> {
    match UnixDatagram::bind_addr(addr) {
        Ok(socket) => {
            socket.set_nonblocking(true)?;
            Ok(Some(socket))
        }
        Err(error) if error.kind() == ErrorKind::AddrInUse => {
            let second = UnixDatagram::unbound()?;
            second.set_nonblocking(true)?;
            second.send_to_addr(b"V", addr)?;
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

pub fn instance(runtime: Runtime) -> Result<Option<UnixDatagram>, Issue> {
    let uid = std::fs::metadata("/proc/self")
        .map_err(|_| Issue::Unavailable)?
        .uid();
    let mut id = DefaultHasher::new();
    Paths::user()?.folder.hash(&mut id);
    let app = match runtime {
        Runtime::Tauri => "tauri",
        Runtime::Native => "native",
        Runtime::Electron => return Err(Issue::Invalid),
    };
    let name = format!("neko-{app}-{uid}-{:016x}", id.finish());
    let addr = SocketAddr::from_abstract_name(name).map_err(|_| Issue::Unavailable)?;
    bind(&addr).map_err(|_| Issue::Unavailable)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn second_launch_only_signals_reopen_and_exiting_releases_the_name() {
        let addr =
            SocketAddr::from_abstract_name(format!("neko-test-{}", std::process::id())).unwrap();
        let first = bind(&addr).unwrap().unwrap();
        assert!(bind(&addr).unwrap().is_none());
        let mut buf = [0; 2];
        assert_eq!(first.recv(&mut buf).unwrap(), 1);
        assert_eq!(buf[0], b'V');
        drop(first);
        assert!(bind(&addr).unwrap().is_some());
    }
}
