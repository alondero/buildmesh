use super::polling_loop;
use std::net::IpAddr;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

#[tokio::test]
async fn polling_loop_never_snapshots_while_lan_is_off() {
    let (tx, mut rx) = mpsc::channel(8);
    let enabled = Arc::new(AtomicBool::new(false));
    let snapshots = Arc::new(AtomicUsize::new(0));
    let current = Arc::new(Mutex::new(vec![IpAddr::from([127, 0, 0, 1])]));
    let enabled_read = enabled.clone();
    let snapshot_count = snapshots.clone();
    let snapshot_value = current.clone();
    let task = tokio::spawn(polling_loop(
        tx,
        false,
        move || enabled_read.load(Ordering::SeqCst),
        move || {
            snapshot_count.fetch_add(1, Ordering::SeqCst);
            snapshot_value.lock().unwrap().clone()
        },
        Duration::from_millis(5),
    ));

    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(snapshots.load(Ordering::SeqCst), 0);
    assert!(rx.try_recv().is_err());

    enabled.store(true, Ordering::SeqCst);
    let deadline = Instant::now() + Duration::from_secs(2);
    while snapshots.load(Ordering::SeqCst) < 2 {
        assert!(
            Instant::now() < deadline,
            "baseline snapshot never happened"
        );
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    assert!(
        rx.try_recv().is_err(),
        "the off-to-on transition itself must not fire an event"
    );

    *current.lock().unwrap() = vec![IpAddr::from([10, 0, 0, 2])];
    tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .expect("interface change never fired")
        .expect("channel closed before the change event");

    enabled.store(false, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(30)).await;
    let settled = snapshots.load(Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert_eq!(snapshots.load(Ordering::SeqCst), settled);
    assert!(rx.try_recv().is_err());
    task.abort();
}
