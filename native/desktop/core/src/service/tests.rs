//! End-to-end boundary tests: a real actor thread, temporary files, a real
//! TCP listener, no production route, platform capture or opening a desktop.
use super::*;
use serde_json::json;
use tempfile::tempdir;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    time::{sleep, timeout},
};
use zeroize::Zeroizing;

const OK: &str = r#"{"success":true,"valid":true,"fingerprintMatch":true}"#;
const BUDGET: Duration = Duration::from_secs(5);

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
    Command::Pair(PairCommand {
        endpoint: format!("http://{}", listener.local_addr().unwrap()),
        method: Method::Key,
        user: String::new(),
        secret: Zeroizing::new("fixture-key-never-display".into()),
        remember: false,
        context: client.latest().context,
    })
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
async fn client_and_owner_survive_slow_or_cancelled_io_then_stop_exactly_once() {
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
    let loaded = run(&c, Command::Migrate { apply: true }).await;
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

    let key = c.submit(pair(&c, &listener)).unwrap();
    check(&listener).await;
    let paired = key.await.unwrap();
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
    assert_eq!(state.receipts[0].outcome, Outcome::Unknown);
    confirm(waiting, OK).await;
    c.lock(false);
    c.suspend(true);
    run(&c, Command::Read {}).await;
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
    let key = c.submit(pair(&c, &listener)).unwrap();
    check(&listener).await;
    assert_eq!(key.await.unwrap().issue, None);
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

#[test]
fn saturation_reserves_stop_commands_and_keeps_send_order() {
    let (inbox, mut rx) = mpsc::channel(40);
    let (control, signals) = watch::channel(Control::default());
    let local = crate::session::Session::new(
        Runtime::Native,
        "Fixture".into(),
        false,
        false,
        Previous::Clear,
        crate::store::Readout {
            profile: crate::store::Profile::default(),
            legacy: Legacy::None,
            prior_features: vec![],
            locked: false,
            warning: false,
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
    for _ in 0..31 {
        assert!(matches!(rx.try_recv().unwrap().command, Command::Read {}));
    }
    assert!(matches!(
        rx.try_recv().unwrap().command,
        Command::Start { .. }
    ));
    assert!(matches!(rx.try_recv().unwrap().command, Command::Pause {}));
    c.suspend(true);
    c.suspend(false);
    assert_eq!(signals.borrow().resumes, 1);
    for _ in 0..40 {
        drop(c.submit(Command::Cancel {}).unwrap());
    }
    c.quit(None);
    assert!(signals.borrow().quitting);
}
