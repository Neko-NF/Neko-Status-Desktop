//! Only for scripts/integration/run.mjs. Contains no production URL or credentials.
//! Exercise the same isolated fixtures and DB assertions as tests/next/live.ts.
use neko_core::{
    model::{
        Auth, ExitSource, Frame, Identity, ImageResult, Issue, Method, PairCommand, Power,
        Selection, Title,
    },
    privacy::{Collection, Thumbnail, protect},
    protocol::Protocol,
};
use serde::Deserialize;
use uuid::Uuid;
use zeroize::Zeroizing;

#[derive(Deserialize)]
struct Fixture {
    origin: String,
    fingerprint: String,
    user: String,
    password: Zeroizing<String>,
    key: Zeroizing<String>,
    unbound: Zeroizing<String>,
    conflict: Zeroizing<String>,
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let env = Zeroizing::new(
        std::env::var("NEKO_LIVE").expect("requires the isolated integration harness"),
    );
    let case: Fixture =
        serde_json::from_str(&env).unwrap_or_else(|_| panic!("incomplete synthetic fixture"));
    let port = case
        .origin
        .strip_prefix("http://127.0.0.1:")
        .and_then(|s| s.parse::<u16>().ok());
    assert!(matches!(port, Some(1..)));
    let api = Protocol::new(Identity {
        device: "Fixture".into(),
        session: Uuid::new_v4().to_string(),
        fingerprint: case.fingerprint,
    })
    .unwrap();
    let command = |method, user, secret| PairCommand {
        method,
        user,
        secret,
        endpoint: case.origin.clone(),
        remember: false,
        context: 0,
    };
    let by_key = |key| command(Method::Key, String::new(), key);
    assert!(api.pair(&by_key(case.key.clone())).await.unwrap() == case.key);
    assert!(
        api.pair(&command(Method::Login, case.user, case.password))
            .await
            .unwrap()
            == case.key
    );
    assert!(api.pair(&by_key(case.unbound.clone())).await.unwrap() == case.unbound);
    assert!(matches!(api.pair(&by_key(case.conflict)).await,Err(f) if f.issue==Issue::Denied));

    let auth = Auth {
        endpoint: case.origin,
        key: case.key,
    };
    let power = Power {
        ac: Some(true),
        battery: Some(73),
        away: false,
    };
    let mut capture = Collection::from(Selection {
        title: Title::Off,
        screen: Frame::Mosaic,
    });
    api.authorize(&auth).await.unwrap();
    capture.png = Some(
        protect(&Thumbnail {
            width: 64,
            height: 40,
            pixels: Zeroizing::new(vec![210; 64 * 40 * 4]),
        })
        .unwrap(),
    );
    assert_eq!(
        api.send(&auth, &capture, power).await.unwrap(),
        ImageResult::Stored
    );
    drop(capture);
    api.authorize(&auth).await.unwrap();
    let base = Collection::from(Selection {
        title: Title::Off,
        screen: Frame::Off,
    });
    assert_eq!(
        api.send(&auth, &base, power).await.unwrap(),
        ImageResult::None
    );
    api.exit(&auth, ExitSource::Tray).await.unwrap();
}
