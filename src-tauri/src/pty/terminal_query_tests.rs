use super::{filter_terminal_queries, scan_sequence, SequenceScan};

fn filtered(input: &[u8]) -> Vec<u8> {
    filter_terminal_queries(input).0
}

#[test]
fn terminal_query_sequences_are_dropped_without_touching_neighbouring_output() {
    assert_eq!(filtered(b"before\x1b[cafter"), b"beforeafter");
    assert_eq!(filtered(b"\x1b[>0ckeep"), b"keep");
    assert_eq!(filtered(b"a\x1b[5nb"), b"ab");
    assert_eq!(filtered(b"a\x1b[?6nb"), b"ab");
    assert_eq!(filtered(b"a\x1b[?25$pb"), b"ab");
    assert_eq!(filtered(b"a\x1b[18tb"), b"ab");
    assert_eq!(filtered(b"a\x1bP$qm\x1b\\b"), b"ab");
    assert_eq!(filtered(b"a\x1b]4;0;?\x07b"), b"ab");
    assert_eq!(filtered(b"a\x1b]12;?\x1b\\b"), b"ab");
}

#[test]
fn secondary_and_tertiary_device_attributes_queries_are_dropped() {
    assert_eq!(filtered(b"\x1b[>ckeep"), b"keep");
    assert_eq!(filtered(b"\x1b[>0ckeep"), b"keep");
    assert_eq!(filtered(b"\x1b[=ckeep"), b"keep");
    assert_eq!(filtered(b"\x1b[=0ckeep"), b"keep");
}

#[test]
fn visual_escape_sequences_and_incomplete_tails_are_preserved() {
    assert_eq!(filtered(b"a\x1b[31mred\x1b[0m"), b"a\x1b[31mred\x1b[0m");
    assert_eq!(
        filter_terminal_queries(b"a\x1b[31"),
        (b"a".to_vec(), b"\x1b[31".to_vec())
    );
    assert!(matches!(
        scan_sequence(b"\x1b[31m"),
        SequenceScan::Complete { query: false, .. }
    ));
}
