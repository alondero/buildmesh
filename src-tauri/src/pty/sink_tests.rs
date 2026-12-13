use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

fn collecting_channel(received: &Arc<Mutex<Vec<u8>>>) -> Channel<InvokeResponseBody> {
    let rec = received.clone();
    Channel::new(move |body| {
        if let InvokeResponseBody::Raw(bytes) = body {
            rec.lock().unwrap().extend_from_slice(&bytes);
        }
        Ok(())
    })
}

fn counting_channel(hits: &Arc<AtomicUsize>) -> Channel<InvokeResponseBody> {
    let h = hits.clone();
    Channel::new(move |_| {
        h.fetch_add(1, Ordering::SeqCst);
        Ok(())
    })
}

#[test]
fn circuit_buffered_colour_queries_do_not_inject_late_input() {
    let received = Arc::new(Mutex::new(Vec::new()));
    let sink = OutputSink::new();
    sink.send_owned(b"before\x1b]10;?".to_vec());
    sink.send_owned(b"\x1b\\middle\x1b]11;?\x07after\x1b[31mred\x1b[0m".to_vec());
    sink.set(collecting_channel(&received));
    assert_eq!(
        &*received.lock().unwrap(),
        b"beforemiddleafter\x1b[31mred\x1b[0m"
    );
    sink.send_owned(b"\x1b]10;?\x1b\\".to_vec());
    assert!(
        received.lock().unwrap().ends_with(b"\x1b]10;?\x1b\\"),
        "live terminal queries must still reach xterm"
    );
}

#[test]
fn circuit_buffered_colour_query_split_at_subscribe_does_not_reply_late() {
    let received = Arc::new(Mutex::new(Vec::new()));
    let sink = OutputSink::new();
    sink.send_owned(b"before\x1b]10;?".to_vec());
    sink.set(collecting_channel(&received));
    assert_eq!(&*received.lock().unwrap(), b"before");

    sink.send_owned(b"\x1b\\after".to_vec());
    assert_eq!(&*received.lock().unwrap(), b"beforeafter");

    sink.send_owned(b"\x1b]11;?\x07".to_vec());
    assert!(received.lock().unwrap().ends_with(b"\x1b]11;?\x07"));
}

#[test]
fn circuit_buffered_non_query_colour_osc_is_preserved_across_subscribe() {
    let received = Arc::new(Mutex::new(Vec::new()));
    let sink = OutputSink::new();
    sink.send_owned(b"before\x1b]10;".to_vec());
    sink.set(collecting_channel(&received));
    assert_eq!(&*received.lock().unwrap(), b"before");

    sink.send_owned(b"rgb:abab/cdcd/efef\x07after".to_vec());
    assert_eq!(
        &*received.lock().unwrap(),
        b"before\x1b]10;rgb:abab/cdcd/efef\x07after"
    );
}

#[test]
fn circuit_pending_colour_osc_prefix_survives_channel_replacement() {
    let first_received = Arc::new(Mutex::new(Vec::new()));
    let second_received = Arc::new(Mutex::new(Vec::new()));
    let sink = OutputSink::new();
    sink.send_owned(b"before\x1b]10;".to_vec());
    sink.set(collecting_channel(&first_received));
    assert_eq!(&*first_received.lock().unwrap(), b"before");

    sink.set(collecting_channel(&second_received));
    sink.send_owned(b"rgb:abab/cdcd/efef\x07after".to_vec());

    assert_eq!(&*first_received.lock().unwrap(), b"before");
    assert_eq!(
        &*second_received.lock().unwrap(),
        b"before\x1b]10;rgb:abab/cdcd/efef\x07after"
    );
}

#[test]
fn send_before_subscribe_flushes_in_order_on_register() {
    let received = Arc::new(Mutex::new(Vec::new()));
    let sink = OutputSink::new();
    sink.send_owned(b"hel".to_vec());
    sink.send_owned(b"lo".to_vec());
    sink.set(collecting_channel(&received));
    assert_eq!(&*received.lock().unwrap(), b"hello");
}

