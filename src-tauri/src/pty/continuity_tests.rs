use super::{ContinuityBuffer, CONTINUITY_CAP};

#[test]
fn byte_cap_truncation_is_exact_even_when_it_enters_an_ansi_sequence() {
    let buffer = ContinuityBuffer::new();
    let mut payload = b"[31m".to_vec();
    payload.extend(vec![b'x'; CONTINUITY_CAP + 2 - payload.len()]);
    buffer.append(&payload);

    let snapshot = buffer.snapshot();
    assert_eq!(snapshot, payload[2..]);
    assert!(snapshot.starts_with(b"31m"));
}

#[test]
fn append_preserves_order_and_snapshot_copies_the_tail() {
    let continuity = ContinuityBuffer::new();
    continuity.append(b"before");
    continuity.append(b"-after");

    assert_eq!(continuity.snapshot(), b"before-after");
    continuity.append(b"!");
    assert_eq!(continuity.snapshot(), b"before-after!");
}

#[test]
fn oversized_append_replaces_the_tail_without_exceeding_the_cap() {
    let continuity = ContinuityBuffer::new();
    continuity.append(&vec![b'x'; CONTINUITY_CAP - 1]);
    continuity.append(b"ab");
    assert_eq!(continuity.snapshot().len(), CONTINUITY_CAP);
    assert_eq!(&continuity.snapshot()[CONTINUITY_CAP - 2..], b"ab");

    continuity.append(&vec![b'y'; CONTINUITY_CAP + 3]);
    assert_eq!(continuity.snapshot(), vec![b'y'; CONTINUITY_CAP]);
}
