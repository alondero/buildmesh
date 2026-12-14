use super::*;

#[test]
fn agy_locator_falls_back_when_short_transcript_disappears_mid_poll() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let conv = root.join("conv-456").join(".system_generated").join("logs");
    std::fs::create_dir_all(&conv).unwrap();
    let short = conv.join("transcript.jsonl");
    let full = conv.join("transcript_full.jsonl");
    std::fs::write(&short, "{}\n").unwrap();
    std::fs::write(&full, "{}\n").unwrap();
    assert_eq!(
        agy_locator_in(root, "conv-456").as_deref(),
        Some(short.as_path())
    );

    std::fs::remove_file(&short).unwrap();
    assert_eq!(
        agy_locator_in(root, "conv-456").as_deref(),
        Some(full.as_path())
    );

    std::fs::create_dir_all(&short).unwrap();
    assert_eq!(
        agy_locator_in(root, "conv-456").as_deref(),
        Some(full.as_path())
    );

    std::fs::remove_file(&full).unwrap();
    std::fs::create_dir_all(&full).unwrap();
    assert_eq!(agy_locator_in(root, "conv-456"), None);
}
