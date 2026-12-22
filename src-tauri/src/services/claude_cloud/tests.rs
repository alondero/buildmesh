use super::*;

const ID: &str = "session_01AbCdEfGhJkLmNpQrStUvWx";

#[test]
fn only_whole_session_ids_are_accepted() {
    assert!(is_session_id(ID));
    assert!(is_session_id("cse_01AbCdEfGhJkLmNpQrStUvWx"));
    for bad in [
        "",
        "session_short",
        "--cloud",
        "session_01AbCdEfGhJkLmNpQrStUvWx x",
    ] {
        assert!(!is_session_id(bad), "{bad}");
    }
}

#[test]
fn the_last_link_wins_and_other_hosts_are_ignored() {
    let quoted = "session_01AAAAAAAAAAAAAAAAAAAAAA";
    let text = format!("Follows {}\n\n{}", session_url(quoted), session_url(ID));
    assert_eq!(last_session_link(&text).as_deref(), Some(ID));
    assert_eq!(
        last_session_link(&format!("https://claude.ai.example.com/code/{ID}")),
        None
    );
    assert_eq!(last_session_link("no link"), None);
}

#[test]
fn only_the_clis_own_line_names_the_session() {
    let line = format!("View: {}?m=0\r\n", session_url(ID));
    assert_eq!(printed_session_id(&line), Some(ID));
    let colored = format!("Resume with: claude --teleport \u{1b}[1;36m{ID}\u{1b}[0m");
    assert_eq!(printed_session_id(&colored), Some(ID));
    assert_eq!(
        printed_session_id(&format!("View: {}", session_url(ID))),
        None
    );
    for other in [
        format!("    Claude-Session: {}\n", session_url(ID)),
        format!("> continue the work in {}\n", session_url(ID)),
    ] {
        assert_eq!(printed_session_id(&other), None, "{other}");
    }
}

#[test]
fn an_id_split_across_reads_is_captured_whole() {
    let mut capture = crate::session_capture::ChunkCapture::with_extractor(SESSION_ID_EXTRACTOR);
    let text = format!(
        "View: \u{1b}[1;36m{}{}\u{1b}[0m\r\n",
        session_url(ID),
        "a".repeat(40)
    );
    let (first, second) = text.split_at(text.len() - 6);
    assert_eq!(capture.feed(first.as_bytes()).1, None);
    assert_eq!(
        capture.feed(second.as_bytes()).1.as_deref(),
        Some(format!("{ID}{}", "a".repeat(40)).as_str())
    );
}
