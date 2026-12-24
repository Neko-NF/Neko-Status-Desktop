//! WebView2-specific policy. Shared session events live with the service.
use crate::window;
use tauri::{AppHandle, Manager, WebviewWindow, webview::PlatformWebview};
use webview2_com::{
    Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE,
        COREWEBVIEW2_PROCESS_FAILED_KIND_UNKNOWN_PROCESS_EXITED, ICoreWebView2Settings4,
    },
    ProcessFailedEventHandler,
};
use windows_core::Interface;
fn harden(web: PlatformWebview, app: AppHandle, label: String) -> windows_core::Result<()> {
    let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
        let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND_UNKNOWN_PROCESS_EXITED;
        if let Some(args) = args {
            // SAFETY: live COM event arguments and one writable enum value.
            let _ = unsafe { args.ProcessFailedKind(&mut kind) };
        }
        if matches!(
            kind,
            COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED
                | COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED
                | COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE
                | COREWEBVIEW2_PROCESS_FAILED_KIND_UNKNOWN_PROCESS_EXITED
        ) {
            window::failed(&app, label.clone());
        }
        Ok(())
    }));
    // SAFETY: with_webview runs in the controller's owning apartment.
    // COM interfaces are local and the handler retains no controller handle.
    // WebView2 releases it with this browser generation.
    unsafe {
        let browser = web.controller().CoreWebView2()?;
        let settings = browser.Settings()?;
        settings.SetAreDevToolsEnabled(false)?;
        settings.SetAreDefaultContextMenusEnabled(false)?;
        settings.SetAreDefaultScriptDialogsEnabled(false)?;
        settings.SetIsStatusBarEnabled(false)?;
        let credentials: ICoreWebView2Settings4 = settings.cast()?;
        credentials.SetIsPasswordAutosaveEnabled(false)?;
        credentials.SetIsGeneralAutofillEnabled(false)?;
        browser.add_ProcessFailed(&handler, &mut 0)?;
    }
    Ok(())
}

pub(crate) fn configure(view: &WebviewWindow) -> tauri::Result<()> {
    let app = view.app_handle().clone();
    let label = view.label().to_owned();
    view.with_webview(move |web| {
        if harden(web, app.clone(), label.clone()).is_err() {
            window::failed(&app, label);
        }
    })
}