#[test]
fn send_after_subscribe_goes_to_channel_without_cloning_per_chunk() {
    let received = Arc::new(Mutex::new(Vec::new()));
    let sink = OutputSink::new();
    sink.set(collecting_channel(&received));
    sink.send_owned(b"ab".to_vec());
    sink.send_owned(b"cd".to_vec());
    assert_eq!(&*received.lock().unwrap(), b"abcd");
}

#[test]
fn reattached_live_agent_channel_replays_recent_output_before_new_bytes() {
    let first_received = Arc::new(Mutex::new(Vec::new()));
    let second_received = Arc::new(Mutex::new(Vec::new()));
    let id = crate::db::test_support::unique_synthetic_node_id();
    AGENT.register(id, collecting_channel(&first_received));
    let reader = AGENT.ensure(id);
    reader.send_owned(b"echo before-reload\r\n".to_vec());
    assert_eq!(&*first_received.lock().unwrap(), b"echo before-reload\r\n");

    AGENT.register(id, collecting_channel(&second_received));
    assert_eq!(&*second_received.lock().unwrap(), b"echo before-reload\r\n");

    reader.send_owned(b"after-reattach\r\n".to_vec());
    assert_eq!(
        &*second_received.lock().unwrap(),
        b"echo before-reload\r\nafter-reattach\r\n"
    );
    assert_eq!(&*first_received.lock().unwrap(), b"echo before-reload\r\n");
    AGENT.unregister(id);
}

#[test]
fn reattach_after_pending_flush_replays_pre_subscription_output() {
    let first_received = Arc::new(Mutex::new(Vec::new()));
    let second_received = Arc::new(Mutex::new(Vec::new()));
    let sink = OutputSink::new();
    sink.send_owned(b"boot before first attach\r\n".to_vec());
    sink.set(collecting_channel(&first_received));
    assert_eq!(
        &*first_received.lock().unwrap(),
        b"boot before first attach\r\n"
    );

    sink.set(collecting_channel(&second_received));
    assert_eq!(
        &*second_received.lock().unwrap(),
        b"boot before first attach\r\n"
    );
}

#[test]
fn reattach_replay_and_live_bytes_preserve_split_ansi_order() {
    let first_received = Arc::new(Mutex::new(Vec::new()));
    let second_received = Arc::new(Mutex::new(Vec::new()));
    let sink = OutputSink::new();
    sink.set(collecting_channel(&first_received));
    sink.send_owned(b"before-\x1b[31".to_vec());

    sink.set(collecting_channel(&second_received));
    sink.send_owned(b"mred\x1b[0m-after".to_vec());

    assert_eq!(
        &*second_received.lock().unwrap(),
        b"before-\x1b[31mred\x1b[0m-after"
    );
}

#[test]
fn complete_colour_query_is_not_replayed_as_late_input() {
    let first_received = Arc::new(Mutex::new(Vec::new()));
    let second_received = Arc::new(Mutex::new(Vec::new()));
    let sink = OutputSink::new();
    sink.set(collecting_channel(&first_received));
    sink.send_owned(b"before\x1b]10;?\x07after".to_vec());

    sink.set(collecting_channel(&second_received));

    assert_eq!(&*second_received.lock().unwrap(), b"beforeafter");
}

#[test]
fn device_attributes_query_is_not_replayed_as_late_input() {
    let first_received = Arc::new(Mutex::new(Vec::new()));
    let second_received = Arc::new(Mutex::new(Vec::new()));
    let sink = OutputSink::new();
    sink.set(collecting_channel(&first_received));
    sink.send_owned(b"before\x1b[cafter".to_vec());

    sink.set(collecting_channel(&second_received));

    assert_eq!(&*second_received.lock().unwrap(), b"beforeafter");
}

#[test]
fn live_query_after_completed_replay_prefix_reaches_xterm() {
    let first_received = Arc::new(Mutex::new(Vec::new()));
    let second_received = Arc::new(Mutex::new(Vec::new()));
    let sink = OutputSink::new();
    sink.set(collecting_channel(&first_received));
    sink.send_owned(b"before[".to_vec());

    sink.set(collecting_channel(&second_received));
    sink.send_owned(b"cafter[c".to_vec());

    assert_eq!(&*second_received.lock().unwrap(), b"beforeafter[c");
}

