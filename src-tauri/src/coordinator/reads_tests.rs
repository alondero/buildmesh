use super::*;
use crate::env::test_helpers::{commit_file, init_repo_with_commit, TestDir};

#[test]
fn a_shortened_text_fits_its_cap_and_keeps_both_ends() {
    assert_eq!(clip("short", 5), None);
    for cap in [0, 30, 31, 100, 101, 102, 103] {
        let text = format!("start{}end?", "é😀".repeat(400));
        let short = clip(&text, cap).unwrap();
        assert!(short.len() <= cap.max(24), "{cap}: {}", short.len());
        if cap >= 100 {
            assert!(
                short.starts_with("start") && short.ends_with("end?"),
                "{short}"
            );
        }
    }
}

#[test]
fn short_texts_leave_their_room_to_the_long_ones() {
    assert_eq!(fair_cap(vec![10, 20, 30], 60), usize::MAX);
    assert_eq!(fair_cap(vec![10, 500, 500], 210), 100);
    assert_eq!(fair_cap(vec![], 0), usize::MAX);
    assert_eq!(fair_cap(vec![5, 5], 0), 0);
}

#[test]
fn a_list_shortens_only_the_bodies_that_do_not_fit() {
    let feed = json!({"items": [
        {"number": 1, "body": "Short"},
        {"number": 2, "body": "y".repeat(LIST_BODY_BYTES * 2)},
    ]});
    let shown = listed(feed, 2, "read one issue");
    let items = &shown["feed"]["items"];
    assert_eq!(items[0]["body"], "Short");
    assert!(items[0].get("body_shortened").is_none());
    assert_eq!(items[1]["body_shortened"], true);
    let kept = items[1]["body"].as_str().unwrap().len();
    assert!(
        (LIST_BODY_BYTES - 200..=LIST_BODY_BYTES).contains(&kept),
        "{kept}"
    );
    assert_eq!(shown["feed"]["note"], "read one issue");

    let small = listed(json!({"items": [{"body": "Short"}]}), 1, "read one issue");
    assert!(small["feed"].get("note").is_none());
}

#[test]
fn node_changes_list_the_files_and_return_one_scrubbed_diff() {
    let _db = crate::db::test_support::isolated();
    let directory = TestDir::new("companion-node-changes");
    let repo = init_repo_with_commit(directory.path(), &[("src/lib.rs", "one\ntwo\n")]);
    let base = repo.head().unwrap().peel_to_commit().unwrap().id();
    repo.reference("refs/remotes/origin/main", base, false, "test")
        .unwrap();
    let secret = format!("ghp_{}", "a1B2".repeat(9));
    commit_file(
        &repo,
        directory.path(),
        "src/lib.rs",
        &format!("one\nthree\ntoken = {secret}\n"),
    );
    let path = directory.path().to_str().unwrap();
    let mesh = db::create_mesh("alpha", path).unwrap().id;
    let node_id: i64 = db::write_conn()
        .query_row(
            "INSERT INTO agent_nodes(mesh_id, name, path, branch, env, provider) VALUES (?1,'fix-login',?2,'main',?3,'codex') RETURNING id",
            rusqlite::params![mesh, path, if cfg!(windows) { "windows" } else { "native" }],
            |row| row.get(0),
        )
        .unwrap();

    let changes = node_changes(node_id, None).unwrap();
    assert_eq!(changes["files"]["total"], 1, "{changes}");
    assert_eq!(changes["files"]["items"][0]["path"], "src/lib.rs");
    assert_eq!(changes["files"]["items"][0]["additions"], 2);
    assert_eq!(changes["commits"].as_array().unwrap().len(), 1);

    let diff = node_changes(node_id, Some("src/lib.rs")).unwrap();
    let text = diff["files"][0]["diff"].as_str().unwrap();
    assert!(text.contains("@@ -1,2 +1,3 @@"), "{text}");
    assert!(text.contains("\n-two\n+three\n"), "{text}");
    assert!(!text.contains(&secret), "{text}");

    commit_file(&repo, directory.path(), "run.log", &"line\n".repeat(20_001));
    let log = node_changes(node_id, Some("run.log")).unwrap();
    assert_eq!(log["files"][0]["too_large"], true);
    assert!(log.to_string().len() < 1_000);

    assert!(node_changes(node_id, Some("src/other.rs"))
        .unwrap_err()
        .contains("has not changed"));
    assert!(node_changes(node_id, Some("../secret")).is_err());
}

#[test]
fn circuit_reads_leave_out_the_blueprint_and_the_run_context() {
    let _db = crate::db::test_support::isolated();
    let mesh = db::create_mesh("alpha", "C:/circuits").unwrap().id;
    db::write_conn()
        .execute_batch(&format!(
            "INSERT INTO autopilot_circuits(id, mesh_id, name, description, graph_json, enabled) VALUES (5,{mesh},'Nightly','','{{\"big\":\"blueprint\"}}',1);
             INSERT INTO autopilot_circuit_runs(id, circuit_id, mesh_id, trigger_identity, state, context_json) VALUES (8,5,{mesh},'issue:4:ready','running','{{\"big\":\"context\"}}');
             INSERT INTO autopilot_circuit_runs(id, circuit_id, mesh_id, trigger_identity, state, context_json) VALUES (9,5,{mesh},'issue:5:ready','pending','{{}}');"
        ))
        .unwrap();

    let shown = circuits(mesh, 10).unwrap();

    let circuit = &shown["circuits"][0];
    assert_eq!(circuit["name"], "Nightly");
    assert_eq!(circuit["runs"][0]["run_id"], 8);
    assert_eq!(circuit["runs"][0]["trigger"], "issue:4:ready");
    assert_eq!(shown["queue"][0]["run_id"], 9);
    let text = shown.to_string();
    assert!(
        !text.contains("blueprint") && !text.contains("\"big\""),
        "{text}"
    );
}

#[test]
fn usage_limits_keep_the_login_label_but_not_its_email() {
    let shown = provider_limits(json!([
        {"provider": "codex", "history": [1], "login": {"id": "work", "label": "Work", "email": "dana@example.com"}},
        {"provider": "anthropic", "usage": {"windows": [{"used_percent": 40.0}]}},
    ]));
    assert_eq!(
        shown["providers"][0]["login"],
        json!({"id": "work", "label": "Work"})
    );
    assert_eq!(
        shown["providers"][1]["usage"]["windows"][0]["used_percent"],
        40.0
    );
    assert!(!shown.to_string().contains("history"));
}
