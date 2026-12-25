use super::*;

const START: Moment = Moment {
    wall: 1787228100000,
    mono: 42,
};
fn after(ms: u64) -> Moment {
    Moment {
        wall: START.wall + ms,
        mono: START.mono + ms,
    }
}
const CONTENT: Selection = Selection {
    title: Title::Shared,
    screen: Frame::Mosaic,
};

fn linked() -> Session {
    Session::new(
        Runtime::Native,
        "Fixture".into(),
        true,
        Ok(false),
        Previous::Clear,
        Readout {
            profile: Profile {
                key: Some(Zeroizing::new("synthetic-never-display".to_owned())),
                excluded: vec!["Private.exe".into()],
                ..Profile::default()
            },
            legacy: Legacy::Imported,
            prior_features: vec![],
            warning: false,
            storage_blocked: false,
            locked: false,
        },
    )
}
fn grant() -> Scope {
    Scope {
        title: true,
        screen: true,
        excluded: vec!["Private.exe".into()],
    }
}

#[test]
fn persisted_pairing_never_grants_consent() {
    let mut s = linked();
    let view = s.snapshot(START);
    assert!(view.saved && view.paired && !view.scope.title && !view.scope.screen);
    assert_eq!(view.stage, Stage::Ready);
    assert!(!s.due(after(24 * 3600000)));
    assert_eq!(view.scope.excluded, ["Private.exe"]);
    s.start(grant(), 15, START);
    assert!(s.due(START));
    assert_eq!(s.state.context, 1);
    assert_eq!(s.delay(START), 0);
    assert_ne!(s.state.stage, Stage::Confirmed);
    assert!(s.state.receipts.is_empty());
}

#[test]
fn backward_wall_adjustment_cannot_extend_a_grant() {
    let mut s = linked();
    s.start(grant(), 15, START);
    s.begin_attempt();
    s.pending(CONTENT, after(2));
    let slow = Moment {
        wall: START.wall - 3600000,
        mono: START.mono + 899999,
    };
    assert_eq!(s.snapshot(slow).until, Some(slow.wall + 1));
    assert_eq!(s.delay(slow), 1);
    assert!(!s.expire(slow));
    assert!(s.expire(Moment {
        mono: slow.mono + 1,
        ..slow
    }));
    assert_eq!(s.state.stage, Stage::Expired);
    assert_eq!(s.state.receipts[0].outcome, Outcome::Unknown);
    assert_eq!(s.state.receipts[0].image_result, ImageResult::Unknown);
    s.success(ImageResult::Stored, after(950000));
    assert!(s.state.last_ack.is_none() && s.state.until.is_none());
    assert!(!s.due(after(980000)));
    assert_eq!(s.state.stage, Stage::Expired);
}

#[test]
fn sleep_and_forward_jump_expire_before_another_attempt() {
    let mut s = linked();
    s.start(grant(), 30, START);
    let jump = Moment {
        wall: after(1800000).wall,
        mono: START.mono + 50,
    };
    assert_eq!(s.delay(jump), 0);
    assert!(s.expire(jump));
    assert!(!s.expire(jump));
    assert_eq!(s.state.stage, Stage::Expired);
    assert_eq!(s.delay(jump), u64::MAX);
    s.start(grant(), 0, jump);
    assert!(!s.expire(after(86400000)));
}

#[test]
fn same_origin_limit_survives_account_change_without_spreading_to_another() {
    let mut s = linked();
    let original = s.state.endpoint.clone();
    s.start(grant(), 0, START);
    s.begin_attempt();
    s.pending(CONTENT, START);
    s.failure(
        Fault {
            issue: Issue::Limited,
            retry_seconds: Some(120),
        },
        after(100),
        1000,
    );
    assert_eq!(s.state.stage, Stage::Limited);
    assert_eq!(s.state.receipts[0].outcome, Outcome::Rejected);
    assert_eq!(s.retry(after(120000)), Err(Issue::Limited));
    s.forget_local();
    s.paired(
        "https://another.example".into(),
        Zeroizing::new("other".into()),
        false,
    );
    s.start(grant(), 0, after(3000));
    assert!(s.due(after(3000)));
    s.begin_attempt();
    s.failure(Issue::Offline.into(), after(4000), 1000);
    assert_eq!(s.delay(after(4000)), 5000);
    s.forget_local();
    s.paired(original, Zeroizing::new("again".into()), false);
    s.start(grant(), 15, after(6000));
    assert_eq!(s.snapshot(after(6000)).next_at, Some(after(120100).wall));
    assert!(!s.due(after(120099)));
    assert!(s.due(after(120100)));
}