#[test]
fn split_live_query_after_completed_replay_prefix_reaches_xterm() {
    let first_received = Arc::new(Mutex::new(Vec::new()));
    let second_received = Arc::new(Mutex::new(Vec::new()));
    let sink = OutputSink::new();
    sink.set(collecting_channel(&first_received));
    sink.send_owned(b"before[".to_vec());

    sink.set(collecting_channel(&second_received));
    sink.send_owned(b"c[".to_vec());
    sink.send_owned(b"c".to_vec());

    assert_eq!(&*second_received.lock().unwrap(), b"before[c");
}

#[test]
fn unterminated_terminal_query_carryover_is_bounded_and_flushed() {
    let first_received = Arc::new(Mutex::new(Vec::new()));
    let second_received = Arc::new(Mutex::new(Vec::new()));
    let sink = OutputSink::new();
    sink.set(collecting_channel(&first_received));
    sink.send_owned(b"before]52;".to_vec());

    sink.set(collecting_channel(&second_received));
    assert_eq!(&*second_received.lock().unwrap(), b"before");

    sink.send_owned(vec![b'x'; super::TERMINAL_QUERY_PREFIX_CAP + 1]);

    assert_eq!(
        second_received.lock().unwrap().as_slice(),
        [
            b"before]52;".as_slice(),
            vec![b'x'; super::TERMINAL_QUERY_PREFIX_CAP + 1].as_slice()
        ]
        .concat()
    );
}

#[test]
fn device_attributes_query_split_at_reattach_is_not_completed_as_late_input() {
    let first_received = Arc::new(Mutex::new(Vec::new()));
    let second_received = Arc::new(Mutex::new(Vec::new()));
    let sink = OutputSink::new();
    sink.set(collecting_channel(&first_received));
    sink.send_owned(b"before\x1b[".to_vec());

    sink.set(collecting_channel(&second_received));
    sink.send_owned(b"cafter".to_vec());

    assert_eq!(&*second_received.lock().unwrap(), b"beforeafter");
}

#[test]
fn second_reattach_after_split_non_query_sequence_does_not_duplicate_prefix() {
    let first_received = Arc::new(Mutex::new(Vec::new()));
    let second_received = Arc::new(Mutex::new(Vec::new()));
    let third_received = Arc::new(Mutex::new(Vec::new()));
    let sink = OutputSink::new();
    sink.set(collecting_channel(&first_received));
    sink.send_owned(b"before-\x1b[31".to_vec());

    sink.set(collecting_channel(&second_received));
    sink.send_owned(b"mred\x1b[0m-after".to_vec());
    sink.set(collecting_channel(&third_received));

    assert_eq!(
        &*third_received.lock().unwrap(),
        b"before-\x1b[31mred\x1b[0m-after"
    );
}

#[test]
fn second_reattach_after_split_terminal_query_does_not_invent_escape_sequence() {
    let first_received = Arc::new(Mutex::new(Vec::new()));
    let second_received = Arc::new(Mutex::new(Vec::new()));
    let third_received = Arc::new(Mutex::new(Vec::new()));
    let sink = OutputSink::new();
    sink.set(collecting_channel(&first_received));
    sink.send_owned(b"before\x1b[".to_vec());

    sink.set(collecting_channel(&second_received));
    sink.send_owned(b"cafter".to_vec());
    sink.set(collecting_channel(&third_received));

    assert_eq!(&*third_received.lock().unwrap(), b"beforeafter");
}

