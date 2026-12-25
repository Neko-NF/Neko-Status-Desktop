//! An isolated Shell integration check. This test creates one temporary
//! notification icon and no application, network, or profile session.
#![cfg(all(windows, target_arch = "x86_64"))]
#![deny(clippy::undocumented_unsafe_blocks)]

use neko_core::{
    desktop::Presentation,
    model::{Snapshot, Stage},
};
use std::{env, process};
use tray_icon::{
    Icon, TrayIcon, TrayIconBuilder,
    menu::{ContextMenu, Menu, MenuItem},
};
use windows_sys::{
    Win32::{
        Foundation::HWND,
        System::Threading::GetCurrentThreadId,
        UI::{
            Shell::{NIM_DELETE, NOTIFYICONDATAW, Shell_NotifyIconW},
            WindowsAndMessaging::{
                GetMenuState, GetShellWindow, GetWindowThreadProcessId, HMENU, MF_BYPOSITION,
                MF_DISABLED, MF_GRAYED, RegisterWindowMessageW, SendMessageW,
            },
        },
    },
    core::w,
};

type Check = Result<(), &'static str>;

fn hosted() -> bool {
    [
        ("GITHUB_ACTIONS", "true"),
        ("RUNNER_ENVIRONMENT", "github-hosted"),
        ("RUNNER_OS", "Windows"),
        ("RUNNER_ARCH", "X64"),
        ("NEKO_HOSTED_TRAY_CHECK", "1"),
    ]
    .into_iter()
    .all(|(key, expected)| env::var(key).as_deref() == Ok(expected))
}

fn owned(tray: &TrayIcon) -> Result<HWND, &'static str> {
    let hwnd = tray.window_handle();
    let mut pid = 0;
    // SAFETY: the live TrayIcon owns its window. The output points to a
    // local u32. Both ownership checks precede any operation on the HWND.
    let same_thread = unsafe {
        !hwnd.is_null() && GetWindowThreadProcessId(hwnd, &mut pid) == GetCurrentThreadId()
    };
    if !same_thread || pid != process::id() {
        return Err("OwnerMismatch");
    }
    Ok(hwnd)
}

fn remove_fixture(tray: &TrayIcon) -> Check {
    // tray-icon 0.27.0 has no public numeric uID. In this single-test
    // process the default builder consumes counter 1, Windows allocates 2,
    // then the next builder must consume 3. Check both bounds and the
    // audited crate version. Never search for IDs or touch another window.
    let pid = process::id();
    if tray.id().as_ref() != format!("{pid}-1")
        || TrayIconBuilder::new().id().as_ref() != format!("{pid}-3")
        || !include_str!("../../Cargo.lock")
            .replace("\r\n", "\n")
            .contains("name = \"tray-icon\"\nversion = \"0.27.0\"\n")
    {
        return Err("UnknownTrayIdentity");
    }
    let nid = NOTIFYICONDATAW {
        cbSize: size_of::<NOTIFYICONDATAW>() as u32,
        hWnd: owned(tray)?,
        uID: 2,
        // SAFETY: the remaining fields accept zeros. No GUID, image,
        // callback, or other optional data is passed for NIM_DELETE.
        ..unsafe { std::mem::zeroed() }
    };
    // SAFETY: the test icon is the only icon registered for this live
    // same-process HWND. The input struct remains valid for the call.
    if unsafe { Shell_NotifyIconW(NIM_DELETE, &nid) } == 0 {
        return Err("RemoveRejected");
    }
    if tray.set_tooltip(Some("Neko CI · missing")).is_ok() {
        return Err("MissingIconAccepted");
    }
    Ok(())
}

fn pause_state(menu: HMENU, pause: &MenuItem, expected: bool) -> Check {
    // SAFETY: the test owns this popup through the live TrayIcon. Pause
    // is the only item, at position zero. No menu is displayed or invoked.
    let flags = unsafe { GetMenuState(menu, 0, MF_BYPOSITION) };
    if flags == u32::MAX {
        return Err("MenuUnavailable");
    }
    let enabled = flags & (MF_DISABLED | MF_GRAYED) == 0;
    if enabled != expected || pause.is_enabled() != expected {
        return Err("PauseStateMismatch");
    }
    Ok(())
}

fn exercise() -> Check {
    if !hosted() {
        return Err("HostedOnly");
    }
    // SAFETY: check only for a Shell. Do not inspect its window contents,
    // send it window messages or enumerate notification area controls.
    if unsafe { GetShellWindow() }.is_null() {
        return Err("ShellUnavailable");
    }
    // SAFETY: this is a constant, nul-terminated UTF-16 message name.
    let created = unsafe { RegisterWindowMessageW(w!("TaskbarCreated")) };
    if created == 0 {
        return Err("MessageUnavailable");
    }
    let mut snapshot: Snapshot =
        serde_json::from_str(include_str!("../../../../tests/next/daily.json"))
            .map_err(|_| "InvalidFixture")?;
    snapshot.stage = Stage::Ready;
    let menu = Menu::new();
    let pause = MenuItem::with_id(
        "pause",
        "暂停分享",
        Presentation::from(&snapshot).active(),
        None,
    );
    menu.append(&pause).map_err(|_| "MenuUnavailable")?;
    let popup = menu.hpopupmenu() as HMENU;
    let icon = Icon::from_rgba([80, 119, 204, 255].repeat(16 * 16), 16, 16)
        .map_err(|_| "IconUnavailable")?;
    let tray = TrayIconBuilder::new()
        .with_menu(Box::new(menu))
        .with_menu_on_left_click(false)
        .with_icon(icon)
        .with_tooltip("Neko CI · ready")
        .build()
        .map_err(|_| "TrayBuildFailed")?;
    owned(&tray)?;
    // build() can succeed even when NIM_ADD failed. Always verify a
    // modification. A folded overflow area need not return an icon rect.
    tray.set_tooltip(Some("Neko CI · local"))
        .map_err(|_| "InitialModifyRejected")?;
    pause_state(popup, &pause, false)?;
    snapshot.stage = Stage::Confirmed;
    pause.set_enabled(Presentation::from(&snapshot).active());
    pause_state(popup, &pause, true)?;

    remove_fixture(&tray)?;
    let hwnd = owned(&tray)?;
    // SAFETY: synchronous dispatch to the fixture's own window on this
    // thread. No broadcast, payload pointers, or simulated mouse events.
    unsafe { SendMessageW(hwnd, created, 0, 0) };
    owned(&tray)?;
    tray.set_tooltip(Some("Neko CI · restored"))
        .map_err(|_| "RestoreModifyRejected")?;
    pause_state(popup, &pause, true)?;
    snapshot.stage = Stage::Paused;
    pause.set_enabled(Presentation::from(&snapshot).active());
    pause_state(popup, &pause, false)?;
    Ok(())
}

#[test]
#[ignore = "requires an explicitly opted-in disposable GitHub-hosted Windows x64 worker"]
fn hosted_tray_recovery() -> Check {
    let outcome = exercise();
    println!("\nNEKO_TRAY_CHECK={}", outcome.err().unwrap_or("Passed"));
    outcome
}