#[test]
fn interrupted_upload_is_not_an_ack_and_will_never_be_reused() {
    let mut s = linked();
    s.start(grant(), 0, START);
    s.begin_attempt();
    s.pending(CONTENT, START);
    s.interrupted(after(100));
    let serial = s.state.receipts[0].id;
    assert_eq!(s.state.receipts[0].outcome, Outcome::Unknown);
    assert!(s.retrying());
    assert!(!s.due(after(10099)));
    assert!(s.due(after(10100)));
    s.begin_attempt();
    s.pending(
        Selection {
            title: Title::Retry,
            screen: Frame::Retry,
        },
        after(10200),
    );
    s.success(ImageResult::None, after(10222));
    assert_eq!(s.state.last_ack, Some(after(10222).wall));
    assert_eq!(s.state.receipts[1].id, serial);
    assert_eq!(s.state.receipts[1].outcome, Outcome::Unknown);
    assert!(!s.retrying());
    assert_eq!(s.state.stage, Stage::Confirmed);
}

#[test]
fn disputed_binding_and_explicit_denial_stop_with_different_delivery_evidence() {
    for disputed in [true, false] {
        let mut s = linked();
        s.start(grant(), 15, START);
        s.begin_attempt();
        s.pending(CONTENT, START);
        s.success(ImageResult::Stored, after(200));
        s.begin_attempt();
        s.pending(CONTENT, after(10200));
        if disputed {
            s.halt(Stage::Denied);
        } else {
            s.failure(Issue::Denied.into(), after(10400), 1000);
        }
        let expected = if disputed {
            Outcome::Unknown
        } else {
            Outcome::Rejected
        };
        assert_eq!(s.state.receipts[0].outcome, expected);
        assert_eq!(s.state.receipts[0].image_result, ImageResult::Unknown);
        assert_eq!(s.state.receipts[0].acknowledged_at, None);
        assert_eq!(s.state.last_ack, Some(after(200).wall));
        assert_eq!(s.state.stage, Stage::Denied);
        assert!(!s.due(after(3_600_000)));
    }
}

#[test]
fn preflight_failure_does_not_invent_a_receipt_or_replace_an_ack() {
    let mut s = linked();
    s.start(grant(), 30, START);
    s.begin_attempt();
    s.pending(CONTENT, after(100));
    s.success(ImageResult::Failed, after(200));
    s.begin_attempt();
    s.failure(Issue::Offline.into(), after(10200), 1000);
    assert!(s.state.before_report);
    assert_eq!(s.state.last_ack, Some(after(200).wall));
    assert_eq!(s.state.receipts.len(), 1);
    assert_eq!(s.state.receipts[0].image_result, ImageResult::Failed);
    assert_eq!(s.state.receipts[0].outcome, Outcome::Confirmed);
    s.retry(after(10300)).unwrap();
    assert!(s.due(after(10300)));
    assert_eq!(s.retry(after(10301)), Err(Issue::Busy));
    s.begin_attempt();
    s.failure(Issue::Denied.into(), after(10400), 1000);
    assert_eq!(s.state.stage, Stage::Denied);
    assert!(!s.due(after(1_000_000)));
}

#[test]
fn retry_storm_is_bounded_and_resets_after_confirmation() {
    let mut s = linked();
    s.start(grant(), 0, START);
    for i in 0..300 {
        s.begin_attempt();
        let now = after(i * 300000);
        s.failure(Issue::Unconfirmed.into(), now, 1000);
        assert_eq!(s.delay(now), (5000 << i.min(6)).min(300000));
        assert_eq!(s.state.stage, Stage::Waiting);
        assert!(s.state.receipts.is_empty());
    }
    let t = after(90_000_000);
    s.begin_attempt();
    s.pending(CONTENT, t);
    s.success(ImageResult::Stored, t);
    assert!(!s.retrying());
    s.begin_attempt();
    s.failure(Issue::Timeout.into(), t, 1100);
    assert_eq!(s.delay(t), 5500);
}

#[test]
fn legacy_appearing_in_flight_moves_to_manual_pause() {
    for previous in [Previous::Configured, Previous::Running, Previous::Unknown] {
        let mut s = linked();
        s.start(grant(), 0, START);
        s.begin_attempt();
        assert_eq!(s.check_previous(previous), Err(Issue::Legacy));
        assert_eq!(s.state.stage, Stage::Paused);
        assert!(s.state.receipts.is_empty());
        s.check_previous(Previous::Clear).unwrap();
        assert_eq!(s.state.issue, None);
        assert!(!s.due(after(60000)));
    }
}