#[test]
fn multi_chunk_incomplete_sequence_is_appended_to_continuity_once() {
    let first_received = Arc::new(Mutex::new(Vec::new()));
    let second_received = Arc::new(Mutex::new(Vec::new()));
    let third_received = Arc::new(Mutex::new(Vec::new()));
    let sink = OutputSink::new();
    sink.set(collecting_channel(&first_received));
    sink.send_owned(b"before\x1b]10;r".to_vec());

    sink.set(collecting_channel(&second_received));
    sink.send_owned(b"ed".to_vec());
    sink.send_owned(b"\x07after".to_vec());
    sink.set(collecting_channel(&third_received));

    assert_eq!(
        &*third_received.lock().unwrap(),
        b"before\x1b]10;red\x07after"
    );
}

#[test]
fn output_after_a_dead_channel_is_retained_for_reattach() {
    let second_received = Arc::new(Mutex::new(Vec::new()));
    let sink = OutputSink::new();
    sink.set(Channel::new(|_| Err(tauri::Error::FailedToReceiveMessage)));
    sink.send_owned(b"before-dead".to_vec());
    sink.send_owned(b"-while-hidden".to_vec());

    sink.set(collecting_channel(&second_received));

    assert_eq!(
        &*second_received.lock().unwrap(),
        b"before-dead-while-hidden"
    );
}

#[test]
fn reattach_waits_for_a_credit_blocked_producer_and_replays_its_accepted_bytes() {
    let first_received = Arc::new(Mutex::new(Vec::new()));
    let second_received = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::new(OutputSink::new());
    sink.set(collecting_channel(&first_received));
    for _ in 0..super::super::output_window::WINDOW_FRAMES {
        sink.send_owned(vec![1]);
    }

    let producer_sink = Arc::clone(&sink);
    let producer = std::thread::spawn(move || {
        producer_sink.send_owned(b"in-flight".to_vec());
    });
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while sink.continuity.snapshot().len() < super::super::output_window::WINDOW_FRAMES + 9 {
        assert!(
            std::time::Instant::now() < deadline,
            "the blocked producer did not accept its batch into continuity"
        );
        std::thread::yield_now();
    }

    sink.set(collecting_channel(&second_received));
    producer.join().unwrap();

    let mut expected = vec![1; super::super::output_window::WINDOW_FRAMES];
    expected.extend_from_slice(b"in-flight");
    assert_eq!(&*second_received.lock().unwrap(), &expected);
}

#[test]
fn continuity_replay_is_bounded_to_the_recent_tail() {
    let first_received = Arc::new(Mutex::new(Vec::new()));
    let second_received = Arc::new(Mutex::new(Vec::new()));
    let sink = OutputSink::new();
    sink.set(collecting_channel(&first_received));
    let payload: Vec<u8> = (0..(super::super::continuity::CONTINUITY_CAP + 8192) as u32)
        .map(|index| ((index % 94) + 32) as u8)
        .collect();
    sink.send_owned(payload.clone());

    sink.set(collecting_channel(&second_received));

    let expected_tail = &payload[payload.len() - super::super::continuity::CONTINUITY_CAP..];
    assert_eq!(second_received.lock().unwrap().as_slice(), expected_tail);
}

#[test]
fn closed_sink_drops_further_sends() {
    let received = Arc::new(Mutex::new(Vec::new()));
    let sink = OutputSink::new();
    sink.set(collecting_channel(&received));
    sink.send_owned(b"keep".to_vec());
    sink.close();
    sink.send_owned(b"drop".to_vec());
    assert_eq!(&*received.lock().unwrap(), b"keep");
}

#[test]
fn ensure_returns_the_same_arc_for_a_session() {
    let id = crate::db::test_support::unique_synthetic_node_id();
    let a = AGENT.ensure(id);
    let b = AGENT.ensure(id);
    assert!(Arc::ptr_eq(&a, &b));
    AGENT.unregister(id);
}

#[test]
fn register_replaces_previous_channel() {
    let first_hits = Arc::new(AtomicUsize::new(0));
    let second_hits = Arc::new(AtomicUsize::new(0));
    let id = crate::db::test_support::unique_synthetic_node_id();
    AGENT.register(id, counting_channel(&first_hits));
    AGENT.register(id, counting_channel(&second_hits));
    AGENT.ensure(id).send_owned(b"x".to_vec());
    assert_eq!(first_hits.load(Ordering::SeqCst), 0);
    assert_eq!(second_hits.load(Ordering::SeqCst), 1);
    AGENT.unregister(id);
}

