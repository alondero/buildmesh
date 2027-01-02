use super::*;
use crate::services::transcript_reader::uplink::{UplinkStep, UplinkStepKind};

const NOW: i64 = 10_000_000;

fn printing(running_for: i64) -> Signals {
    Signals {
        running: true,
        output_quiet: Some(200),
        running_for,
    }
}

fn recorded(age: i64) -> Result<Recorded, Failed> {
    Ok(Recorded {
        age,
        mid_step: false,
        malformed: false,
    })
}

fn failed(reason: UnavailableReason, lasted: i64) -> Result<Recorded, Failed> {
    Err(Failed { reason, lasted })
}

#[test]
fn printing_without_recording_falls_behind() {
    let long = BEHIND_AFTER_MS + 1;
    assert_eq!(sync(printing(long), recorded(long)), UplinkSync::Behind);
    assert_eq!(
        sync(printing(long), recorded(1_000)),
        UplinkSync::Following,
        "the transcript is moving"
    );
    assert_eq!(
        sync(printing(1_000), recorded(long)),
        UplinkSync::Following,
        "an old transcript says nothing about a turn that just started"
    );
    assert_eq!(
        sync(printing(long), recorded(BEHIND_AFTER_MS)),
        UplinkSync::Following,
        "long thinking, a long step or a harness that saves a turn at its end"
    );
}

#[test]
fn records_the_reader_cannot_parse_are_drift_sooner_unless_a_step_is_open() {
    let age = BEHIND_MALFORMED_AFTER_MS + 1;
    let read = |mid_step| {
        Ok(Recorded {
            age,
            mid_step,
            malformed: true,
        })
    };
    assert_eq!(sync(printing(age), read(false)), UplinkSync::Behind);
    assert_eq!(sync(printing(age), read(true)), UplinkSync::Following);
}

#[test]
fn a_store_that_grows_without_new_turns_is_not_progress() {
    let mut watch = Watch::default();
    let mut frozen = projection(2);
    frozen.updated_at_ms = Some(NOW - 5_000);
    assert_eq!(watch.observe(Ok(&frozen), NOW).unwrap().age, 5_000);
    let later = NOW + BEHIND_AFTER_MS;
    frozen.updated_at_ms = Some(later);
    assert_eq!(
        watch.observe(Ok(&frozen), later).unwrap().age,
        BEHIND_AFTER_MS + 5_000,
        "another session wrote to the store, or this one wrote records nobody can read"
    );
    frozen.revision = "r2".to_string();
    assert_eq!(watch.observe(Ok(&frozen), later + 10).unwrap().age, 0);
}

#[test]
fn one_torn_read_is_not_drift_and_a_lasting_one_is() {
    let mut watch = Watch::default();
    let torn = UnavailableReason::ShapeChanged;
    let at = |watch: &mut Watch, now| sync(printing(0), watch.observe(Err(torn), now));
    assert_eq!(at(&mut watch, NOW), UplinkSync::Following);
    assert!(watch.observe(Ok(&projection(1)), NOW + 1_500).is_ok());
    assert_eq!(at(&mut watch, NOW + 5_000), UplinkSync::Following);
    assert_eq!(at(&mut watch, NOW + 10_000), UplinkSync::Unreadable);
    assert_eq!(
        at(&mut watch, NOW + 600_000),
        UplinkSync::Following,
        "the view was closed in between"
    );
}

#[test]
fn quiet_idle_and_stopped_agents_are_never_behind() {
    let old = recorded(BEHIND_AFTER_MS * 2);
    for signals in [
        Signals {
            output_quiet: Some(OUTPUT_ACTIVE_MS),
            ..printing(NOW)
        },
        Signals {
            output_quiet: None,
            ..printing(NOW)
        },
        Signals {
            running: false,
            ..printing(NOW)
        },
    ] {
        assert_eq!(sync(signals, old), UplinkSync::Following);
        assert_eq!(
            sync(signals, failed(UnavailableReason::NoTranscript, 0)),
            UplinkSync::Following
        );
    }
}

