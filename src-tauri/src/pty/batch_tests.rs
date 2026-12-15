use super::*;
use std::thread;
use std::time::Duration;

#[test]
fn single_chunk_after_an_idle_period_flushes_before_the_window_elapses() {
    let (tx, rx) = mpsc::channel();
    let (flushed_tx, flushed_rx) = mpsc::channel();
    let window = Duration::from_millis(500);
    let handle = thread::spawn(move || {
        drain_batched_with(rx, window, FLUSH_BYTES, |batch| {
            let _ = flushed_tx.send(batch);
        })
    });

    tx.send(b"x".to_vec()).unwrap();
    let first = flushed_rx
        .recv_timeout(Duration::from_millis(250))
        .expect("idle chunk must flush on the leading edge before the window elapses");
    assert_eq!(first, b"x".to_vec());

    drop(tx);
    handle.join().expect("batcher thread");
}

#[test]
fn isolated_chunk_flushes_without_waiting_for_more_and_a_later_chunk_stays_separate() {
    let (tx, rx) = mpsc::sync_channel(8);
    let (flushed_tx, flushed_rx) = mpsc::channel();
    let handle = thread::spawn(move || {
        drain_batched_with(rx, Duration::from_millis(20), 4096, |batch| {
            let _ = flushed_tx.send(batch);
        })
    });

    tx.send(b"a".to_vec()).unwrap();
    let first = flushed_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("an isolated chunk must flush without more input");
    assert_eq!(first, b"a".to_vec());

    tx.send(b"b".to_vec()).unwrap();
    drop(tx);
    handle.join().expect("batcher thread");

    let rest: Vec<Vec<u8>> = flushed_rx.try_iter().collect();
    assert_eq!(
        rest,
        vec![b"b".to_vec()],
        "a chunk sent after a flush must not join the already-dispatched batch"
    );
}

#[test]
fn chunks_arriving_inside_a_recent_flush_window_coalesce() {
    let (tx, rx) = mpsc::channel();
    let (flushed_tx, flushed_rx) = mpsc::channel();
    let handle = thread::spawn(move || {
        drain_batched_with(rx, Duration::from_secs(5), FLUSH_BYTES, |batch| {
            let _ = flushed_tx.send(batch);
        })
    });

    tx.send(b"a".to_vec()).unwrap();
    let first = flushed_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("leading-edge chunk");
    assert_eq!(first, b"a".to_vec());

    tx.send(b"b".to_vec()).unwrap();
    tx.send(b"c".to_vec()).unwrap();
    drop(tx);
    handle.join().expect("batcher thread");

    let rest: Vec<Vec<u8>> = flushed_rx.try_iter().collect();
    assert_eq!(rest, vec![b"bc".to_vec()]);
}

#[test]
fn coalescing_window_expires_after_the_flush_window() {
    let flushed = Instant::now();
    let window = Duration::from_millis(8);
    assert_eq!(
        coalescing_deadline(Some(flushed), flushed, window),
        Some(flushed + window)
    );
    assert_eq!(
        coalescing_deadline(Some(flushed), flushed + window / 2, window),
        Some(flushed + window)
    );
    assert_eq!(
        coalescing_deadline(Some(flushed), flushed + window, window),
        None
    );
    assert_eq!(
        coalescing_deadline(Some(flushed), flushed + window * 2, window),
        None
    );
    assert_eq!(coalescing_deadline(None, flushed, window), None);
}
