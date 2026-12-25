//! End-to-end boundary tests: a real actor thread, temporary files, a real
//! TCP listener, no production route, platform capture or opening a desktop.
use super::*;
use serde_json::json;
use std::{fs, path::Path, sync::OnceLock};
use tempfile::tempdir;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    time::{sleep, timeout},
};
use zeroize::Zeroizing;

const OK: &str = r#"{"success":true,"valid":true,"fingerprintMatch":true}"#;
const BUDGET: Duration = Duration::from_secs(5);

// All real actors share the same OS report claim even inside this test
// executable. Keep these fixtures mutually exclusive without serializing
// the rest of the core test suite.
static HOST: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn service(folder: &Path, notify: impl Fn(Event) + Send + 'static) -> Service {
    Service::start_at(
        Runtime::Tauri,
        Paths {
            folder: folder.to_owned(),
            legacy: vec![],
        },
        notify,
    )
    .unwrap()
}

async fn receive(listener: &TcpListener, route: &str) -> (TcpStream, Vec<u8>) {
    let (mut stream, remote) = timeout(BUDGET, listener.accept())
        .await
        .expect("client did not send")
        .unwrap();
    assert!(remote.ip().is_loopback());
    let mut reader = BufReader::new(&mut stream);
    let mut line = String::new();
    reader.read_line(&mut line).await.unwrap();
    assert!(line.starts_with(route), "unexpected route");
    let mut len = 0;
    loop {
        line.clear();
        let bytes = reader.read_line(&mut line).await.unwrap();
        assert_ne!(bytes, 0);
        if line == "\r\n" {
            break;
        }
        if let Some(n) = line.to_ascii_lowercase().strip_prefix("content-length: ") {
            len = n.trim().parse().unwrap();
        }
    }
    assert!(len < 32 * 1024);
    let mut body = vec![0; len];
    reader.read_exact(&mut body).await.unwrap();
    (stream, body)
}

async fn confirm(mut stream: TcpStream, body: &str) {
    let text = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(text.as_bytes()).await;
}

async fn check(listener: &TcpListener) {
    let (stream, body) = receive(listener, "GET /api/device/validate?fingerprint=").await;
    assert!(body.is_empty());
    confirm(stream, OK).await;
}

async fn status(client: &Client, wanted: Stage) -> Arc<Snapshot> {
    let mut watcher = client.state.clone();
    timeout(BUDGET, async {
        loop {
            let now = watcher.borrow_and_update().clone();
            if now.stage == wanted {
                return now;
            }
            watcher.changed().await.unwrap();
        }
    })
    .await
    .expect("unexpected stage")
}

async fn run(client: &Client, command: Command) -> Reply {
    let reply = timeout(BUDGET, client.request(command))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply.issue, None);
    reply
}

fn pair(client: &Client, listener: &TcpListener) -> Command {
    pair_at(
        client.latest().context,
        format!("http://{}", listener.local_addr().unwrap()),
    )
}

fn pair_at(context: u64, endpoint: String) -> Command {
    Command::Pair(PairCommand {
        endpoint,
        method: Method::Key,
        user: String::new(),
        secret: Zeroizing::new("fixture-key-never-display".into()),
        remember: false,
        context,
    })
}

async fn verified(client: &Client, listener: &TcpListener) -> u64 {
    let prior = client.latest();
    let pending = client.submit(pair(client, listener)).unwrap();
    check(listener).await;
    let verified = timeout(BUDGET, pending).await.unwrap().unwrap();
    assert_eq!(verified.issue, None);
    assert!(verified.state.connecting && !verified.state.paired && !verified.state.saved);
    assert_eq!(verified.state.context, prior.context);
    assert_eq!(verified.state.endpoint, prior.endpoint);
    assert!(
        !serde_json::to_string(&verified)
            .unwrap()
            .contains("fixture-key")
    );
    prior.context
}

async fn accepted(client: &Client, listener: &TcpListener) -> Reply {
    let context = verified(client, listener).await;
    let paired = run(client, Command::AcceptPair { context }).await;
    assert_eq!(paired.state.context, context + 1);
    assert!(!paired.state.connecting && paired.state.paired);
    paired
}

async fn refused(client: &Client, command: Command, issue: Issue) -> Reply {
    let reply = timeout(BUDGET, client.request(command))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply.issue, Some(issue));
    reply
}

async fn silent(listener: &TcpListener) {
    assert!(
        timeout(Duration::from_millis(70), listener.accept())
            .await
            .is_err()
    );
}

fn start(client: &Client) -> Command {
    Command::Start {
        minutes: 15,
        scope: Scope {
            excluded: client.latest().scope.excluded.clone(),
            ..Scope::default()
        },
        context: client.latest().context,
    }
}