#[test]
fn unregister_is_idempotent() {
    let id = crate::db::test_support::unique_synthetic_node_id();
    let sink = AGENT.ensure(id);
    AGENT.unregister(id);
    AGENT.unregister(id);
    sink.send_owned(b"x".to_vec()); // closed — no panic
}

#[test]
fn replacement_reader_reuses_the_live_channel() {
    // Retry / resume / regenerate (agent) or a replacement Build/Run
    // reader call `ensure`. That must be the same Live sink the
    // terminal already subscribed, not a fresh Pending buffer the
    // frontend never sees.
    let received = Arc::new(Mutex::new(Vec::new()));
    let id = crate::db::test_support::unique_synthetic_node_id();
    BUILD_RUN.register(id, collecting_channel(&received));
    let first_reader = BUILD_RUN.ensure(id);
    first_reader.send_owned(b"boot".to_vec());

    let replacement_reader = BUILD_RUN.ensure(id);
    assert!(
        Arc::ptr_eq(&first_reader, &replacement_reader),
        "a new process incarnation must reuse the session-scoped sink"
    );
    replacement_reader.send_owned(b"-ok".to_vec());
    assert_eq!(&*received.lock().unwrap(), b"boot-ok");
    BUILD_RUN.unregister(id);
}

#[test]
fn unregister_starts_a_fresh_pending_sink() {
    let first = Arc::new(Mutex::new(Vec::new()));
    let second = Arc::new(Mutex::new(Vec::new()));
    let id = crate::db::test_support::unique_synthetic_node_id();
    BUILD_RUN.register(id, collecting_channel(&first));
    BUILD_RUN.unregister(id);

    BUILD_RUN.ensure(id).send_owned(b"late".to_vec());
    assert!(
        first.lock().unwrap().is_empty(),
        "bytes after unregister must not reach the disposed Channel"
    );

    BUILD_RUN.register(id, collecting_channel(&second));
    assert_eq!(
        &*second.lock().unwrap(),
        b"late",
        "ensure after unregister is a new Pending sink flushed on the next subscribe"
    );
    BUILD_RUN.unregister(id);
}

#[test]
fn agent_and_build_run_maps_do_not_cross_talk() {
    // Same numeric id, two surfaces. The reason the maps are separate.
    let id = crate::db::test_support::unique_synthetic_node_id();
    let agent_got = Arc::new(Mutex::new(Vec::new()));
    let build_got = Arc::new(Mutex::new(Vec::new()));
    AGENT.register(id, collecting_channel(&agent_got));
    BUILD_RUN.register(id, collecting_channel(&build_got));

    AGENT.ensure(id).send_owned(b"agent".to_vec());
    BUILD_RUN.ensure(id).send_owned(b"build".to_vec());

    assert_eq!(&*agent_got.lock().unwrap(), b"agent");
    assert_eq!(&*build_got.lock().unwrap(), b"build");
    AGENT.unregister(id);
    BUILD_RUN.unregister(id);
}

