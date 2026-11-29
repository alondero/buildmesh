use super::*;

pub(crate) fn capture_trace(emit: impl FnOnce()) -> String {
    let dir = tempfile::tempdir().unwrap();
    let log = Arc::new(SharedLog::new(
        crate::diagnostics::main_log_writer(dir.path()).unwrap(),
    ));
    let mirror = Arc::new(AtomicBool::new(false));
    let subscriber = tracing_subscriber::fmt()
        .with_ansi(false)
        .with_writer(Tee {
            stderr: StderrMirror::new(Arc::clone(&mirror)),
            log: Arc::clone(&log),
        })
        .finish();
    tracing::subscriber::with_default(subscriber, emit);
    Tee {
        stderr: StderrMirror::new(mirror),
        log,
    }
    .flush_repeats(None);
    std::fs::read_to_string(dir.path().join("buildmesh.log")).unwrap()
}

#[test]
fn tracing_collapses_ten_thousand_identical_lines_and_preserves_other_callsites() {
    let output = capture_trace(|| {
        for _ in 0..10_000 {
            tracing::info!("repeated message");
        }
        tracing::info!("repeated message");
        tracing::warn!("different message");
    });
    assert_eq!(output.lines().count(), 13, "{:.400}", output);
    assert_eq!(output.matches("repeated 9990 times").count(), 1);
    assert!(output.contains("different message"));
}
