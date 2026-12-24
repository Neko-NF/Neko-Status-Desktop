//! Only local top-level documents in the current window may request a command.
//! No WebView plugin, file, shell or arbitrary event permissions are granted.
use crate::{Host, window};
use neko_core::{
    model::{Command, ExitSource, Issue, Place, Reply, Snapshot},
    service, validate,
};
use serde::Serialize;
use serde_json::Value;
use tauri::{Manager, State, Url, WebviewWindow, ipc::Channel};

#[derive(Serialize)]
#[serde(tag = "event")]
pub(crate) enum Notice {
    #[serde(rename = "neko-state")]
    State { payload: Box<Snapshot> },
    #[serde(rename = "neko-visibility")]
    Visibility { payload: bool, epoch: u64 },
}

pub(crate) fn local(url: &Url) -> bool {
    if cfg!(windows) {
        matches!(
            url.as_str(),
            "http://tauri.localhost/" | "http://tauri.localhost/index.html"
        )
    } else {
        matches!(
            url.as_str(),
            "tauri://localhost/" | "tauri://localhost/index.html"
        )
    }
}

fn trusted(view: &WebviewWindow, host: &Host) -> Result<(), Issue> {
    if view.url().is_ok_and(|url| local(&url))
        && host.view().matches(view.label())
        && !host.closing()
    {
        Ok(())
    } else {
        Err(Issue::Denied)
    }
}

fn when_hidden(command: &Command) -> bool {
    matches!(
        command,
        Command::Read {}
            | Command::Pause {}
            | Command::Cancel {}
            | Command::CancelPair { .. }
            | Command::Hide {}
            | Command::Exit {}
            | Command::Withdraw { .. }
            | Command::Forget { .. }
    )
}

pub(crate) fn admitted(
    state: &window::View,
    label: &str,
    epoch: Option<u64>,
    command: &Command,
) -> bool {
    state.matches(label)
        && (when_hidden(command) || (state.available() && epoch == Some(state.epoch)))
}

#[tauri::command]
pub(crate) async fn request(
    view: WebviewWindow,
    host: State<'_, Host>,
    command: Value,
    epoch: Option<u64>,
) -> Result<Reply, Issue> {
    trusted(&view, &host)?;
    let command = validate::parse(command)?;
    let exiting = matches!(command, Command::Exit {});
    let client = host.client();
    let pending = {
        let state = host.view();
        if !state.matches(view.label()) {
            return Err(Issue::Cancelled);
        }
        // Keep the visibility decision and bounded, non-blocking enqueue
        // atomic with respect to a native hide. Never await under this lock.
        if admitted(&state, view.label(), epoch, &command) {
            client.submit(command)
        } else {
            // The retained WebView still has a working transport. Respond
            // with a normal refusal so it never reports a lost connection.
            Err(if state.available() {
                Issue::Stale
            } else {
                Issue::Cancelled
            })
        }
    };
    if exiting {
        crate::watch_exit(view.app_handle());
    }
    let result = match pending {
        Ok(reply) => reply.await.map_err(|_| Issue::Cancelled),
        Err(issue) => Err(issue),
    };
    match result {
        Ok(reply) => Ok(Reply {
            state: host.for_window(reply.state),
            ..reply
        }),
        Err(issue) => {
            if exiting {
                client.quit(Some(ExitSource::WindowClose));
            }
            Ok(Reply {
                state: host.for_window((*client.latest()).clone()),
                issue: Some(issue),
                preview: None,
                migration: None,
            })
        }
    }
}

#[tauri::command]
pub(crate) async fn watch_view(
    view: WebviewWindow,
    host: State<'_, Host>,
    events: Channel<Notice>,
) -> Result<u64, Issue> {
    trusted(&view, &host)?;
    let (prior, epoch) = {
        let mut state = host.view();
        if !state.matches(view.label()) {
            return Err(Issue::Denied);
        }
        (state.channel.replace(events), state.epoch)
    };
    // The last handle sends an end notification. Never hold our lock then.
    drop(prior);
    Ok(epoch)
}

#[tauri::command]
pub(crate) async fn resume_view(
    view: WebviewWindow,
    host: State<'_, Host>,
) -> Result<Option<Place>, Issue> {
    trusted(&view, &host)?;
    Ok(host.view().place)
}