#[test]
fn pending_buffer_truncates_to_cap_without_panicking_or_reordering() {
    // Reproduces the noisy-build-pre-mount scenario: a batcher pushes
    // chunks well past PENDING_CAP before the frontend subscribes.
    // The retained tail must be the LAST PENDING_CAP bytes in arrival
    // order, with no panic, no deadlock, and no interleaving between
    // chunks that arrived in separate send_owned calls.
    let id = crate::db::test_support::unique_synthetic_node_id();
    let sink = OutputSink::new();
    let chunk = vec![0xAB_u8; 64 * 1024]; // 64 KiB -- typical batcher batch
    let chunk_count = (PENDING_CAP / chunk.len()) + 8; // ~overflow by 8 chunks
    for n in 0..chunk_count {
        // Stamp each chunk with its index in the low byte of its tail so
        // we can detect reordering after truncation.
        let mut stamped = chunk.clone();
        let last = stamped.len() - 1;
        stamped[last] = n as u8;
        sink.send_owned(stamped);
    }

    let received = Arc::new(Mutex::new(Vec::new()));
    sink.set(collecting_channel(&received));
    let live = match &*sink.inner.read() {
        SinkState::Live(live) => Arc::clone(live),
        _ => panic!("expected live sink"),
    };
    for sequence in 1..=(PENDING_CAP / super::super::output_window::FRAME_BYTES) as u64 {
        live.window.acknowledge(sequence);
    }

    let got = received.lock().unwrap().clone();
    assert_eq!(
        got.len(),
        PENDING_CAP,
        "subscription flush must deliver exactly the kept tail, no more"
    );
    // First retained byte must come from a mid-stream chunk (the leading
    // bytes of the very first chunks were dropped). We can verify
    // ordering by walking the trailing stamp and asserting the indexes
    // are strictly ascending and contiguous.
    let stamps: Vec<u8> = got
        .iter()
        .copied()
        .filter(|b| *b < chunk_count as u8)
        .collect();
    assert!(
        stamps.windows(2).all(|w| w[0] < w[1]),
        "chunk stamps must remain in arrival order after truncation"
    );
    // The first stamp is the lowest non-dropped chunk index. Its
    // preceding bytes (all 0xAB except the last) must be the bulk of
    // the chunk -- the truncation can only have lopped off whole
    // chunks plus possibly a partial tail of one.
    assert!(
        stamps[0] >= (chunk_count - (PENDING_CAP / chunk.len()) - 1) as u8,
        "truncation must not retain more than PENDING_CAP worth of chunks"
    );

    BUILD_RUN.unregister(id);
}

#[test]
fn pending_buffer_single_chunk_larger_than_cap_keeps_only_its_tail() {
    // A single oversize send (e.g. one mega-payload from a noisy tool)
    // must keep the LAST PENDING_CAP bytes of that single chunk --
    // dropping the leading bytes, not the trailing ones.
    let id = crate::db::test_support::unique_synthetic_node_id();
    let sink = OutputSink::new();
    let big: Vec<u8> = (0..(PENDING_CAP * 2) as u32)
        .map(|i| ((i % 94) + 32) as u8)
        .collect();
    sink.send_owned(big.clone());

    let received = Arc::new(Mutex::new(Vec::new()));
    sink.set(collecting_channel(&received));
    let live = match &*sink.inner.read() {
        SinkState::Live(live) => Arc::clone(live),
        _ => panic!("expected live sink"),
    };
    for sequence in 1..=(PENDING_CAP / super::super::output_window::FRAME_BYTES) as u64 {
        live.window.acknowledge(sequence);
    }

    let got = received.lock().unwrap().clone();
    assert_eq!(got.len(), PENDING_CAP);
    let expected_tail: Vec<u8> = big[big.len() - PENDING_CAP..].to_vec();
    assert_eq!(
        got, expected_tail,
        "single oversize chunk must retain only its trailing PENDING_CAP bytes"
    );

    BUILD_RUN.unregister(id);
}

#[test]
fn set_on_closed_sink_does_not_resurrect_into_live() {
    // Closed is documented terminal. A subsequent set() (e.g. a stale
    // subscribe callback landing after disposal) must NOT bring the
    // sink back to Live and leak bytes through the new channel.
    let received = Arc::new(Mutex::new(Vec::new()));
    let sink = OutputSink::new();
    sink.set(collecting_channel(&received));
    sink.send_owned(b"keep".to_vec());
    sink.close();
    sink.set(collecting_channel(&received)); // must be a no-op
    sink.send_owned(b"drop".to_vec());
    assert_eq!(
        &*received.lock().unwrap(),
        b"keep",
        "set on a closed sink must not transition back to Live"
    );
}

