//! The server is bound to a new loopback port per test. Never use a configured
//! origin, a real machine identity, a live screen or a stored credential here.
use super::http::{MAX_REPLY, retry_after};
use super::*;
use crate::{
    model::Selection,
    privacy::{Foreground, Thumbnail, protect},
};
use serde_json::json;
use std::time::SystemTime;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    time::timeout,
};

const KEY: &str = "neko-test-only";
const SESSION: &str = "test-session-0001";

#[test]
fn synthetic_profile_limits_every_request_to_numeric_loopback_before_transport() {
    let mut api = Protocol::new(identity()).unwrap();
    api.isolated = true;
    for allowed in ["http://127.0.0.1:8080", "https://[::1]"] {
        assert!(
            api.request(HttpMethod::GET, allowed, "/api/device/validate", Some(KEY))
                .is_ok()
        );
    }
    for origin in [
        "https://service.invalid",
        "https://127.0.0.1.example",
        "https://[2001:db8::1]",
        "http://localhost:3000",
        "https://127.0.0.2",
        "http://127.1",
    ] {
        for path in [
            "/api/auth/login",
            "/api/auth/device-key",
            "/api/auth/logout",
            "/api/device/validate",
            "/api/v2/status/report",
            "/api/v2/status/lifecycle",
        ] {
            assert!(matches!(
                api.request(HttpMethod::POST, origin, path, None),
                Err(Issue::Invalid)
            ));
        }
    }
    api.isolated = false;
    assert!(
        api.request(
            HttpMethod::GET,
            "https://service.invalid",
            "/api/device/validate",
            Some(KEY)
        )
        .is_ok()
    );
}

fn identity() -> Identity {
    Identity {
        device: "Fixture".into(),
        fingerprint: "synthetic".into(),
        session: SESSION.into(),
    }
}

fn basic() -> Collection {
    Collection {
        selection: Selection {
            title: Title::Off,
            screen: Frame::Off,
        },
        app: None,
        png: None,
    }
}

struct Wire {
    line: String,
    headers: String,
    body: Vec<u8>,
}

impl Wire {
    async fn read(socket: &mut TcpStream) -> Self {
        let mut reader = BufReader::new(socket);
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        let mut headers = String::new();
        loop {
            let read = reader.read_line(&mut headers).await.unwrap();
            assert!((1..=8192).contains(&read));
            if read == 2 {
                break;
            }
        }
        let len = headers
            .lines()
            .find_map(|h| h.strip_prefix("content-length: "))
            .map_or(0, |s| s.parse::<usize>().unwrap());
        assert!(len < 32 * 1024);
        let mut body = vec![0; len];
        reader.read_exact(&mut body).await.unwrap();
        Self {
            line: line.trim().to_string(),
            headers,
            body,
        }
    }

    fn expect(&self, method: &str, path: &str, bearer: Option<&str>) {
        assert_eq!(self.line, format!("{method} {path} HTTP/1.1"));
        assert_eq!(
            self.headers
                .lines()
                .find_map(|h| h.strip_prefix("authorization: ")),
            bearer.map(|s| format!("Bearer {s}")).as_deref(),
        );
        assert!(self.headers.contains("accept: application/json"));
        assert!(!self.headers.contains("cookie:"));
    }

    fn json(&self) -> Value {
        assert!(self.headers.contains("content-type: application/json"));
        serde_json::from_slice(&self.body).unwrap()
    }

    fn report(&self, image: Option<&[u8]>) -> Value {
        self.expect("POST", "/api/v2/status/report", Some(KEY));
        let boundary = self
            .headers
            .lines()
            .find_map(|h| h.strip_prefix("content-type: multipart/form-data; boundary="))
            .unwrap();
        let head = format!("--{boundary}\r\nContent-Disposition: form-data; name=\"data\"\r\n\r\n");
        let body = self.body.strip_prefix(head.as_bytes()).unwrap();
        let split = body.iter().position(|&b| b == b'\r').unwrap();
        let mut end = Vec::new();
        if let Some(png) = image {
            let part = format!(
                "\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"screenshot\"; \
                 filename=\"screenshot.png\"\r\nContent-Type: image/png\r\n\r\n"
            );
            end.extend_from_slice(part.as_bytes());
            end.extend_from_slice(png);
        }
        end.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
        assert_eq!(&body[split..], end);
        serde_json::from_slice(&body[..split]).unwrap()
    }
}

