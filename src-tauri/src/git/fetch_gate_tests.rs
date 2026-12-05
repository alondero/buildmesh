// Sibling test suite for the owning module. The suite lives in its own
// file so the production module keeps only the declaration below — the
// repo's rust-test-layout gate requires it.
//
// These tests assert *mechanisms* (counters, channel rendezvous), not
// wall-clock budgets (issue #2049): every wait is a `recv_timeout` on a
// channel the peer sends on, with a generous bound that only expires on a
// genuine deadlock.

use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

/// The capacity cannot exceed the configured total, however many callers
/// ask at once — the issue #2969 acceptance fixture: several slow/hung
/// fetches must never exceed the cap.
#[test]
fn concurrent_fetches_cannot_exceed_the_cap() {
    const CAP: usize = 2;
    const CALLERS: usize = 6;

    let gate = FetchGate::with_capacities(CAP, 1);
    let in_flight = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let release = Arc::new((std::sync::Mutex::new(false), std::sync::Condvar::new()));

    let mut handles = Vec::new();
    for _ in 0..CALLERS {
        let gate = Arc::clone(&gate);
        let in_flight = Arc::clone(&in_flight);
        let peak = Arc::clone(&peak);
        let release = Arc::clone(&release);
        handles.push(thread::spawn(move || {
            let Some(_permit) = gate.try_acquire(FetchPriority::Foreground) else {
                return;
            };
            let now_inside = in_flight.fetch_add(1, Ordering::SeqCst) + 1;
            peak.fetch_max(now_inside, Ordering::SeqCst);
            // Hold the permit until the test releases everyone.
            let mut released = release.0.lock().unwrap();
            while !*released {
                let (guard, _) = release
                    .1
                    .wait_timeout(released, Duration::from_secs(5))
                    .unwrap();
                released = guard;
            }
            drop(released);
            in_flight.fetch_sub(1, Ordering::SeqCst);
        }));
    }

    // Deterministic settle: poll the gate's own stats until both slots are
    // taken (the mechanism), rather than guessing a sleep duration.
    let deadline = Instant::now() + Duration::from_secs(5);
    while gate.stats().0 < CAP {
        assert!(Instant::now() < deadline, "cap never filled");
        thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(
        gate.stats().0,
        CAP,
        "exactly the cap is running while the holders hold"
    );
    assert!(
        gate.try_acquire(FetchPriority::Foreground).is_none(),
        "a further foreground caller must be refused while the gate is full"
    );

    *release.0.lock().unwrap() = true;
    release.1.notify_all();
    for handle in handles {
        handle.join().expect("holder thread panicked");
    }
    assert_eq!(gate.stats().0, 0, "every permit returns its slot on drop");
    assert!(
        peak.load(Ordering::SeqCst) <= CAP,
        "peak in-flight {} exceeded the cap {}",
        peak.load(Ordering::SeqCst),
        CAP
    );
}

/// A waiting foreground caller is admitted before a waiting background
/// caller when a slot frees — interactive work keeps priority over
/// background retries (issue #2969 acceptance).
#[test]
fn a_waiting_foreground_caller_is_admitted_before_a_waiting_background_one() {
    // Total 1: the slot is the whole contest.
    let gate = FetchGate::with_capacities(1, 1);
    let holder = gate
        .try_acquire(FetchPriority::Foreground)
        .expect("the gate starts empty");

    let (fg_tx, fg_rx) = mpsc::channel::<FetchPermit>();
    let (bg_tx, bg_rx) = mpsc::channel::<FetchPermit>();

    let gate_fg = Arc::clone(&gate);
    let fg = thread::spawn(move || {
        if let Some(permit) = gate_fg.acquire(FetchPriority::Foreground, Duration::from_secs(5)) {
            let _ = fg_tx.send(permit);
        }
    });
    let gate_bg = Arc::clone(&gate);
    let bg = thread::spawn(move || {
        if let Some(permit) = gate_bg.acquire(FetchPriority::Background, Duration::from_secs(5)) {
            let _ = bg_tx.send(permit);
        }
    });

    // Both waiters queued (mechanism poll on the gate's own counters).
    let deadline = Instant::now() + Duration::from_secs(5);
    while !(gate.stats().1 == 1 && gate.stats().2 == 1) {
        assert!(
            Instant::now() < deadline,
            "waiters never queued: {:?}",
            gate.stats()
        );
        thread::sleep(Duration::from_millis(5));
    }

    // A fresh background try must also defer behind the waiting foreground.
    assert!(
        gate.try_acquire(FetchPriority::Background).is_none(),
        "background work must not jump a waiting foreground caller"
    );

    drop(holder);

    let fg_permit = fg_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("the waiting foreground caller must be admitted first");
    assert!(
        bg_rx.try_recv().is_err(),
        "the background waiter must still be waiting while foreground holds the slot"
    );

    drop(fg_permit);
    let _bg_permit = bg_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("the background waiter takes the slot once foreground releases");

    fg.join().expect("foreground waiter panicked");
    bg.join().expect("background waiter panicked");
}

/// Background admissions are capped below the total even when slots are
/// free, so one mesh's periodic sync cannot crowd out foreground work.
#[test]
fn background_admissions_stop_at_the_background_share() {
    let gate = FetchGate::with_capacities(3, 1);
    let _background = gate
        .try_acquire(FetchPriority::Background)
        .expect("the first background fetch is admitted");
    assert!(
        gate.try_acquire(FetchPriority::Background).is_none(),
        "a second concurrent background fetch exceeds the background share"
    );
    assert!(
        gate.try_acquire(FetchPriority::Foreground).is_some(),
        "foreground work still has its slots"
    );
}

/// A bounded foreground wait that expires returns no permit (the caller
/// degrades through its best-effort path) and leaves no queue residue.
#[test]
fn a_timed_out_wait_leaves_no_queue_residue() {
    let gate = FetchGate::with_capacities(1, 1);
    let _holder = gate
        .try_acquire(FetchPriority::Foreground)
        .expect("the gate starts empty");
    let permit = gate.acquire(FetchPriority::Foreground, Duration::from_millis(100));
    assert!(
        permit.is_none(),
        "the wait must expire while the slot is held"
    );
    assert_eq!(
        gate.stats(),
        (1, 0, 0),
        "the expired waiter must leave the queue"
    );
}

/// The environment override parses defensively: garbage, zero and huge
/// values fall back to the default rather than uncapping the gate.
#[test]
fn the_concurrency_override_is_clamped() {
    assert_eq!(parse_fetch_concurrency(None), DEFAULT_FETCH_CONCURRENCY);
    assert_eq!(parse_fetch_concurrency(Some("2")), 2);
    assert_eq!(parse_fetch_concurrency(Some(" 4 ")), 4);
    assert_eq!(
        parse_fetch_concurrency(Some("0")),
        DEFAULT_FETCH_CONCURRENCY
    );
    assert_eq!(
        parse_fetch_concurrency(Some("999")),
        DEFAULT_FETCH_CONCURRENCY
    );
    assert_eq!(
        parse_fetch_concurrency(Some("nope")),
        DEFAULT_FETCH_CONCURRENCY
    );
    assert_eq!(background_capacity_for(3), 1);
    assert_eq!(background_capacity_for(6), 2);
    assert_eq!(background_capacity_for(0), 1);
}