#[test]
fn stale_acknowledgement_and_teardown_cannot_change_replacement_or_sibling() {
    let maps = OutputSinks::new();
    let old = counting_channel(&Arc::new(AtomicUsize::new(0)));
    let old_id = old.id();
    maps.register(42, old);
    let hits = Arc::new(AtomicUsize::new(0));
    let channel = counting_channel(&hits);
    let channel_id = channel.id();
    maps.register(42, channel);
    for _ in 0..super::super::output_window::WINDOW_FRAMES {
        maps.ensure(42).send_owned(vec![1]);
    }
    maps.acknowledge(42, old_id, 8);
    maps.acknowledge(99, channel_id, 8);
    maps.unregister_channel(42, old_id);
    let sink = maps.ensure(42);
    let live = match &*sink.inner.read() {
        SinkState::Live(live) => Arc::clone(live),
        _ => panic!("replacement was torn down"),
    };
    assert_eq!(live.window.id(), channel_id);
    maps.unregister_channel(42, channel_id);
    assert!(matches!(&*sink.inner.read(), SinkState::Closed));
}

#[test]
fn killing_a_process_releases_its_batched_queue_without_closing_the_terminal() {
    use crate::pty::batch;
    use std::sync::mpsc;
    use std::time::Duration;
    let sink = Arc::new(OutputSink::new());
    let (sent_tx, sent_rx) = mpsc::channel();
    let channel = Channel::new(move |body| {
        if let InvokeResponseBody::Raw(bytes) = body {
            sent_tx.send(bytes).unwrap();
        }
        Ok(())
    });
    let channel_id = channel.id();
    sink.set(channel);
    // Exhaust the Channel window before running multiple process incarnations.
    for _ in 0..super::super::output_window::WINDOW_FRAMES {
        sink.send_owned(vec![1]);
    }
    for _ in 0..20 {
        let producer = sink.producer(Arc::new(AtomicBool::new(false)));
        let batch_producer = producer.clone();
        let (started_tx, started_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        let thread = std::thread::spawn(move || {
            batch::with_batcher(
                move |bytes| batch_producer.send_owned(bytes),
                |tx| {
                    started_tx.send(()).unwrap();
                    for _ in 0..batch::QUEUE_CAP * 2 {
                        if tx.send(vec![2; batch::PTY_READ_BUF]).is_err() {
                            break;
                        }
                    }
                },
            );
            done_tx.send(()).unwrap();
        });
        started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        producer.cancel();
        done_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        thread.join().unwrap();
    }
    assert_eq!(
        sent_rx.try_iter().count(),
        super::super::output_window::WINDOW_FRAMES,
        "cancelled output entered the Channel"
    );
    let live = match &*sink.inner.read() {
        SinkState::Live(live) => Arc::clone(live),
        _ => panic!("process kill disposed the terminal"),
    };
    assert_eq!(live.window.id(), channel_id);
    live.window
        .acknowledge(super::super::output_window::WINDOW_FRAMES as u64);
    let replacement = sink.producer(Arc::new(AtomicBool::new(false)));
    replacement.send_owned(b"replacement".to_vec());
    assert_eq!(
        sent_rx.recv_timeout(Duration::from_secs(5)).unwrap(),
        b"replacement"
    );
}

#[test]
fn registration_racing_old_teardown_preserves_the_replacement() {
    use std::sync::Barrier;
    let maps = Arc::new(OutputSinks::new());
    for _ in 0..128 {
        let old = counting_channel(&Arc::new(AtomicUsize::new(0)));
        let old_id = old.id();
        maps.register(42, old);
        let replacement = counting_channel(&Arc::new(AtomicUsize::new(0)));
        let replacement_id = replacement.id();
        let barrier = Arc::new(Barrier::new(2));
        let teardown_maps = Arc::clone(&maps);
        let teardown_barrier = Arc::clone(&barrier);
        let thread = std::thread::spawn(move || {
            teardown_barrier.wait();
            teardown_maps.unregister_channel(42, old_id);
        });
        barrier.wait();
        maps.register(42, replacement);
        thread.join().unwrap();
        let sink = maps.ensure(42);
        assert!(
            matches!(&*sink.inner.read(), SinkState::Live(live) if live.window.id() == replacement_id)
        );
    }
}