enum Answer {
    Wire(Vec<u8>),
    Echo,
    EchoWith(Value),
    Disconnect,
}

fn response(code: u16, extra: &str, body: &str) -> Answer {
    Answer::Wire(format!(
        "HTTP/1.1 {code} Fixture\r\nConnection: close\r\nContent-Type: application/json; charset=utf-8\r\n\
         Content-Length: {}\r\n{extra}\r\n{body}", body.len()
    ).into_bytes())
}

fn ok(body: Value) -> Answer {
    response(200, "", &body.to_string())
}

struct Fixture {
    listener: TcpListener,
    api: Protocol,
    auth: Auth,
}

impl Fixture {
    async fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let auth = Auth {
            endpoint,
            key: Zeroizing::new(KEY.into()),
        };
        Self {
            listener,
            api: Protocol::new(identity()).unwrap(),
            auth,
        }
    }

    fn pair(&self, method: Method) -> PairCommand {
        let (user, secret) = match method {
            Method::Key => ("", KEY),
            Method::Login => ("fixture", "synthetic"),
        };
        PairCommand {
            endpoint: self.auth.endpoint.clone(),
            method,
            user: user.into(),
            secret: Zeroizing::new(secret.into()),
            remember: false,
            context: 0,
        }
    }

    async fn run<T>(
        &self,
        operation: impl Future<Output = T>,
        answers: impl IntoIterator<Item = Answer>,
    ) -> (T, Vec<Wire>) {
        let server = async {
            let mut received = vec![];
            for answer in answers {
                let (mut socket, _) = self.listener.accept().await.unwrap();
                let wire = Wire::read(&mut socket).await;
                let reply = match answer {
                    Answer::Echo => ok(json!({"success":true, "eventId":wire.json()["eventId"]})),
                    Answer::EchoWith(mut body) => {
                        body["eventId"] = wire.json()["eventId"].clone();
                        ok(body)
                    }
                    other => other,
                };
                if let Answer::Wire(bytes) = reply {
                    // Oversized replies can be rejected before the write finishes.
                    let _ = socket.write_all(&bytes).await;
                }
                received.push(wire);
            }
            received
        };
        timeout(Duration::from_secs(5), async {
            tokio::join!(operation, server)
        })
        .await
        .expect("unexpected request count or missing response")
    }
}

#[tokio::test]
async fn key_pairing_uses_bearer_and_one_read_only_check() {
    let f = Fixture::new().await;
    let key = f.pair(Method::Key);
    let result = ok(json!({"success":true,"valid":true,"fingerprintMatch":true}));
    let (paired, wire) = f.run(f.api.pair(&key), [result]).await;
    assert_eq!(paired.unwrap().as_str(), KEY);
    wire[0].expect(
        "GET",
        "/api/device/validate?fingerprint=synthetic",
        Some(KEY),
    );
    assert!(wire[0].body.is_empty());
}

#[tokio::test]
async fn only_positive_preflight_or_explicitly_unbound_is_safe() {
    let f = Fixture::new().await;
    for (body, expected) in [
        (
            json!({"success":true,"valid":true,"fingerprintMatch":true}),
            Ok(()),
        ),
        (
            json!({"success":true,"valid":true,"fingerprintMatch":false,"boundFingerprint":null}),
            Ok(()),
        ),
        (json!({"success":true,"valid":false}), Err(Issue::Denied)),
        (
            json!({"success":true,"valid":true,"fingerprintMatch":false,"boundFingerprint":"bound"}),
            Err(Issue::Denied),
        ),
        (
            json!({"success":true,"valid":true,"fingerprintMatch":true,"warning":"conflict"}),
            Err(Issue::Denied),
        ),
        (
            json!({"success":true,"valid":true,"fingerprintMatch":true,"takeoverRequired":true}),
            Err(Issue::Denied),
        ),
        (
            json!({"success":true,"valid":true,"fingerprintMatch":false}),
            Err(Issue::Unconfirmed),
        ),
        (
            json!({"success":true,"valid":true,"boundFingerprint":null}),
            Err(Issue::Unconfirmed),
        ),
        (
            json!({"success":true,"fingerprintMatch":true}),
            Err(Issue::Unconfirmed),
        ),
        (
            json!({"valid":true,"fingerprintMatch":true}),
            Err(Issue::Unconfirmed),
        ),
    ] {
        let (result, _) = f.run(f.api.authorize(&f.auth), [ok(body)]).await;
        assert_eq!(result.map_err(|fault| fault.issue), expected);
    }
}