#[tokio::test]
async fn session_monitor_failure_is_visible_and_latched_until_restart() {
    let _guard = HOST.lock().await;
    let dir = tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    for runtime in [Runtime::Tauri, Runtime::Native] {
        let (tx, mut events) = mpsc::unbounded_channel();
        let service = Service::start_at(
            runtime,
            Paths {
                folder: dir.path().to_owned(),
                legacy: vec![],
            },
            move |event| {
                let _ = tx.send(event);
            },
        )
        .unwrap();
        let c = &service.client;
        let normal = serde_json::to_value(&*c.latest()).unwrap();
        assert!(normal.get("sessionMonitorUnavailable").is_none());
        let old: Snapshot = serde_json::from_value(normal).unwrap();
        assert!(!old.session_monitor_unavailable);

        c.no_session_monitor();
        let blocked = refused(c, pair(c, &listener), Issue::SessionMonitor).await;
        assert!(blocked.state.session_monitor_unavailable);
        assert!(!blocked.state.connecting && !blocked.state.paired);
        let wire = serde_json::to_value(blocked).unwrap();
        assert_eq!(wire["issue"], "sessionMonitor");
        assert_eq!(wire["state"]["sessionMonitorUnavailable"], true);
        // In particular, a startup registration failure must not emit Hide.
        let event = timeout(BUDGET, events.recv()).await.unwrap().unwrap();
        assert!(matches!(event, Event::Changed(s) if s.session_monitor_unavailable));
        c.suspend(true);
        c.suspend(false);
        c.lock(false);
        let state = run(c, Command::Read {}).await.state;
        assert!(state.session_monitor_unavailable && !state.stage.active());
        let context = state.context;
        for command in [
            pair(c, &listener),
            Command::AcceptPair { context },
            start(c),
            Command::Retry {},
            Command::Startup { enabled: true },
            Command::CheckUpdate {},
            Command::Download {},
            Command::Install {},
            Command::Rollback {},
            Command::Settings {
                prefs: state.prefs,
                context,
            },
            Command::Rules {
                excluded: vec![],
                context,
            },
        ] {
            let denied = refused(c, command, Issue::SessionMonitor).await;
            assert!(denied.state.session_monitor_unavailable);
            assert_eq!(denied.state.context, context);
        }
        let preview = run(
            c,
            Command::Preview {
                scope: Scope::default(),
                example: Example::Regular,
            },
        )
        .await;
        assert!(preview.preview.is_some());
        for command in [Command::Recheck {}, Command::Cancel {}, Command::Pause {}] {
            assert!(run(c, command).await.state.session_monitor_unavailable);
        }
        assert!(!dir.path().join("profile.v1.json").exists());
        service.close(Some(ExitSource::WindowClose));
        silent(&listener).await;
    }
}

#[tokio::test]
async fn session_monitor_failure_discards_a_verified_key_without_writing_it() {
    let _guard = HOST.lock().await;
    let dir = tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let service = service(dir.path(), |_| {});
    let c = &service.client;
    let context = verified(c, &listener).await;
    c.no_session_monitor();
    let state = run(c, Command::Read {}).await.state;
    assert!(state.session_monitor_unavailable && !state.connecting && !state.paired);
    assert_eq!(state.context, context + 1);
    refused(c, Command::AcceptPair { context }, Issue::Stale).await;
    assert!(!dir.path().join("profile.v1.json").exists());
    service.close(Some(ExitSource::Tray));
    silent(&listener).await;
}

#[tokio::test]
async fn session_monitor_failure_coalesced_with_quit_never_sends_a_lifecycle() {
    let _guard = HOST.lock().await;
    let dir = tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let handle = Arc::new(OnceLock::<Client>::new());
    let owner = handle.clone();
    let service = service(dir.path(), move |event| {
        if matches!(event, Event::Changed(ref s) if s.stage == Stage::Queued) {
            // Same actor turn, before the first preflight can run.
            let c = owner.get().unwrap();
            c.no_session_monitor();
            c.quit(Some(ExitSource::Tray));
        }
    });
    let c = service.client.clone();
    assert!(handle.set(c.clone()).is_ok());
    accepted(&c, &listener).await;
    run(&c, start(&c)).await;
    service.close(None);
    assert!(c.latest().session_monitor_unavailable && !c.latest().stage.active());
    silent(&listener).await;
}

#[tokio::test]
async fn session_monitor_failure_stops_a_pending_report_and_keeps_revocation_available() {
    let _guard = HOST.lock().await;
    let dir = tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let service = service(dir.path(), |_| {});
    let c = &service.client;
    accepted(c, &listener).await;
    run(c, start(c)).await;
    check(&listener).await;
    let (pending, _) = receive(&listener, "POST /api/v2/status/report ").await;
    c.no_session_monitor();
    c.lock(false);
    let paused = status(c, Stage::Paused).await;
    assert!(paused.session_monitor_unavailable && paused.paired);
    assert!(paused.until.is_none() && paused.next_at.is_none());
    assert_eq!(paused.receipts[0].outcome, Outcome::Unknown);
    drop(pending);
    refused(c, start(c), Issue::SessionMonitor).await;
    let withdrawn = run(
        c,
        Command::Withdraw {
            item: Item::All,
            context: paused.context,
        },
    )
    .await;
    let forgotten = run(
        c,
        Command::Forget {
            context: withdrawn.state.context,
        },
    )
    .await;
    assert!(forgotten.state.session_monitor_unavailable && !forgotten.state.paired);
    service.close(Some(ExitSource::Tray));
    silent(&listener).await;
}

