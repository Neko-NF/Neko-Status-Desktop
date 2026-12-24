//! Linux lab builds also run without a session bus. A private abstract
//! socket accepts exactly one signal: reveal the existing window. A second
//! process never forwards arguments, paths, or a command to the service.
use crate::{dispatch, window};
use neko_core::{model::Issue, service::Paths};
use std::{
    hash::{DefaultHasher, Hash, Hasher},
    io::{self, ErrorKind},
    os::{
        linux::net::SocketAddrExt,
        unix::{
            fs::{MetadataExt, PermissionsExt},
            net::{SocketAddr, UnixDatagram},
        },
    },
};
use tauri::{AppHandle, Manager, WebviewWindow};
use webkit2gtk::{
    CacheModel, CookieAcceptPolicy, CookieManagerExt, SettingsExt, WebContextExt, WebViewExt,
    WebsiteDataManagerExt,
};

// Tauri registers each WebKit URI scheme once per data directory, whereas
// wry's Linux incognito mode creates a new context for every window. Using
// both loses the IPC and asset handlers on the second window. Reuse one
// process-private context, with storage disabled and a disposable directory.
pub(crate) fn profile() -> Result<tempfile::TempDir, Issue> {
    tempfile::Builder::new()
        .prefix("neko-webview-")
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir()
        .map_err(|_| Issue::Storage)
}

pub(crate) struct Incoming(UnixDatagram);

fn bind(addr: &SocketAddr) -> io::Result<Option<Incoming>> {
    match UnixDatagram::bind_addr(addr) {
        Ok(socket) => {
            socket.set_nonblocking(true)?;
            Ok(Some(Incoming(socket)))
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

pub(crate) fn instance() -> Result<Option<Incoming>, Issue> {
    let uid = std::fs::metadata("/proc/self")
        .map_err(|_| Issue::Unavailable)?
        .uid();
    let mut id = DefaultHasher::new();
    Paths::user()?.folder.hash(&mut id);
    let name = format!("neko-tauri-{uid}-{:016x}", id.finish());
    let addr = SocketAddr::from_abstract_name(name).map_err(|_| Issue::Unavailable)?;
    bind(&addr).map_err(|_| Issue::Unavailable)
}

impl Incoming {
    pub(crate) fn listen(self, app: &AppHandle) -> Result<(), Issue> {
        let ui = app.clone();
        tauri::async_runtime::spawn(async move {
            let Ok(socket) = tokio::net::UnixDatagram::from_std(self.0) else {
                crate::quit(&ui, None);
                return;
            };
            let mut buf = [0; 2];
            while let Ok(size) = socket.recv(&mut buf).await {
                if &buf[..size] == b"V" {
                    dispatch(&ui, window::open);
                }
            }
            crate::quit(&ui, None);
        });
        Ok(())
    }
}

pub(crate) fn configure(view: &WebviewWindow) -> tauri::Result<()> {
    let app = view.app_handle().clone();
    let label = view.label().to_owned();
    view.with_webview(move |web| {
        let browser = web.inner();
        let (Some(context), Some(settings), Some(data)) = (
            browser.context(),
            browser.settings(),
            browser.website_data_manager(),
        ) else {
            window::failed(&app, label);
            return;
        };
        context.set_cache_model(CacheModel::DocumentViewer);
        data.set_persistent_credential_storage_enabled(false);
        if let Some(cookies) = data.cookie_manager() {
            cookies.set_accept_policy(CookieAcceptPolicy::Never);
        }
        settings.set_enable_html5_database(false);
        settings.set_enable_html5_local_storage(false);
        settings.set_enable_page_cache(false);
        settings.set_enable_developer_extras(false);
        settings.set_javascript_can_access_clipboard(false);
        settings.set_javascript_can_open_windows_automatically(false);
        settings.set_allow_file_access_from_file_urls(false);
        browser.connect_web_process_terminated(move |_, _| {
            window::failed(&app, label.clone());
        });
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn web_context_uses_a_private_directory_removed_on_drop() {
        let profile = profile().unwrap();
        let path = profile.path().to_owned();
        assert_eq!(path.metadata().unwrap().mode() & 0o777, 0o700);
        drop(profile);
        assert!(!path.exists());
    }

    #[test]
    fn second_launch_only_signals_reopen_and_exiting_releases_the_name() {
        let addr =
            SocketAddr::from_abstract_name(format!("neko-test-{}", std::process::id())).unwrap();
        let first = bind(&addr).unwrap().unwrap();
        assert!(bind(&addr).unwrap().is_none());
        let mut buf = [0; 2];
        assert_eq!(first.0.recv(&mut buf).unwrap(), 1);
        assert_eq!(buf[0], b'V');
        drop(first);
        assert!(bind(&addr).unwrap().is_some());
    }
}