#[test]
fn retry_after_accepts_seconds_and_http_dates_but_never_exceeds_one_day() {
    let date = SystemTime::UNIX_EPOCH + Duration::from_millis(1_700_000_000_200);
    let after = httpdate::fmt_http_date(date + Duration::from_secs(12));
    for (value, expected) in [
        ("30", Some(30)),
        (after.as_str(), Some(12)),
        ("86401", Some(86400)),
        ("18446744073709551616", Some(86400)),
        ("0", None),
        ("-1", None),
        ("0.5", None),
        ("invalid", None),
        ("Thu, 01 Jan 1970 00:00:00 GMT", None),
    ] {
        assert_eq!(retry_after(value, date), expected);
    }
}

fn account() -> Answer {
    ok(json!({
        "success":true, "user":{"id":1}, "accessToken":"test-access", "token":"unused",
        "refreshToken":"test-refresh"
    }))
}

#[tokio::test]
async fn temporary_login_exchanges_credentials_once_and_logs_out_on_every_outcome() {
    let f = Fixture::new().await;
    let login = f.pair(Method::Login);
    for (exchange, expected) in [
        (ok(json!({"success":true,"deviceKey":KEY})), Ok(KEY)),
        (
            ok(json!({"success":true,"deviceKey":KEY,"warning":"bound"})),
            Err(Issue::Denied),
        ),
        (
            ok(json!({"success":true,"deviceKey":KEY,"ok":0})),
            Err(Issue::Denied),
        ),
        (
            ok(json!({"success":true,"deviceKey":"invalid token"})),
            Err(Issue::Denied),
        ),
        (
            ok(json!({"success":true,"deviceKey":"x".repeat(2049)})),
            Err(Issue::Denied),
        ),
        (response(401, "", "{}"), Err(Issue::Denied)),
        (response(503, "", "{}"), Err(Issue::Offline)),
    ] {
        let (result, wire) = f
            .run(
                f.api.pair(&login),
                [account(), exchange, ok(json!({"success":true}))],
            )
            .await;
        assert_eq!(
            result.as_ref().map(|key| key.as_str()).map_err(|e| e.issue),
            expected
        );
        wire[0].expect("POST", "/api/auth/login", None);
        wire[1].expect("POST", "/api/auth/device-key", Some("test-access"));
        wire[2].expect("POST", "/api/auth/logout", None);
        assert_eq!(
            wire[0].json(),
            json!({
                "username":"fixture", "password":"synthetic", "clientInstanceId":SESSION, "clientVersion":VERSION
            })
        );
        let platform = if cfg!(target_os = "windows") {
            "Windows"
        } else if cfg!(target_os = "linux") {
            "Linux"
        } else if cfg!(target_os = "macos") {
            "macOS"
        } else {
            std::env::consts::OS
        };
        assert_eq!(
            wire[1].json(),
            json!({
                "deviceName":"Fixture", "platform":platform, "deviceFingerprint":"synthetic"
            })
        );
        assert_eq!(wire[2].json(), json!({"refreshToken":"test-refresh"}));
    }
}