#[tokio::test]
async fn client_and_owner_survive_slow_or_cancelled_io_then_stop_exactly_once() {
    let _guard = HOST.lock().await;
    let dir = tempdir().unwrap();
    let folder = dir.path().join("next");
    let original = dir.path().join("test-only.json");
    let before = br#"{"privacyRules":["Notes.exe"],"themeMode":"dark","enableScreenshot":true}"#;
    std::fs::write(&original, before).unwrap();
    let paths = || Paths {
        folder: folder.clone(),
        legacy: vec![original.clone()],
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (tx, mut events) = mpsc::unbounded_channel();
    let service = Service::start_at(Runtime::Native, paths(), move |event| {
        if !matches!(event, Event::Changed(_)) {
            let _ = tx.send(event);
        }
    })
    .unwrap();
    let c = service.client.clone();
    assert_eq!(c.latest().stage, Stage::Local);
    assert_eq!(c.latest().legacy, Legacy::Available);
    assert_eq!(c.latest().samples.len(), 1);
    assert!(matches!(
        Service::start_at(Runtime::Tauri, paths(), |_| {}),
        Err(Issue::Busy)
    ));
    let context = c.latest().context;
    let review = run(&c, Command::ReviewMigration { context })
        .await
        .migration
        .unwrap();
    assert!(matches!(review.source, MigrationSource::Primary));
    assert_eq!(review.theme, Theme::Dark);
    assert_eq!(review.added, ["Notes.exe"]);
    assert_eq!(review.prior_features, [PriorFeature::Screen]);
    assert!(!folder.join("profile.v1.json").exists());
    let snapshot = serde_json::to_string(&*c.latest()).unwrap();
    assert!(!snapshot.contains(&review.review_id) && !snapshot.contains("Notes.exe"));
    fs::write(&original, br#"{"privacyRules":[],"themeMode":"dark"}"#).unwrap();
    refused(
        &c,
        Command::Migrate {
            apply: true,
            review_id: review.review_id,
            context,
        },
        Issue::Stale,
    )
    .await;
    assert!(!folder.join("profile.v1.json").exists());
    fs::write(&original, before).unwrap();
    let review = run(&c, Command::ReviewMigration { context })
        .await
        .migration
        .unwrap();
    let approve_import = || Command::Migrate {
        apply: true,
        review_id: review.review_id.clone(),
        context,
    };
    let loaded = run(&c, approve_import()).await;
    refused(&c, approve_import(), Issue::Stale).await;
    assert!(loaded.migration.is_none());
    assert_eq!(loaded.state.scope.excluded, ["Notes.exe"]);
    assert_eq!(loaded.state.prefs.theme, Theme::Dark);
    assert!(!loaded.state.scope.screen && !loaded.state.paired);
    let preview = run(
        &c,
        Command::Preview {
            scope: Scope {
                title: true,
                screen: true,
                excluded: vec!["Notes.exe".into()],
            },
            example: Example::Private,
        },
    )
    .await;
    assert_eq!(preview.preview.unwrap().screen, Frame::Excluded);
    assert!(
        timeout(Duration::from_millis(65), listener.accept())
            .await
            .is_err()
    );
    assert_ne!(c.latest().context, 0);
    let stale = c.request(Command::Forget { context: 0 }).await.unwrap();
    assert_eq!(stale.issue, Some(Issue::Stale));
    assert!(matches!(
        c.submit(Command::Rules {
            context: c.latest().context,
            excluded: vec!["*".into()]
        }),
        Err(Issue::Invalid)
    ));

    let pair_one = c.submit(pair(&c, &listener)).unwrap();
    let (first, _) = receive(&listener, "GET /api/device/validate?fingerprint=").await;
    assert!(c.latest().connecting);
    run(&c, Command::Hide {}).await;
    assert!(matches!(events.try_recv(), Ok(Event::Hide)));
    assert_eq!(pair_one.await.unwrap().issue, Some(Issue::Cancelled));
    confirm(first, OK).await;
    assert!(!run(&c, Command::Read {}).await.state.paired);

    let paired = accepted(&c, &listener).await;
    assert_eq!(paired.issue, None);
    assert_eq!(paired.state.stage, Stage::Ready);
    assert!(!paired.state.saved);
    assert!(
        !serde_json::to_string(&paired)
            .unwrap()
            .contains("fixture-key")
    );
    assert!(
        !std::fs::read_to_string(folder.join("profile.v1.json"))
            .unwrap()
            .contains("fixture-key")
    );

    // A preflight that completes after Pause cannot trigger a status POST.
    run(&c, start(&c)).await;
    let (flight, _) = receive(&listener, "GET /api/device/validate?fingerprint=").await;
    run(&c, Command::Pause {}).await;
    confirm(flight, OK).await;
    assert_eq!(c.latest().stage, Stage::Paused);
    assert!(c.latest().receipts.is_empty());

    // Lost response, not a permission failure. Retry records a different item.
    run(&c, start(&c)).await;
    check(&listener).await;
    let (drop_me, body) = receive(&listener, "POST /api/v2/status/report ").await;
    let body = String::from_utf8(body).unwrap();
    assert!(body.contains("隐身模式") && !body.contains("screenshot"));
    drop(drop_me);
    let waiting = status(&c, Stage::Waiting).await;
    assert_eq!(waiting.receipts[0].outcome, Outcome::Unknown);
    run(&c, Command::Retry {}).await;
    check(&listener).await;
    let (stream, _) = receive(&listener, "POST /api/v2/status/report ").await;
    confirm(stream, OK).await;
    let delivered = status(&c, Stage::Confirmed).await;
    assert_eq!(delivered.receipts.len(), 2);
    assert_eq!(delivered.receipts[1].outcome, Outcome::Unknown);
    assert_eq!(delivered.receipts[0].outcome, Outcome::Confirmed);
    assert_eq!(delivered.receipts[0].image_result, ImageResult::None);
    assert!(delivered.last_ack.is_some());
    run(
        &c,
        Command::Withdraw {
            item: Item::All,
            context: c.latest().context,
        },
    )
    .await;

    // Drop a pending POST on a lock; an old success cannot rewrite its receipt.
    run(&c, start(&c)).await;
    check(&listener).await;
    let (waiting, _) = receive(&listener, "POST /api/v2/status/report ").await;
    c.lock(true);
    let state = status(&c, Stage::Queued).await;
    assert!(matches!(events.try_recv(), Ok(Event::Hide)));
    assert_eq!(state.receipts[0].outcome, Outcome::Unknown);
    confirm(waiting, OK).await;
    c.lock(false);
    c.suspend(true);
    run(&c, Command::Read {}).await;
    assert!(matches!(events.try_recv(), Ok(Event::Hide)));
    let count = c.latest().samples.len();
    c.suspend(false);
    timeout(BUDGET, async {
        while c.latest().samples.len() == count {
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(c.latest().samples.last().unwrap().cpu, None);
    assert_eq!(c.latest().receipts[0].outcome, Outcome::Unknown);
    let forget = run(
        &c,
        Command::Forget {
            context: c.latest().context,
        },
    )
    .await;
    assert_eq!(forget.state.stage, Stage::Local);
    assert!(forget.state.receipts.is_empty() && !forget.state.paired);
    accepted(&c, &listener).await;
    run(&c, start(&c)).await;
    check(&listener).await;
    let (stream, _) = receive(&listener, "POST /api/v2/status/report ").await;
    confirm(stream, OK).await;
    status(&c, Stage::Confirmed).await;
    c.quit(Some(ExitSource::Tray));
    c.quit(Some(ExitSource::WindowClose));
    let (stream, body) = receive(&listener, "POST /api/v2/status/lifecycle ").await;
    let envelope: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(envelope["source"], "tray");
    confirm(
        stream,
        &json!({"success":true,"eventId":envelope["eventId"]}).to_string(),
    )
    .await;
    assert!(matches!(
        timeout(BUDGET, events.recv()).await.unwrap(),
        Some(Event::Stopped)
    ));
    service.close(None);
    assert!(matches!(c.submit(Command::Read {}), Err(Issue::Cancelled)));
    assert_eq!(std::fs::read(&original).unwrap(), before);
    let restarted = Service::start_at(Runtime::Tauri, paths(), |_| {}).unwrap();
    assert_eq!(restarted.client.latest().stage, Stage::Local);
    assert_eq!(restarted.client.latest().runtime, Runtime::Tauri);
    assert_eq!(restarted.client.latest().prefs.theme, Theme::Dark);
    restarted.close(None);
    assert!(
        timeout(Duration::from_millis(100), listener.accept())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn a_takeover_after_a_post_stops_without_retrying_or_claiming_refusal() {
    let _guard = HOST.lock().await;
    let dir = tempdir().unwrap();
    let owner = service(dir.path(), |_| {});
    let c = &owner.client;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    accepted(c, &listener).await;
    run(c, start(c)).await;
    check(&listener).await;
    let (reply, _) = receive(&listener, "POST /api/v2/status/report ").await;
    confirm(reply, OK).await;
    let previous = status(c, Stage::Confirmed).await;
    assert!(previous.last_ack.is_some());
    run(c, Command::Pause {}).await;
    run(c, start(c)).await;
    check(&listener).await;
    let (reply, _) = receive(&listener, "POST /api/v2/status/report ").await;
    confirm(reply, r#"{"success":true,"takeover":{"occurred":true}}"#).await;
    let halted = status(c, Stage::Denied).await;
    assert_eq!(halted.last_ack, previous.last_ack);
    assert!(halted.prior_ack && !halted.before_report);
    assert_eq!(halted.receipts[0].outcome, Outcome::Unknown);
    assert_eq!(halted.receipts[0].acknowledged_at, None);
    assert_eq!(halted.receipts[1].outcome, Outcome::Confirmed);
    assert_eq!(halted.issue, Some(Issue::Denied));
    assert_eq!(halted.next_at, None);
    assert_eq!(halted.until, None);
    refused(c, Command::Retry {}, Issue::Busy).await;
    refused(c, start(c), Issue::Denied).await;
    silent(&listener).await;
    owner.close(None);
}

#[test]
fn saturation_reserves_stop_commands_and_keeps_send_order() {
    let (inbox, mut rx) = mpsc::channel(40);
    let (control, signals) = watch::channel(Control::default());
    let local = crate::session::Session::new(
        Runtime::Native,
        "Fixture".into(),
        false,
        Ok(false),
        Previous::Clear,
        crate::store::Readout {
            profile: crate::store::Profile::default(),
            legacy: Legacy::None,
            prior_features: vec![],
            locked: false,
            warning: false,
            storage_blocked: false,
        },
    );
    let (_, state) = watch::channel(Arc::new(local.state));
    let c = Client {
        inbox,
        control,
        state,
    };
    for _ in 0..31 {
        drop(c.submit(Command::Read {}).unwrap());
    }
    drop(c.submit(start(&c)).unwrap());
    assert!(matches!(c.submit(Command::Read {}), Err(Issue::Busy)));
    drop(c.submit(Command::Pause {}).unwrap());
    drop(c.submit(Command::CancelPair { context: 0 }).unwrap());
    for _ in 0..31 {
        assert!(matches!(rx.try_recv().unwrap().command, Command::Read {}));
    }
    assert!(matches!(
        rx.try_recv().unwrap().command,
        Command::Start { .. }
    ));
    assert!(matches!(rx.try_recv().unwrap().command, Command::Pause {}));
    assert!(matches!(
        rx.try_recv().unwrap().command,
        Command::CancelPair { .. }
    ));
    c.suspend(true);
    c.suspend(false);
    assert_eq!(signals.borrow().resumes, 1);
    for _ in 0..40 {
        drop(c.submit(Command::Cancel {}).unwrap());
    }
    c.quit(None);
    assert!(signals.borrow().quitting);
}

#[tokio::test]
async fn a_full_queue_cannot_preserve_a_draft_across_a_system_interrupt() {
    let _guard = HOST.lock().await;
    for sleep in [false, true] {
        let dir = tempdir().unwrap();
        let owner = Arc::new(OnceLock::<Client>::new());
        let handle = owner.clone();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let service = service(dir.path(), move |event| match event {
            Event::Changed(s) if s.revision == 1 => {
                let c = handle.get().unwrap();
                for _ in 0..40 {
                    drop(c.submit(Command::Cancel {}).unwrap());
                }
                assert!(matches!(c.submit(Command::Hide {}), Err(Issue::Busy)));
                if sleep {
                    c.suspend(true);
                    c.suspend(false);
                } else {
                    c.lock(true);
                    c.lock(false);
                }
            }
            Event::Hide => {
                let _ = tx.send(());
            }
            _ => {}
        });
        assert!(owner.set(service.client.clone()).is_ok());
        run(&service.client, Command::Recheck {}).await;
        assert_eq!(timeout(BUDGET, rx.recv()).await.unwrap(), Some(()));
        service.close(None);
    }
}

#[tokio::test]
async fn unreadable_startup_never_sends_credentials_until_a_fresh_session() {
    let _guard = HOST.lock().await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    for (name, bytes) in [
        ("profile.v1.json", None),
        ("profile.v1.json", Some(vec![0xff, 0xfe, 0])),
        ("profile.v1.json", Some(vec![b'x'; 128 * 1024 + 1])),
        (
            "profile.v1.json.bak",
            Some(br#"{"version":2,"extra":"unreadable-fixture"}"#.to_vec()),
        ),
    ] {
        let dir = tempdir().unwrap();
        let file = dir.path().join(name);
        if let Some(data) = &bytes {
            fs::write(&file, data).unwrap();
        } else {
            fs::create_dir(&file).unwrap();
        }
        let owner = service(dir.path(), |_| {});
        let c = &owner.client;
        let before = c.latest();
        assert!(before.storage_warning && before.storage_blocked && !before.locked_credential);
        assert_eq!(before.endpoint, DEFAULT_ENDPOINT);
        for method in [Method::Login, Method::Key] {
            for remember in [false, true] {
                let context = c.latest().context;
                let command = Command::Pair(PairCommand {
                    context,
                    method,
                    remember,
                    user: if method == Method::Login {
                        "test-user".into()
                    } else {
                        String::new()
                    },
                    secret: Zeroizing::new("synthetic-secret".into()),
                    endpoint: format!("http://{}", listener.local_addr().unwrap()),
                });
                let reply = tokio::select! {
                    reply = refused(c, command, Issue::Storage) => reply,
                    _ = listener.accept() => panic!("unexpected pairing connection"),
                };
                assert_eq!(reply.state.context, context + 1);
                assert!(
                    reply.state.storage_blocked && !reply.state.connecting && !reply.state.paired
                );
                assert_eq!(reply.state.endpoint, before.endpoint);
                let wire = serde_json::to_string(&reply).unwrap();
                for text in [
                    "unreadable-fixture",
                    "synthetic-secret",
                    "test-user",
                    "127.0.0.1",
                ] {
                    assert!(!wire.contains(text));
                }
                refused(c, Command::AcceptPair { context }, Issue::Stale).await;
            }
        }
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        if let Some(data) = bytes {
            assert_eq!(fs::read(&file).unwrap(), data);
        } else {
            assert_eq!(fs::read_dir(&file).unwrap().count(), 0);
        }
        fs::rename(&file, dir.path().join("preserved")).unwrap();
        refused(c, pair(c, &listener), Issue::Storage).await;
        owner.close(None);
        silent(&listener).await;
        let fresh = service(dir.path(), |_| {});
        assert!(!fresh.client.latest().storage_blocked);
        assert_eq!(
            accepted(&fresh.client, &listener).await.state.stage,
            Stage::Ready
        );
        fresh.close(None);
    }
}

#[tokio::test]
async fn check_both_copies_before_verifying_and_accepting_without_latching_temporary_failures() {
    let _guard = HOST.lock().await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    for name in ["profile.v1.json", "profile.v1.json.bak"] {
        let dir = tempdir().unwrap();
        let file = dir.path().join(name);
        let owner = service(dir.path(), |_| {});
        let c = &owner.client;
        fs::create_dir(&file).unwrap();
        let first = refused(c, pair(c, &listener), Issue::Storage).await;
        assert!(first.state.storage_warning && !first.state.storage_blocked);
        silent(&listener).await;
        fs::remove_dir(&file).unwrap();
        let context = verified(c, &listener).await;
        fs::create_dir(&file).unwrap();
        let late = refused(c, Command::AcceptPair { context }, Issue::Storage).await;
        assert!(!late.state.storage_blocked && !late.state.connecting && !late.state.paired);
        fs::remove_dir(&file).unwrap();
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
        let retry = accepted(c, &listener).await.state;
        assert!(retry.paired && !retry.storage_blocked && !retry.storage_warning);
        owner.close(None);
    }
}

#[tokio::test]
async fn readable_recovery_allows_pairing_but_incomplete_migration_denies_start() {
    let _guard = HOST.lock().await;
    let dir = tempdir().unwrap();
    let file = dir.path().join("profile.v1.json");
    let store = crate::store::Store::new(dir.path().to_owned(), vec![]);
    let profile = crate::store::Profile {
        excluded: vec!["Private.exe".to_owned()],
        ..Default::default()
    };
    store.write(&profile).unwrap();
    store.write(&profile).unwrap();
    fs::write(&file, "{").unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let owner = service(dir.path(), |_| {});
    let c = &owner.client;
    assert!(c.latest().storage_warning && !c.latest().storage_blocked);
    let paired = accepted(c, &listener).await.state;
    assert!(paired.paired && !paired.storage_warning);
    assert_eq!(paired.scope.excluded, profile.excluded);

    let context = c.latest().context;
    let review_id = run(c, Command::ReviewMigration { context })
        .await
        .migration
        .unwrap()
        .review_id;
    let saved = dir.path().join("preserved");
    let original = fs::read(&file).unwrap();
    fs::rename(&file, &saved).unwrap();
    fs::create_dir(&file).unwrap();
    let migration = refused(
        c,
        Command::Migrate {
            apply: false,
            review_id,
            context,
        },
        Issue::Storage,
    )
    .await;
    assert!(migration.state.storage_blocked && migration.state.storage_warning);
    fs::remove_dir(&file).unwrap();
    fs::rename(&saved, &file).unwrap();
    let blocked = refused(c, start(c), Issue::Storage).await;
    assert_eq!(blocked.state.stage, Stage::Ready);
    let forgotten = refused(
        c,
        Command::Forget {
            context: blocked.state.context,
        },
        Issue::Storage,
    )
    .await;
    assert!(!forgotten.state.paired && forgotten.state.storage_blocked);
    owner.close(None);
    silent(&listener).await;
    assert_eq!(fs::read(file).unwrap(), original);
}

#[tokio::test]
async fn successful_verification_stays_private_until_one_visible_confirmation() {
    let _guard = HOST.lock().await;
    let dir = tempdir().unwrap();
    let folder = dir.path().join("next");
    let owner = service(&folder, |_| {});
    let c = &owner.client;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let late_pair = pair(c, &listener);
    refused(c, Command::AcceptPair { context: 0 }, Issue::Busy).await;
    let cancelled = run(c, Command::CancelPair { context: 0 }).await;
    assert_eq!(cancelled.state.context, 1);
    refused(c, late_pair, Issue::Stale).await;
    silent(&listener).await;

    let attempt = c.submit(pair(c, &listener)).unwrap();
    let (stream, _) = receive(&listener, "GET /api/device/validate?").await;
    refused(c, Command::AcceptPair { context: 1 }, Issue::Busy).await;
    confirm(stream, r#"{"success":true,"valid":false}"#).await;
    let rejected = attempt.await.unwrap();
    assert_eq!(rejected.issue, Some(Issue::Denied));
    assert_eq!(rejected.state.context, 2);
    assert!(!rejected.state.connecting && !rejected.state.paired);

    let context = verified(c, &listener).await;
    refused(
        c,
        Command::CancelPair {
            context: context - 1,
        },
        Issue::Stale,
    )
    .await;
    refused(
        c,
        Command::AcceptPair {
            context: context - 1,
        },
        Issue::Stale,
    )
    .await;
    refused(c, pair(c, &listener), Issue::Busy).await;
    refused(
        c,
        Command::Rules {
            excluded: vec![],
            context,
        },
        Issue::Busy,
    )
    .await;
    refused(
        c,
        Command::Settings {
            prefs: Preferences::default(),
            context,
        },
        Issue::Busy,
    )
    .await;
    refused(c, Command::ReviewMigration { context }, Issue::Busy).await;
    refused(
        c,
        Command::Migrate {
            apply: false,
            context,
            review_id: "120ab000-0000-4444-8a00-000000000000".into(),
        },
        Issue::Busy,
    )
    .await;
    assert!(c.latest().connecting && !folder.exists());
    let cancelled = run(c, Command::CancelPair { context }).await;
    assert_eq!(cancelled.state.context, context + 1);
    assert!(!cancelled.state.connecting && !cancelled.state.paired);
    refused(c, Command::AcceptPair { context }, Issue::Stale).await;

    for rollback in [Command::Cancel {}, Command::Hide {}, Command::Pause {}] {
        let context = verified(c, &listener).await;
        let state = run(c, rollback).await.state;
        assert_eq!(state.context, context + 1);
        assert!(!state.connecting && !state.paired && !folder.exists());
        refused(c, Command::AcceptPair { context }, Issue::Stale).await;
    }
    for sleep in [false, true] {
        let context = verified(c, &listener).await;
        if sleep {
            c.suspend(true);
        } else {
            c.lock(true);
        }
        let blocked = run(c, Command::Read {}).await.state;
        assert!(!blocked.paired && !blocked.connecting && !folder.exists());
        assert_eq!(blocked.context, context + 1);
        refused(c, Command::AcceptPair { context }, Issue::Stale).await;
        refused(c, pair(c, &listener), Issue::Cancelled).await;
        if sleep {
            c.suspend(false);
        } else {
            c.lock(false);
        }
        run(c, Command::Read {}).await;
    }

    // A failed write consumes the confirmation. A fresh verification can
    // reuse the same form only with the returned generation.
    let context = verified(c, &listener).await;
    std::fs::write(&folder, b"not a directory").unwrap();
    let failed = refused(c, Command::AcceptPair { context }, Issue::Storage).await;
    assert_eq!(failed.state.context, context + 1);
    assert!(failed.state.storage_warning && !failed.state.connecting && !failed.state.paired);
    refused(c, Command::AcceptPair { context }, Issue::Stale).await;
    std::fs::rename(&folder, dir.path().join("blocker")).unwrap();
    let accepted = accepted(c, &listener).await.state;
    assert!(!accepted.storage_warning && accepted.paired && !accepted.connecting);
    assert_eq!(accepted.context, failed.state.context + 1);
    assert!(folder.join("profile.v1.json").is_file());
    refused(
        c,
        Command::AcceptPair {
            context: failed.state.context,
        },
        Issue::Stale,
    )
    .await;
    refused(
        c,
        Command::AcceptPair {
            context: accepted.context,
        },
        Issue::Busy,
    )
    .await;
    run(
        c,
        Command::CancelPair {
            context: accepted.context,
        },
    )
    .await;
    assert_eq!(c.latest().context, accepted.context);
    assert!(c.latest().paired);
    silent(&listener).await;
    owner.close(None);
}

#[tokio::test]
async fn a_pause_before_start_fences_the_delayed_grant_and_preserves_denial() {
    let _guard = HOST.lock().await;
    let dir = tempdir().unwrap();
    let owner = service(dir.path(), |_| {});
    let c = &owner.client;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let paired = accepted(c, &listener).await;
    let delayed = start(c);
    let stopped = run(c, Command::Pause {}).await.state;
    assert_eq!(stopped.stage, Stage::Paused);
    assert_eq!(stopped.context, paired.state.context + 1);
    refused(c, delayed, Issue::Stale).await;
    silent(&listener).await;
    run(c, start(c)).await;
    let (stream, _) = receive(&listener, "GET /api/device/validate?").await;
    confirm(stream, r#"{"success":true,"valid":false}"#).await;
    let denied = status(c, Stage::Denied).await;
    let stopped = run(c, Command::Pause {}).await.state;
    assert_eq!(stopped.stage, Stage::Denied);
    assert_eq!(stopped.context, denied.context);
    silent(&listener).await;
    owner.close(None);
}

#[tokio::test]
async fn exit_during_confirmation_discards_the_temporary_pairing() {
    let _guard = HOST.lock().await;
    let dir = tempdir().unwrap();
    let folder = dir.path().join("next");
    let owner = service(&folder, |_| {});
    let c = owner.client.clone();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let context = verified(&c, &listener).await;
    owner.close(Some(ExitSource::Tray));
    assert!(!c.latest().paired && !c.latest().connecting && !folder.exists());
    assert_eq!(c.latest().context, context + 1);
    silent(&listener).await;
}

// Use the observer to submit both actions on the owner's thread in the
// same turn. These races must be reproducible without scheduler sleeps.
#[derive(Clone, Copy)]
enum Interruption {
    Lock,
    Suspend,
    LockThenHide,
    HiddenBeforePair,
    LockThenUnlock,
    DuringLock,
    SuspendThenResume,
}

#[tokio::test]
async fn lock_or_suspend_in_the_same_turn_never_starts_pair_validation() {
    let _guard = HOST.lock().await;
    for order in [
        Interruption::Lock,
        Interruption::Suspend,
        Interruption::LockThenHide,
        Interruption::HiddenBeforePair,
        Interruption::LockThenUnlock,
        Interruption::DuringLock,
        Interruption::SuspendThenResume,
    ] {
        let dir = tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let owner = Arc::new(OnceLock::<Client>::new());
        let handle = owner.clone();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let service = service(dir.path(), move |event| {
            if let Event::Changed(state) = event
                && state.revision == 1
            {
                let c = handle.get().unwrap();
                if matches!(
                    order,
                    Interruption::DuringLock | Interruption::HiddenBeforePair
                ) {
                    c.lock(true);
                    if matches!(order, Interruption::HiddenBeforePair) {
                        drop(c.submit(Command::Hide {}).unwrap());
                    }
                }
                let pending = c.submit(pair_at(state.context, address.clone())).unwrap();
                match order {
                    Interruption::Lock => c.lock(true),
                    Interruption::Suspend => c.suspend(true),
                    Interruption::LockThenHide => {
                        c.lock(true);
                        drop(c.submit(Command::Hide {}).unwrap());
                    }
                    Interruption::HiddenBeforePair => {}
                    Interruption::LockThenUnlock => {
                        c.lock(true);
                        c.lock(false);
                    }
                    Interruption::DuringLock => c.lock(false),
                    Interruption::SuspendThenResume => {
                        c.suspend(true);
                        c.suspend(false);
                    }
                }
                tx.send(pending).unwrap();
            }
        });
        let c = service.client.clone();
        assert!(owner.set(c.clone()).is_ok());
        run(&c, Command::Recheck {}).await;
        let pending = timeout(BUDGET, rx.recv()).await.unwrap().unwrap();
        let reply = timeout(BUDGET, pending).await.unwrap().unwrap();
        assert!(matches!(reply.issue, Some(Issue::Stale | Issue::Cancelled)));
        assert!(!reply.state.connecting && !reply.state.paired);
        silent(&listener).await;
        assert!(!dir.path().join("profile.v1.json").exists());
        service.close(None);
    }
}

#[derive(Clone, Copy)]
enum StopBeforeExit {
    Forget,
    Pause,
    Withdraw,
    PauseAndForget,
    WindowExitThenForget,
    Saturated,
}

#[tokio::test]
async fn quitting_with_a_queued_revocation_honors_it_without_any_new_request() {
    let _guard = HOST.lock().await;
    for order in [
        StopBeforeExit::Forget,
        StopBeforeExit::Pause,
        StopBeforeExit::Withdraw,
        StopBeforeExit::PauseAndForget,
        StopBeforeExit::WindowExitThenForget,
        StopBeforeExit::Saturated,
    ] {
        let dir = tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let owner = Arc::new(OnceLock::<Client>::new());
        let handle = owner.clone();
        let (ack, mut replies) = mpsc::unbounded_channel();
        let (stopped, mut done) = mpsc::unbounded_channel();
        let service = service(dir.path(), move |event| match event {
            Event::Changed(state) if state.stage == Stage::Confirmed => {
                let c = handle.get().unwrap();
                let context = state.context;
                if matches!(order, StopBeforeExit::WindowExitThenForget) {
                    drop(c.submit(Command::Exit {}).unwrap());
                }
                if matches!(order, StopBeforeExit::Saturated) {
                    for _ in 0..32 {
                        drop(c.submit(Command::Read {}).unwrap());
                    }
                    for _ in 0..7 {
                        drop(c.submit(Command::Cancel {}).unwrap());
                    }
                }
                if matches!(order, StopBeforeExit::PauseAndForget) {
                    drop(c.submit(Command::Pause {}).unwrap());
                }
                let last = match order {
                    StopBeforeExit::Pause => Command::Pause {},
                    StopBeforeExit::Withdraw => Command::Withdraw {
                        context,
                        item: Item::All,
                    },
                    _ => Command::Forget { context },
                };
                ack.send(c.submit(last).unwrap()).unwrap();
                if !matches!(order, StopBeforeExit::WindowExitThenForget) {
                    c.quit(Some(ExitSource::Tray));
                }
            }
            Event::Stopped => {
                let _ = stopped.send(());
            }
            _ => {}
        });
        let c = service.client.clone();
        assert!(owner.set(c.clone()).is_ok());
        accepted(&c, &listener).await;
        run(&c, start(&c)).await;
        check(&listener).await;
        let (reply, _) = receive(&listener, "POST /api/v2/status/report ").await;
        confirm(reply, OK).await;
        let pending = timeout(BUDGET, replies.recv()).await.unwrap().unwrap();
        assert_eq!(timeout(BUDGET, pending).await.unwrap().unwrap().issue, None);
        timeout(BUDGET, done.recv()).await.unwrap().unwrap();
        assert!(!c.latest().stage.active());
        if !matches!(order, StopBeforeExit::Pause | StopBeforeExit::Withdraw) {
            assert!(!c.latest().paired && !c.latest().saved);
            assert!(c.latest().receipts.is_empty());
            let stored = std::fs::read(dir.path().join("profile.v1.json")).unwrap();
            let record: serde_json::Value = serde_json::from_slice(&stored).unwrap();
            assert!(record["protectedKey"].is_null());
        }
        service.close(None);
        silent(&listener).await;
    }
}

/// Exercise the public, environment-derived startup route in different
/// processes. Each child uses the test's private fixture, never a real
/// account. The holder exits without running any Rust destructor.
#[test]
fn live_hosts_exclude_other_processes_and_recover_after_abrupt_exit() {
    use std::{
        fs,
        io::{Read, Write},
        process::{self, Stdio},
        time::Instant,
    };
    const ROLE: &str = "NEKO_PROFILE_TEST_CHILD";
    const TEST: &str =
        "service::tests::live_hosts_exclude_other_processes_and_recover_after_abrupt_exit";
    if let Ok(role) = env::var(ROLE) {
        let root = env::current_dir().unwrap();
        assert!(
            root.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("neko-profile-test-")
        );
        let folder = Paths::user().unwrap().folder;
        let actual = root.join("profile");
        if role == "hold" {
            assert_eq!(folder, actual);
            let service = Service::start(Runtime::Native, |_| {}).unwrap();
            assert!(!folder.exists());
            let reply = service
                .client
                .submit(Command::Settings {
                    context: service.client.latest().context,
                    prefs: Preferences {
                        theme: Theme::Dark,
                        ..Preferences::default()
                    },
                })
                .unwrap()
                .blocking_recv()
                .unwrap();
            assert_eq!(reply.issue, None);
            fs::write(root.join("held"), []).unwrap();
            let mut byte = [0];
            std::io::stdin().read_exact(&mut byte).unwrap();
            assert_eq!(byte, [1]);
            process::exit(0);
        }
        assert_eq!(
            folder.canonicalize().unwrap(),
            actual.canonicalize().unwrap()
        );
        let service = Service::start(Runtime::Tauri, |_| {});
        if role == "compete" {
            assert!(matches!(service, Err(Issue::Busy)));
            // Verify the profile lock independently of the report mutex.
            assert!(matches!(
                crate::store::Store::open(folder, vec![]),
                Err(Issue::Busy)
            ));
        } else {
            assert_eq!(role, "recover");
            let service = service.unwrap();
            let snapshot = service.client.latest();
            assert_eq!(snapshot.prefs.theme, Theme::Dark);
            assert!(!snapshot.paired && !snapshot.stage.active());
            service.close(None);
            Service::start(Runtime::Native, |_| {}).unwrap().close(None);
        }
        return;
    }

    let _guard = HOST.blocking_lock();
    let root = tempfile::Builder::new()
        .prefix("neko-profile-test-")
        .tempdir()
        .unwrap();
    let folder = root.path().join("profile");
    fs::create_dir(root.path().join("alias")).unwrap();
    let alias = root.path().join("alias/../profile");
    // A failed profile acquisition must not leak the earlier report claim.
    let held = crate::store::Store::open(folder.clone(), vec![]).unwrap();
    let paths = Paths {
        folder: alias.clone(),
        legacy: vec![],
    };
    assert!(matches!(
        Service::start_at(Runtime::Tauri, paths, |_| {}),
        Err(Issue::Busy)
    ));
    assert!(platform::claim().is_ok());
    drop(held);
    let start = |role: &str, path: &Path| {
        process::Command::new(env::current_exe().unwrap())
            .args(["--exact", TEST, "--nocapture"])
            .current_dir(root.path())
            .env(ROLE, role)
            .env("NEKO_NEXT_HOME", path)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .spawn()
            .unwrap()
    };
    let mut holder = start("hold", &folder);
    let deadline = Instant::now() + Duration::from_secs(15);
    while !root.path().join("held").exists() {
        assert!(holder.try_wait().unwrap().is_none() && Instant::now() < deadline);
        thread::sleep(Duration::from_millis(10));
    }
    let profile = folder.join("profile.v1.json");
    let first = fs::read(&profile).unwrap();
    assert!(start("compete", &alias).wait().unwrap().success());
    holder.stdin.take().unwrap().write_all(&[1]).unwrap();
    assert!(holder.wait().unwrap().success());
    assert!(start("recover", &alias).wait().unwrap().success());
    assert_eq!(fs::read(profile).unwrap(), first);
    assert_eq!(fs::read_dir(folder).unwrap().count(), 1);
}
