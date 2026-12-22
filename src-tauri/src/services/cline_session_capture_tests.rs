use super::*;

#[test]
fn fresh_capture_reads_the_interactive_row_for_the_spawn_directory() {
    let root = tempfile::tempdir().unwrap();
    let directory = root.path().to_string_lossy().to_string();
    let db_path = root.path().join("sessions.db");
    assert_eq!(try_capture_from_db_path(&db_path, &directory, 0), None);

    let conn = Connection::open(&db_path).unwrap();
    conn.execute_batch(
        "CREATE TABLE sessions (session_id TEXT PRIMARY KEY, cwd TEXT NOT NULL, interactive INTEGER NOT NULL)",
    )
    .unwrap();
    conn.execute(
        "INSERT INTO sessions (session_id, cwd, interactive) VALUES ('1789757012702_7of3e', ?1, 1)",
        [&directory],
    )
    .unwrap();

    assert_eq!(
        try_capture_from_db_path(&db_path, &directory, 1_789_757_012_702).as_deref(),
        Some("1789757012702_7of3e")
    );
    assert_eq!(
        try_capture_from_db_path(&db_path, &directory, 1_789_757_012_703),
        None
    );
}