#[tokio::test]
async fn invalid_login_with_a_refresh_token_is_revoked_without_an_exchange() {
    let f = Fixture::new().await;
    let login = f.pair(Method::Login);
    for denied in [
        json!({"success":true,"accessToken":"a","user":{},"refreshToken":"test-refresh"}),
        json!({"success":false,"user":{"id":1},"accessToken":"a","refreshToken":"test-refresh"}),
        json!({"success":true,"accepted":"false","user":{"id":1},"accessToken":"a","refreshToken":"test-refresh"}),
        json!({"success":true,"user":{"id":1},"accessToken":"bad\n","token":"fallback","refreshToken":"test-refresh"}),
    ] {
        let (result, wire) = f
            .run(
                f.api.pair(&login),
                [ok(denied), ok(json!({"success":true}))],
            )
            .await;
        assert_eq!(result.unwrap_err().issue, Issue::Denied);
        wire[1].expect("POST", "/api/auth/logout", None);
    }
}

#[tokio::test]
async fn legacy_login_token_is_accepted_and_logout_failure_is_not_replayed() {
    let f = Fixture::new().await;
    let login = f.pair(Method::Login);
    let (result, wire) = f.run(f.api.pair(&login), [
        ok(json!({"success":true, "user":{"id":1}, "token":"test-access","refreshToken":"test-refresh"})),
        ok(json!({"success":true, "deviceKey":KEY})),
        Answer::Disconnect,
    ]).await;
    assert_eq!(result.unwrap().as_str(), KEY);
    wire[1].expect("POST", "/api/auth/device-key", Some("test-access"));
    wire[2].expect("POST", "/api/auth/logout", None);
}

#[tokio::test]
async fn no_identity_or_invalid_origin_or_key_means_no_request() {
    let mut f = Fixture::new().await;
    f.api.identity.fingerprint.clear();
    let missing = Err(Issue::Unavailable.into());
    for method in [Method::Key, Method::Login] {
        assert_eq!(
            f.api.pair(&f.pair(method)).await.unwrap_err().issue,
            Issue::Unavailable
        );
    }
    assert_eq!(f.api.authorize(&f.auth).await, missing);
    assert_eq!(
        f.api
            .send(&f.auth, &basic(), Power::default())
            .await
            .unwrap_err()
            .issue,
        Issue::Unavailable
    );
    f.api.identity = identity();
    f.auth.endpoint.push_str("/wrong");
    assert_eq!(f.api.authorize(&f.auth).await, Err(Issue::Invalid.into()));
    f.auth.endpoint.truncate(f.auth.endpoint.len() - 6);
    f.auth.key.push('\n');
    assert_eq!(f.api.authorize(&f.auth).await, Err(Issue::Invalid.into()));
    assert_eq!(
        f.api
            .send(&f.auth, &basic(), Power::default())
            .await
            .unwrap_err()
            .issue,
        Issue::Invalid
    );
    assert_eq!(
        f.api.exit(&f.auth, ExitSource::Tray).await,
        Err(Issue::Invalid.into())
    );
    assert!(
        timeout(Duration::from_millis(20), f.listener.accept())
            .await
            .is_err()
    );
}

fn protected() -> crate::privacy::Protected {
    protect(&Thumbnail {
        width: 64,
        height: 40,
        pixels: Zeroizing::new(vec![210; 64 * 40 * 4]),
    })
    .unwrap()
}

#[tokio::test]
async fn report_contains_only_v2_fields_and_ignores_stale_data() {
    let f = Fixture::new().await;
    let mut capture = basic();
    capture.app = Some(Foreground {
        id: "must-stay-local".into(),
        title: "Allowed title".into(),
        name: "Editor.exe".into(),
    });
    capture.png = Some(protected());
    for (title, power, fields) in [
        (
            Title::Off,
            Power::default(),
            ("隐身模式", "", "online", 0, false),
        ),
        (
            Title::Shared,
            Power {
                ac: Some(true),
                battery: Some(77),
                away: true,
            },
            ("Allowed title", "Editor.exe", "away", 77, true),
        ),
        (
            Title::Retry,
            Power::default(),
            ("隐身模式", "", "online", 0, false),
        ),
    ] {
        capture.selection.title = title;
        let (result, wire) = f
            .run(
                f.api.send(&f.auth, &capture, power),
                [ok(json!({"success":true, "screenshot":{"uploaded":true}}))],
            )
            .await;
        assert_eq!(result, Ok(ImageResult::None));
        assert_eq!(
            wire[0].report(None),
            json!({
                "deviceKey":KEY, "deviceFingerprint":"", "clientVersion":VERSION, "appVersion":VERSION,
                "runtimeSessionId":SESSION, "appName":fields.0, "packageName":fields.1, "status":fields.2,
                "batteryLevel":fields.3, "isCharging":fields.4, "screenStatus":"on"
            })
        );
    }
}