#[test]
fn snapshot_contract_and_history_bounds() {
    let mut s = linked();
    s.start(grant(), 0, START);
    for t in 0..150 {
        s.sample(Sample {
            at: t,
            cpu: Some(3.2),
            used: Some(1),
            total: Some(2),
            ac: None,
            battery: None,
        });
        s.begin_attempt();
        s.pending(CONTENT, after(t));
        s.success(ImageResult::Unknown, after(t));
    }
    let data = serde_json::to_value(s.snapshot(after(150))).unwrap();
    assert_eq!(data["samples"].as_array().unwrap().len(), HISTORY);
    assert_eq!(data["samples"][0]["at"], 90);
    let rows = data["receipts"].as_array().unwrap();
    assert_eq!(rows.len(), RECEIPTS);
    assert_eq!(rows[0]["id"], 150);
    assert_eq!(rows[0]["imageResult"], "unknown");
    assert_eq!(rows[0]["acknowledgedAt"], after(149).wall);
    assert_eq!(rows[0].as_object().unwrap().len(), 7);
    assert!(!data.to_string().contains("synthetic-never-display"));
    assert!(s.snapshot(after(150)) == serde_json::from_value(data).unwrap());
    s.forget_local();
    assert!(s.state.receipts.is_empty() && s.auth.is_none() && s.profile.key.is_none());
    assert_eq!(s.state.scope.excluded, ["Private.exe"]);
}

#[test]
fn a_new_grant_and_its_preflight_never_reuse_the_last_protected_receipt() {
    let mut s = linked();
    s.start(grant(), 0, START);
    s.begin_attempt();
    s.pending(CONTENT, after(20));
    s.success(ImageResult::Stored, after(150));
    let first = s.state.receipts.clone();
    s.halt(Stage::Paused);
    assert_eq!(s.state.last_ack, Some(after(150).wall));
    s.start(Scope::default(), 0, after(200));
    assert!(s.state.prior_ack);
    assert_eq!(s.state.last_ack, Some(after(150).wall));
    assert!(s.state.before_report);
    assert_eq!(s.state.receipts, first);
    s.begin_attempt();
    s.failure(Issue::Offline.into(), after(250), 1000);
    assert_eq!(s.state.receipts, first);
    assert!(s.state.prior_ack);
    assert_eq!(s.state.last_ack, Some(after(150).wall));
    s.begin_attempt();
    s.pending(
        Selection {
            title: Title::Off,
            screen: Frame::Off,
        },
        after(5300),
    );
    s.success(ImageResult::None, after(5400));
    assert!(!s.state.prior_ack);
    assert_eq!(s.state.last_ack, Some(after(5400).wall));
    assert!(!s.state.before_report);
    assert_eq!(&s.state.receipts[1..], first.as_slice());
    s.begin_attempt();
    s.failure(Issue::Denied.into(), after(15000), 1000);
    assert!(s.state.before_report && !s.state.prior_ack);
    assert_eq!(s.state.last_ack, Some(after(5400).wall));
    s.forget_local();
    assert!(!s.state.before_report);
}

#[test]
fn startup_refresh_clears_obsolete_ownership_and_read_errors() {
    let mut session = linked();
    for reading in [
        Ok(true),
        Err(StartupProblem::Other),
        Err(StartupProblem::Unavailable),
        Ok(false),
        Ok(true),
    ] {
        session.set_startup(reading);
        let snapshot = session.snapshot(START);
        assert_eq!(snapshot.startup, reading == Ok(true));
        assert_eq!(snapshot.startup_problem, reading.err());
        assert!(!snapshot.storage_warning);
    }
}

#[test]
fn startup_problem_wire_is_optional_and_contains_only_a_category() {
    let original = serde_json::to_value(linked().snapshot(START)).unwrap();
    assert!(!original.as_object().unwrap().contains_key("startupProblem"));
    for category in ["other", "unavailable"] {
        let mut value = original.clone();
        value["startupProblem"] = category.into();
        let snapshot: Snapshot = serde_json::from_value(value.clone()).unwrap();
        assert!(!snapshot.startup);
        assert_eq!(serde_json::to_value(snapshot).unwrap(), value);
    }
    let mut invalid = original;
    invalid["startupProblem"] = "private path".into();
    assert!(serde_json::from_value::<Snapshot>(invalid).is_err());
}