fn place(raw: Value) -> Result<Place, Issue> {
    if !raw.is_object() {
        return Err(Issue::Invalid);
    }
    let value: Place = serde_json::from_value(raw).map_err(|_| Issue::Invalid)?;
    (value.scroll <= 100_000)
        .then_some(value)
        .ok_or(Issue::Invalid)
}

#[tauri::command]
pub(crate) async fn remember_view(
    window: WebviewWindow,
    host: State<'_, Host>,
    view: Value,
) -> Result<(), Issue> {
    trusted(&window, &host)?;
    let saved = place(view)?;
    let mut state = host.view();
    if !state.matches(window.label()) {
        return Err(Issue::Denied);
    }
    state.place = Some(saved);
    Ok(())
}

#[tauri::command]
pub(crate) async fn interactive(view: WebviewWindow, host: State<'_, Host>) -> Result<(), Issue> {
    trusted(&view, &host)?;
    let ready = {
        let mut state = host.view();
        if state.channel.is_none() {
            return Err(Issue::Denied);
        }
        state.ready(view.label())
    };
    if ready {
        service::interactive(true);
        window::publish(&host, &host.client().latest());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use neko_core::model::Page;
    use serde_json::json;

    #[test]
    fn admits_only_a_packed_top_level_resource_without_parameters() {
        let origin = if cfg!(windows) {
            "http://tauri.localhost"
        } else {
            "tauri://localhost"
        };
        let allowed = |raw: &str| local(&Url::parse(raw).unwrap());
        for path in ["/", "/index.html"] {
            assert!(allowed(&format!("{origin}{path}")));
        }
        for path in [
            "/?mode=preview",
            "/#x",
            "/index.html?q=1",
            "/other",
            "/app.js",
            "/index%2ehtml",
        ] {
            assert!(!allowed(&format!("{origin}{path}")));
        }
        for raw in [
            "file:///index.html",
            "http://tauri.localhost.example/",
            "http://user@tauri.localhost/",
            "tauri://localhost:90/",
            "http://ipc.localhost/",
            "data:text/html,test",
            "about:blank",
        ] {
            assert!(!allowed(raw));
        }
    }

    #[test]
    fn restore_contains_no_draft_or_private_page() {
        assert_eq!(
            place(json!({"page":"history","scroll":100000})),
            Ok(Place {
                page: Page::History,
                scroll: 100000
            })
        );
        for raw in [
            json!({"page":"home","scroll":100001}),
            json!({"page":"pair","scroll":0}),
            json!({"page":"preferences","scroll":5,"draft":"placeholder"}),
            json!(["history", 42]),
        ] {
            assert_eq!(place(raw), Err(Issue::Invalid));
        }
    }

    #[test]
    fn visibility_keeps_the_shared_boolean_payload_and_carries_a_private_epoch() {
        let notice = Notice::Visibility {
            payload: false,
            epoch: 7,
        };
        assert_eq!(
            serde_json::to_value(notice).unwrap(),
            json!({ "event": "neko-visibility", "payload": false, "epoch": 7 })
        );
    }

    #[test]
    fn hidden_windows_can_reduce_but_never_expand_permissions() {
        assert!(when_hidden(&Command::Pause {}));
        assert!(when_hidden(&Command::Cancel {}));
        assert!(when_hidden(&Command::CancelPair { context: 3 }));
        assert!(when_hidden(&Command::Forget { context: 3 }));
        assert!(!when_hidden(&Command::AcceptPair { context: 3 }));
        let pair = validate::parse(json!({
            "kind":"pair", "method":"key", "user":"", "secret":"fixture",
            "endpoint":"https://example.invalid", "remember":false, "context":3,
        }))
        .unwrap();
        assert!(!when_hidden(&pair));
        assert!(!when_hidden(&Command::Download {}));
        assert!(!when_hidden(&Command::Startup { enabled: true }));
        assert!(!when_hidden(&Command::ReviewMigration { context: 2 }));
        assert!(!when_hidden(&Command::Migrate {
            apply: true,
            review_id: "120ab000-0000-4444-8a00-000000000000".to_string(),
            context: 2,
        }));
        assert!(!when_hidden(&Command::Start {
            scope: Default::default(),
            minutes: 30,
            context: 1
        }));
    }
}