#[tokio::test]
async fn image_is_required_for_mosaic_and_has_an_independent_receipt() {
    let f = Fixture::new().await;
    let mut capture = basic();
    capture.selection.screen = Frame::Mosaic;
    assert_eq!(
        f.api.send(&f.auth, &capture, Power::default()).await,
        Err(Issue::Invalid.into())
    );
    capture.png = Some(protected());
    for (reply, expected) in [
        (
            json!({"success":true,"screenshot":{"uploaded":true,"error":null}}),
            ImageResult::Stored,
        ),
        (
            json!({"success":true,"screenshot":{"uploaded":true,"error":"DB"}}),
            ImageResult::Failed,
        ),
        (
            json!({"success":true,"screenshot":{"uploaded":false}}),
            ImageResult::Failed,
        ),
        (
            json!({"success":true,"screenshot":{}}),
            ImageResult::Unknown,
        ),
        (json!({"success":true}), ImageResult::Unknown),
    ] {
        let (result, wire) = f
            .run(f.api.send(&f.auth, &capture, Power::default()), [ok(reply)])
            .await;
        assert_eq!(result, Ok(expected));
        let data = wire[0].report(Some(capture.png.as_ref().unwrap().bytes()));
        assert_eq!(data["appName"], "隐身模式");
        assert_eq!(data["deviceFingerprint"], "");
    }
}

#[tokio::test]
async fn post_send_takeover_is_not_proof_of_a_rejected_upload() {
    let f = Fixture::new().await;
    let mut capture = basic();
    capture.selection.screen = Frame::Mosaic;
    capture.png = Some(protected());
    for (occurred, expected) in [
        (true, ReportReceipt::Takeover),
        (false, ReportReceipt::Confirmed(ImageResult::Stored)),
    ] {
        let (result, wire) = f
            .run(
                f.api.submit(&f.auth, &capture, Power::default()),
                [ok(json!({
                    "success": true, "takeover": {"occurred": occurred},
                    "screenshot": {"uploaded": true, "error": null}
                }))],
            )
            .await;
        assert_eq!(result, Ok(expected));
        let data = wire[0].report(Some(capture.png.as_ref().unwrap().bytes()));
        assert_eq!(data["deviceFingerprint"], "");
    }
}

#[tokio::test]
async fn optional_confirmation_fields_are_strict_booleans_at_each_boundary() {
    let f = Fixture::new().await;
    for field in ["accepted", "ok"] {
        for value in [
            json!(false),
            json!(0),
            json!(1),
            json!("false"),
            json!("true"),
            json!(null),
            json!([]),
            json!({}),
            json!(true),
        ] {
            let reply = json!({
                "success":true, "valid":true, "fingerprintMatch":true, (field):value
            });
            let expected = if value == true {
                Ok(())
            } else {
                Err(Issue::Unconfirmed.into())
            };
            let (auth, _) = f.run(f.api.authorize(&f.auth), [ok(reply.clone())]).await;
            assert_eq!(auth, expected);
            let (sent, _) = f
                .run(
                    f.api.send(&f.auth, &basic(), Power::default()),
                    [ok(reply.clone())],
                )
                .await;
            assert_eq!(sent, expected.map(|()| ImageResult::None));
            let (exit, _) = f
                .run(
                    f.api.exit(&f.auth, ExitSource::Tray),
                    [Answer::EchoWith(reply)],
                )
                .await;
            assert_eq!(exit, expected);
        }
    }
}

