use std::sync::mpsc::{self, RecvTimeoutError, TryRecvError};
use std::time::{Duration, Instant};

/// Size of the `read()` buffer in `pump_pty_output`. A build-storm fill
/// returns up to this many bytes in one OS read.
pub const PTY_READ_BUF: usize = 8192;

pub const FLUSH_BYTES: usize = PTY_READ_BUF * 4;

pub const FLUSH_WINDOW: Duration = Duration::from_millis(8);

/// Bound on the reader→batcher queue. The sender blocks when full, which
/// is the same natural backpressure the pre-#1385 reader got by doing
/// `emit` inline: a stalled IPC path fills the PTY, the agent blocks,
/// memory stays bounded. 256 × 8 KiB reads ≈ 2 MiB worst case.
pub const QUEUE_CAP: usize = 256;

/// Drain `rx` and call `on_batch` with coalesced chunks using the
/// production window and size thresholds.
pub fn drain_batched(rx: mpsc::Receiver<Vec<u8>>, on_batch: impl FnMut(Vec<u8>)) {
    drain_batched_with(rx, FLUSH_WINDOW, FLUSH_BYTES, on_batch);
}

/// Run `body` as the PTY-reader producer, then drop the sender and join
/// the batcher.
///
/// `drain_batched` blocks on `recv()` until **every** `SyncSender` is
/// dropped. Joining the batcher while the reader still holds `tx` is a
/// deadlock on every PTY exit (the reader waits for the batcher, the
/// batcher waits for `Disconnected`). This helper is the only legal
/// pairing of "pump then join".
pub fn with_batcher(
    on_batch: impl FnMut(Vec<u8>) + Send + 'static,
    body: impl FnOnce(&mpsc::SyncSender<Vec<u8>>),
) {
    let (tx, rx) = mpsc::sync_channel(QUEUE_CAP);
    let batcher = std::thread::spawn(move || drain_batched(rx, on_batch));
    body(&tx);
    drop(tx);
    let _ = batcher.join();
}

fn coalescing_deadline(
    last_flush: Option<Instant>,
    now: Instant,
    window: Duration,
) -> Option<Instant> {
    match last_flush {
        Some(flushed) if now.saturating_duration_since(flushed) < window => Some(flushed + window),
        _ => None,
    }
}

fn push_chunk(buf: &mut Vec<u8>, chunk: Vec<u8>, max_bytes: usize) {
    buf.reserve(max_bytes.saturating_sub(buf.len()));
    buf.extend_from_slice(&chunk);
}