#[test]
fn a_missing_transcript_gets_time_to_appear_and_a_broken_one_says_so() {
    for reason in [
        UnavailableReason::NoSession,
        UnavailableReason::NoTranscript,
        UnavailableReason::Empty,
    ] {
        assert_eq!(
            sync(printing(1_000), failed(reason, 0)),
            UplinkSync::Following
        );
        assert_eq!(
            sync(printing(MISSING_AFTER_MS + 1), failed(reason, 0)),
            UplinkSync::Behind
        );
    }
    for reason in [
        UnavailableReason::ShapeChanged,
        UnavailableReason::Unreadable,
    ] {
        assert_eq!(
            sync(printing(0), failed(reason, UNREADABLE_AFTER_MS)),
            UplinkSync::Unreadable
        );
    }
    assert_eq!(
        sync(printing(NOW), failed(UnavailableReason::Unsupported, 0)),
        UplinkSync::Following
    );
}

fn projection(count: usize) -> Projection {
    Projection {
        entries: (0..count)
            .map(|index| UplinkEntry::Work {
                key: format!("key{index}"),
                steps: vec![UplinkStep {
                    tool: "Bash".to_string(),
                    kind: UplinkStepKind::Command,
                    target: Some("npm test".to_string()),
                    diff: None,
                    detail: None,
                }],
            })
            .collect(),
        revision: "r1".to_string(),
        has_earlier: false,
        updated_at_ms: Some(NOW),
        mid_step: true,
        malformed: false,
    }
}

fn read(request: UplinkRequest) -> NodeUplink {
    let node = AgentNode {
        id: 7,
        provider: "codex".to_string(),
        ..Default::default()
    };
    compose(&node, &request, Ok(&projection(5)), recorded(0), None, NOW)
}

#[test]
fn a_client_gets_only_what_it_lacks() {
    let whole = read(UplinkRequest::default());
    assert_eq!((whole.entries.len(), whole.since), (5, None));

    let current = read(UplinkRequest {
        revision: Some("r1".to_string()),
        ..Default::default()
    });
    assert!(current.unchanged && current.entries.is_empty());

    let tail = read(UplinkRequest {
        revision: Some("r0".to_string()),
        since: Some("key3".to_string()),
        ..Default::default()
    });
    assert_eq!(tail.since.as_deref(), Some("key3"));
    assert_eq!(tail.entries.len(), 2);

    let lost = read(UplinkRequest {
        since: Some("gone".to_string()),
        ..Default::default()
    });
    assert_eq!((lost.entries.len(), lost.since), (5, None));
}

#[test]
fn file_matches_put_names_before_folders_and_keep_changed_files_first() {
    let files = [
        "src/new/app.ts",
        "app/main.rs",
        "docs/the-app.md",
        "src/app.rs",
    ]
    .map(String::from)
    .to_vec();
    assert_eq!(
        rank_files(files.clone(), "APP"),
        [
            "src/new/app.ts",
            "src/app.rs",
            "docs/the-app.md",
            "app/main.rs"
        ]
    );
    assert_eq!(rank_files(files.clone(), "src\\app"), ["src/app.rs"]);
    assert_eq!(rank_files(files.clone(), "").len(), 4);
    assert!(rank_files(files, "nothing").is_empty());
}

#[test]
fn a_message_is_called_queued_only_while_the_agent_is_working() {
    let sent = |prior_status, submitted| {
        delivery(
            drive::Verdict::Unverified,
            Some(drive::SentPrompt {
                prior_status,
                submitted,
            }),
        )
    };
    assert_eq!(sent(SessionStatus::Running, true), UplinkDelivery::Queued);
    assert_eq!(
        sent(SessionStatus::AwaitingInput, true),
        UplinkDelivery::Taken
    );
    assert_eq!(sent(SessionStatus::Idle, true), UplinkDelivery::Taken);
    assert_eq!(sent(SessionStatus::Ready, true), UplinkDelivery::Taken);
    for status in [SessionStatus::Running, SessionStatus::Ready] {
        assert_eq!(
            sent(status, false),
            UplinkDelivery::Unconfirmed,
            "typed into the terminal but never submitted"
        );
    }
    assert_eq!(
        delivery(drive::Verdict::Delivered, None),
        UplinkDelivery::Taken
    );
    assert_eq!(
        delivery(drive::Verdict::Unverified, None),
        UplinkDelivery::Unconfirmed
    );
}