#[tokio::test]
async fn explicit_exits_are_unique_and_require_matching_acknowledgement() {
    let f = Fixture::new().await;
    let mut ids = Vec::new();
    for (source, name) in [
        (ExitSource::Tray, "tray"),
        (ExitSource::WindowClose, "window_close"),
    ] {
        let (result, wire) = f.run(f.api.exit(&f.auth, source), [Answer::Echo]).await;
        assert_eq!(result, Ok(()));
        wire[0].expect("POST", "/api/v2/status/lifecycle", Some(KEY));
        let event = wire[0].json();
        assert_eq!(
            event,
            json!({
                "eventId":event["eventId"], "eventType":"client_exit", "reason":"user_requested",
                "source":name, "runtimeSessionId":SESSION, "occurredAt":event["occurredAt"], "clientVersion":VERSION
            })
        );
        let at = event["occurredAt"].as_str().unwrap();
        assert!(at.ends_with('Z'));
        assert!(chrono::DateTime::parse_from_rfc3339(at).is_ok());
        let event_id = Uuid::parse_str(event["eventId"].as_str().unwrap()).unwrap();
        assert!(!ids.contains(&event_id));
        ids.push(event_id);
    }
    let (duplicate, _) = f
        .run(
            f.api.exit(&f.auth, ExitSource::Tray),
            [Answer::EchoWith(
                json!({"success":true, "deduplicated":true}),
            )],
        )
        .await;
    assert_eq!(duplicate, Ok(()));
    for invalid in [
        json!({"success":false}),
        json!({"success":true}),
        json!({"success":true,"eventId":null}),
        json!({"success":true,"eventId":1}),
        json!({"success":true,"eventId":""}),
        json!({"success":true,"eventId":"wrong"}),
    ] {
        let (result, _) = f
            .run(f.api.exit(&f.auth, ExitSource::Tray), [ok(invalid)])
            .await;
        assert_eq!(result, Err(Issue::Unconfirmed.into()));
    }
}