/// Test-visible variant with injectable thresholds so the time-window
/// test does not depend on the production 8 ms constant.
pub fn drain_batched_with(
    rx: mpsc::Receiver<Vec<u8>>,
    window: Duration,
    max_bytes: usize,
    mut on_batch: impl FnMut(Vec<u8>),
) {
    let mut last_flush: Option<Instant> = None;
    loop {
        let first = match rx.recv() {
            Ok(chunk) => chunk,
            Err(_) => return,
        };
        let coalescing_deadline = coalescing_deadline(last_flush, Instant::now(), window);

        // An isolated echo keeps its small read buffer. Reserve the bulk
        // budget only when another chunk actually arrives to coalesce.
        let mut buf = first;

        match coalescing_deadline {
            None => {
                loop {
                    if buf.len() >= max_bytes {
                        break;
                    }
                    match rx.try_recv() {
                        Ok(chunk) => push_chunk(&mut buf, chunk, max_bytes),
                        Err(TryRecvError::Empty) => break,
                        Err(TryRecvError::Disconnected) => {
                            on_batch(buf);
                            return;
                        }
                    }
                }
                last_flush = Some(Instant::now());
                on_batch(buf);
            }
            Some(deadline) => {
                loop {
                    if buf.len() >= max_bytes {
                        break;
                    }
                    match rx.try_recv() {
                        Ok(chunk) => push_chunk(&mut buf, chunk, max_bytes),
                        Err(TryRecvError::Disconnected) => {
                            on_batch(buf);
                            return;
                        }
                        Err(TryRecvError::Empty) => {
                            let remaining = deadline.saturating_duration_since(Instant::now());
                            if remaining.is_zero() {
                                break;
                            }
                            match rx.recv_timeout(remaining) {
                                Ok(chunk) => push_chunk(&mut buf, chunk, max_bytes),
                                Err(RecvTimeoutError::Timeout) => break,
                                Err(RecvTimeoutError::Disconnected) => {
                                    on_batch(buf);
                                    return;
                                }
                            }
                        }
                    }
                }
                last_flush = Some(Instant::now());
                on_batch(buf);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn collect(rx: mpsc::Receiver<Vec<u8>>, window: Duration, max_bytes: usize) -> Vec<Vec<u8>> {
        let mut out = Vec::new();
        drain_batched_with(rx, window, max_bytes, |batch| out.push(batch));
        out
    }

    #[test]
    fn coalesces_chunks_that_arrive_before_disconnect() {
        let (tx, rx) = mpsc::channel();
        tx.send(b"hel".to_vec()).unwrap();
        tx.send(b"lo ".to_vec()).unwrap();
        tx.send(b"world".to_vec()).unwrap();
        drop(tx);

        let batches = collect(rx, Duration::from_millis(50), 64);
        assert_eq!(batches, vec![b"hello world".to_vec()]);
    }

    #[test]
    fn isolated_echo_reuses_its_small_read_buffer() {
        let (tx, rx) = mpsc::channel();
        let echo = b"x".to_vec();
        let pointer = echo.as_ptr();
        let capacity = echo.capacity();
        tx.send(echo).unwrap();
        drop(tx);
        let batches = collect(rx, FLUSH_WINDOW, FLUSH_BYTES);
        assert_eq!(batches, vec![b"x".to_vec()]);
        assert_eq!(batches[0].capacity(), capacity);
        assert_eq!(batches[0].as_ptr(), pointer);
    }

    #[test]
    fn flushes_when_size_threshold_is_crossed() {
        let (tx, rx) = mpsc::sync_channel(8);
        // First chunk is under the 4-byte cap; the second pushes us over,
        // so they still land in one batch (we never split a chunk).
        tx.send(vec![1, 2, 3]).unwrap();
        tx.send(vec![4, 5]).unwrap();
        drop(tx);

        let batches = collect(rx, Duration::from_secs(5), 4);
        assert_eq!(batches, vec![vec![1, 2, 3, 4, 5]]);
    }

    #[test]
    fn size_threshold_splits_a_burst_into_multiple_batches() {
        let (tx, rx) = mpsc::sync_channel(8);
        tx.send(vec![1, 2, 3, 4]).unwrap();
        tx.send(vec![5, 6, 7, 8]).unwrap();
        drop(tx);

        let batches = collect(rx, Duration::from_secs(5), 4);
        assert_eq!(batches, vec![vec![1, 2, 3, 4], vec![5, 6, 7, 8]]);
    }

    #[test]
    fn preserves_split_utf8_bytes_across_chunks() {
        // U+2588 FULL BLOCK is e2 96 88 — split across two OS reads the
        // same way `pump_pty_output` can. Concatenation must be exact;
        // xterm (and ChunkCapture) reassemble at the byte level.
        let (tx, rx) = mpsc::channel();
        tx.send(vec![0xe2]).unwrap();
        tx.send(vec![0x96, 0x88]).unwrap();
        drop(tx);

        let batches = collect(rx, Duration::from_millis(50), 64);
        assert_eq!(batches, vec![vec![0xe2, 0x96, 0x88]]);
    }

    #[test]
    fn disconnect_with_nothing_buffered_emits_nothing() {
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        drop(tx);
        let batches = collect(rx, Duration::from_millis(50), 64);
        assert!(batches.is_empty());
    }

    #[test]
    fn with_batcher_drops_the_producer_so_join_cannot_deadlock() {
        // Regression pin for the spawn.rs join-while-holding-tx deadlock:
        // if `with_batcher` forgot `drop(tx)` this test hangs until the
        // runner timeout instead of returning.
        let received = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let rec = received.clone();
        let started = Instant::now();
        with_batcher(
            move |batch| rec.lock().unwrap().extend_from_slice(&batch),
            |tx| {
                tx.send(b"xyz".to_vec()).unwrap();
            },
        );
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "batcher join hung — producer SyncSender was not dropped"
        );
        assert_eq!(&*received.lock().unwrap(), b"xyz");
    }

    #[test]
    fn two_full_pty_fills_coalesce_under_production_flush_bytes() {
        // The PTY reader fills 8 KiB. FLUSH_BYTES is 4 fills, so two
        // back-to-back full reads must become one IPC dispatch — the
        // whole point of the batcher on a build storm.
        let (tx, rx) = mpsc::sync_channel(8);
        tx.send(vec![1u8; PTY_READ_BUF]).unwrap();
        tx.send(vec![2u8; PTY_READ_BUF]).unwrap();
        drop(tx);

        let batches = collect(rx, Duration::from_secs(5), FLUSH_BYTES);
        assert_eq!(batches.len(), 1, "two full fills must coalesce");
        assert_eq!(batches[0].len(), PTY_READ_BUF * 2);
    }

    #[test]
    fn production_threshold_flushes_four_full_reads_then_the_remainder() {
        let (tx, rx) = mpsc::sync_channel(8);
        for byte in 1..=5 {
            tx.send(vec![byte; PTY_READ_BUF]).unwrap();
        }
        drop(tx);
        let batches = collect(rx, FLUSH_WINDOW, FLUSH_BYTES);
        let first = [1, 2, 3, 4]
            .into_iter()
            .flat_map(|byte| vec![byte; PTY_READ_BUF])
            .collect::<Vec<_>>();
        assert_eq!(batches, vec![first, vec![5; PTY_READ_BUF]]);
    }
}

#[cfg(test)]
#[path = "batch_tests.rs"]
mod batch_output_tests;
