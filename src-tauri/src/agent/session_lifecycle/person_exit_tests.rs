use super::testing::RecordingSink;
use super::*;

#[test]
fn a_clean_exit_of_a_person_driven_harness_suspends_the_node() {
    let sink = RecordingSink::new();
    on_pty_eof_suspended(&sink, 7, None).unwrap();
    assert_eq!(*sink.writes(), vec![(7, SessionStatus::Suspended)]);
    let events = sink.lifecycle_changed();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].kind, LifecycleKind::SessionExited);
    assert_eq!(events[0].status, SessionStatus::Suspended);
    assert_eq!(events[0].cleared_session_id, None);

    let sink = RecordingSink::new();
    on_pty_eof_suspended(&sink, 7, Some("chat-1")).unwrap();
    assert_eq!(
        sink.lifecycle_changed()[0].cleared_session_id.as_deref(),
        Some("chat-1")
    );
}

#[test]
fn a_kill_suspends_a_person_driven_harness_and_idles_the_rest() {
    let sink = RecordingSink::new();
    on_killed(&sink, 7, true).unwrap();
    assert_eq!(*sink.writes(), vec![(7, SessionStatus::Suspended)]);

    let sink = RecordingSink::new();
    on_killed(&sink, 7, false).unwrap();
    assert_eq!(*sink.writes(), vec![(7, SessionStatus::Idle)]);
}
