use super::*;

fn new_heartbeat() -> Heartbeat {
    Heartbeat {
        last_ping: None,
        document_visible: false,
        visible_since: None,
        reported: false,
        ipc_in_flight: Vec::new(),
        renderer_health: None,
    }
}

#[test]
fn reports_once_after_fifteen_seconds_and_rearms_on_the_next_heartbeat() {
    let mut heartbeat = new_heartbeat();
    let start = Instant::now();
    let at = |seconds| start + Duration::from_secs(seconds);
    assert!(heartbeat.check(at(60), None, true).is_none());

    heartbeat.renderer_health = Some("RENDER_DIAG dom=1234".into());
    heartbeat.ping(start, true, vec!["get_meshes".into(), "bad\nname".into()]);
    assert!(heartbeat.check(start, None, true).is_none());
    assert!(heartbeat.check(at(15), None, true).is_none());
    let hang = heartbeat.check(at(16), None, true).unwrap();
    assert_eq!(hang.heartbeat_age, Duration::from_secs(16));
    assert_eq!(
        hang.renderer_health.as_deref(),
        Some("RENDER_DIAG dom=1234")
    );
    assert_eq!(hang.ipc_in_flight, ["get_meshes"]);
    assert!(heartbeat.check(at(30), None, true).is_none());

    heartbeat.ping(at(31), true, vec![]);
    let next_hang = heartbeat.check(at(47), None, true).unwrap();
    assert!(next_hang.ipc_in_flight.is_empty());
}

#[test]
fn visibility_and_host_suspension_restart_the_grace_period() {
    let mut heartbeat = new_heartbeat();
    let start = Instant::now();
    let at = |seconds| start + Duration::from_secs(seconds);
    heartbeat.ping(start, false, vec![]);
    assert!(heartbeat.check(at(20), Some(false), true).is_none());
    assert!(heartbeat.check(at(40), Some(true), true).is_none());
    assert!(heartbeat.check(at(54), Some(true), true).is_none());
    assert!(heartbeat.check(at(70), Some(true), false).is_none());
    assert!(heartbeat.check(at(85), Some(true), true).is_none());
    assert!(heartbeat.check(at(86), Some(true), true).is_some());
    assert!(heartbeat.check(at(87), Some(false), true).is_none());
    assert!(heartbeat.check(at(90), Some(true), true).is_none());
    assert!(heartbeat.check(at(110), Some(true), true).is_none());

    heartbeat.ping(at(111), false, vec![]);
    assert!(heartbeat.check(at(130), None, true).is_none());
}