#[tokio::test]
async fn transport_and_status_failures_are_sanitized_not_confirmed_or_replayed() {
    let f = Fixture::new().await;
    let other = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let location = format!("Location: http://{}/other\r\n", other.local_addr().unwrap());
    let hidden = r#"{"success":true,"message":"private response"}"#;
    for (answer, issue, retry_seconds) in [
        (Answer::Disconnect, Issue::Offline, None),
        (
            response(302, "Location: /other\r\n", hidden),
            Issue::Unconfirmed,
            None,
        ),
        (response(307, &location, hidden), Issue::Unconfirmed, None),
        (response(401, "", hidden), Issue::Denied, None),
        (response(403, "", hidden), Issue::Denied, None),
        (
            response(404, "", r#"{"code":"DEVICE_CREDENTIAL_INVALID"}"#),
            Issue::Denied,
            None,
        ),
        (response(404, "", hidden), Issue::Unconfirmed, None),
        (
            response(429, "Retry-After: 30\r\n", hidden),
            Issue::Limited,
            Some(30),
        ),
        (
            response(429, "Retry-After: 99999\r\n", hidden),
            Issue::Limited,
            Some(86400),
        ),
        (response(502, "", hidden), Issue::Offline, None),
        (
            response(503, "Retry-After: 10\r\n", hidden),
            Issue::Offline,
            Some(10),
        ),
        (
            ok(json!({"success":true,"takeover":{"occurred":true}})),
            Issue::Denied,
            None,
        ),
        (
            ok(json!({"success":true,"accepted":false})),
            Issue::Unconfirmed,
            None,
        ),
        (
            ok(json!({"success":true,"ok":false})),
            Issue::Unconfirmed,
            None,
        ),
        (ok(json!({"success":false})), Issue::Unconfirmed, None),
        (ok(json!({"success":1})), Issue::Unconfirmed, None),
        (ok(json!({})), Issue::Unconfirmed, None),
        (ok(json!([{"success":true}])), Issue::Unconfirmed, None),
        (response(200, "", "not json"), Issue::Unconfirmed, None),
    ] {
        let (outcome, wire) = f
            .run(f.api.send(&f.auth, &basic(), Power::default()), [answer])
            .await;
        assert_eq!(
            outcome,
            Err(Fault {
                issue,
                retry_seconds
            })
        );
        wire[0].expect("POST", "/api/v2/status/report", Some(KEY));
    }
    assert!(
        timeout(Duration::from_millis(20), other.accept())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn mime_utf8_and_size_are_enforced_even_without_a_content_length() {
    let f = Fixture::new().await;
    let body = r#"{"success":true}"#;
    let at_limit = format!("{body}{}", " ".repeat(MAX_REPLY - body.len()));
    let oversize = format!("{at_limit} ");
    let chunked = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n\
         {:X}\r\n{at_limit}\r\n1\r\n \r\n0\r\n\r\n",
        at_limit.len()
    );
    for answer in [
        response(200, "Content-Type: text/plain\r\n", body),
        Answer::Wire(format!("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n{body}").into_bytes()),
        Answer::Wire(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json-patch\r\n\r\n{body}").into_bytes()),
        Answer::Wire(format!("HTTP/1.1 200 OK\r\n\r\n{body}").into_bytes()),
        Answer::Wire(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"success\":true,\"x\":\"\xff\"}".to_vec()),
        Answer::Wire(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 80\r\n\r\n{body}").into_bytes()),
        response(200, "", &oversize),
        Answer::Wire(chunked.into_bytes()),
    ] {
        let (outcome, _) = f.run(f.api.send(&f.auth, &basic(), Power::default()), [answer]).await;
        assert_eq!(outcome, Err(Issue::Unconfirmed.into()));
    }
    let (result, _) = f
        .run(
            f.api.send(&f.auth, &basic(), Power::default()),
            [response(200, "", &at_limit)],
        )
        .await;
    assert_eq!(result, Ok(ImageResult::None));
}

#[tokio::test]
async fn deadline_includes_the_last_byte_of_the_body() {
    let f = Fixture::new().await;
    for headers in [
        b"".as_slice(),
        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 40\r\n\r\n{",
    ] {
        let request = f
            .api
            .request(
                HttpMethod::GET,
                &f.auth.endpoint,
                "/api/device/validate",
                Some(KEY),
            )
            .unwrap()
            .timeout(Duration::from_millis(200));
        let hold = async {
            let (mut stream, _) = f.listener.accept().await.unwrap();
            let _ = Wire::read(&mut stream).await;
            stream.write_all(headers).await.unwrap();
            stream
        };
        let (reply, _socket) = timeout(Duration::from_secs(3), async {
            tokio::join!(f.api.perform(request), hold)
        })
        .await
        .unwrap();
        assert!(matches!(
            reply,
            Err(Fault {
                issue: Issue::Timeout,
                retry_seconds: None
            })
        ));
    }
}

#[tokio::test]
async fn cancellation_during_exchange_does_not_schedule_logout_or_replay() {
    let f = Fixture::new().await;
    let cmd = f.pair(Method::Login);
    let mut pair = Box::pin(f.api.pair(&cmd));
    let exchange = async {
        let (mut socket, _) = f.listener.accept().await.unwrap();
        Wire::read(&mut socket)
            .await
            .expect("POST", "/api/auth/login", None);
        let Answer::Wire(bytes) = account() else {
            unreachable!()
        };
        socket.write_all(&bytes).await.unwrap();
        drop(socket);
        let (mut pending, _) = f.listener.accept().await.unwrap();
        Wire::read(&mut pending)
            .await
            .expect("POST", "/api/auth/device-key", Some("test-access"));
        pending
    };
    let socket = tokio::select! {
        _ = &mut pair => panic!("pair completed without an exchange response"),
        result = timeout(Duration::from_secs(3), exchange) => result.unwrap(),
    };
    drop(pair);
    drop(socket);
    assert!(
        timeout(Duration::from_millis(50), f.listener.accept())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn preflight_query_has_one_encoded_value_and_never_a_key_parameter() {
    let mut f = Fixture::new().await;
    f.api.identity.fingerprint = "synthetic&key=ignored/#".into();
    let (result, wire) = f
        .run(
            f.api.authorize(&f.auth),
            [ok(
                json!({"success":true,"valid":true,"fingerprintMatch":true}),
            )],
        )
        .await;
    assert_eq!(result, Ok(()));
    wire[0].expect(
        "GET",
        "/api/device/validate?fingerprint=synthetic%26key%3Dignored%2F%23",
        Some(KEY),
    );
}
