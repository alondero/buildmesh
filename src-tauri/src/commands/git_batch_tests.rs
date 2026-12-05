use crate::env::test_helpers::{init_repo_with_commit, TestDir};

fn worker_db_setup(
    handle: crate::db::test_support::IsolatedDbHandle,
) -> impl Fn() -> Box<dyn std::any::Any> + Send + Sync {
    move || {
        let handle = handle.clone();
        Box::new(crate::db::test_support::adopt(&handle)) as Box<dyn std::any::Any>
    }
}

#[test]
fn mesh_git_state_batch_dedupes_keys_and_preserves_per_item_contracts() {
    let _db = crate::db::test_support::isolated();
    let dir = TestDir::new("mesh-git-state-batch");
    init_repo_with_commit(dir.path(), &[("file.txt", "initial\n")]);
    let repo_path = dir.path().to_string_lossy().into_owned();
    let mesh = crate::db::create_mesh("batch health", &repo_path).unwrap();

    let non_repo = dir.sibling("not-a-repo");
    let non_repo_path = non_repo.to_string_lossy().into_owned();
    let bad_mesh = crate::db::create_mesh("batch health failure", &non_repo_path).unwrap();

    let cache = crate::git::topology::TopologyCache::default();
    let setup = worker_db_setup(_db.handle());
    let batch = crate::commands::git::get_mesh_git_state_batch_blocking_with_rows(
        &cache,
        vec![repo_path.clone(), repo_path.clone(), non_repo_path.clone()],
        vec![mesh.id, mesh.id, bad_mesh.id],
        None,
        Some(&setup),
    )
    .expect("per-item failures must not fail the whole batch");

    assert_eq!(
        batch.branch_statuses.len(),
        3,
        "every requested path row is returned"
    );
    assert_eq!(
        batch.mesh_healths.len(),
        3,
        "every requested mesh row is returned"
    );

    let branch = &batch.branch_statuses[0];
    assert_eq!(branch.path, repo_path);
    assert!(
        branch.status.is_some(),
        "repository rows keep their branch status"
    );
    assert_eq!(branch.error, None);

    let non_repo_branch = &batch.branch_statuses[2];
    assert_eq!(non_repo_branch.path, non_repo_path);
    assert!(
        non_repo_branch.status.is_none(),
        "non-repositories remain null, not errors"
    );
    assert_eq!(non_repo_branch.error, None);

    let health = &batch.mesh_healths[0];
    assert_eq!(health.mesh_id, mesh.id);
    assert!(health.health.is_some());
    assert_eq!(health.error, None);

    let failure = &batch.mesh_healths[2];
    assert_eq!(failure.mesh_id, bad_mesh.id);
    assert!(failure.health.is_none());
    assert!(
        failure
            .error
            .as_deref()
            .is_some_and(|error| error.starts_with("MESH_REPOSITORY_MISSING:")),
        "health failure keeps its quarantine marker, got {:?}",
        failure.error
    );
}

#[test]
fn mesh_git_state_batch_returns_every_requested_path_spelling() {
    let _db = crate::db::test_support::isolated();
    let dir = TestDir::new("mesh-git-state-batch-spellings");
    init_repo_with_commit(dir.path(), &[("file.txt", "initial\n")]);
    let repo_path = dir.path().to_string_lossy().into_owned();
    let slashed = format!("{}/", repo_path.trim_end_matches(['/', '\\']));

    let cache = crate::git::topology::TopologyCache::default();
    let batch = crate::commands::git::get_mesh_git_state_batch_blocking_with_rows(
        &cache,
        vec![repo_path.clone(), slashed.clone()],
        vec![],
        None,
        None,
    )
    .expect("path spellings are batch rows, not a batch failure");

    assert_eq!(
        batch
            .branch_statuses
            .iter()
            .map(|row| row.path.as_str())
            .collect::<Vec<_>>(),
        vec![repo_path.as_str(), slashed.as_str()],
        "each caller's exact key must be present or the frontend cannot distribute the row"
    );
    assert!(batch.branch_statuses.iter().all(|row| row.status.is_some()));
}

#[test]
fn mesh_git_state_batch_streams_rows_before_final_response() {
    let _db = crate::db::test_support::isolated();
    let dir = TestDir::new("mesh-git-state-batch-streaming");
    init_repo_with_commit(
        dir.path(),
        &[(
            "file.txt", "initial
",
        )],
    );
    let repo_path = dir.path().to_string_lossy().into_owned();
    let mesh = crate::db::create_mesh("batch streaming", &repo_path).unwrap();
    let messages = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let collected = messages.clone();
    let channel = tauri::ipc::Channel::new(move |body| {
        if let tauri::ipc::InvokeResponseBody::Json(json) = body {
            collected.lock().unwrap().push(json);
        }
        Ok(())
    });

    let setup = worker_db_setup(_db.handle());
    let batch = crate::commands::git::get_mesh_git_state_batch_blocking_with_rows(
        &crate::git::topology::TopologyCache::default(),
        vec![repo_path.clone()],
        vec![mesh.id],
        Some(&channel),
        Some(&setup),
    )
    .expect("streaming rows does not change the final batch");

    let messages = messages.lock().unwrap();
    assert_eq!(messages.len(), 2);
    assert!(messages.iter().any(|json| {
        serde_json::from_str::<serde_json::Value>(json)
            .ok()
            .and_then(|value| {
                value["branch_statuses"][0]["path"]
                    .as_str()
                    .map(str::to_owned)
            })
            .as_deref()
            == Some(repo_path.as_str())
    }));
    assert!(messages.iter().any(|json| json.contains("\"mesh_id\"")));
    assert_eq!(batch.branch_statuses.len(), 1);
    assert_eq!(batch.mesh_healths.len(), 1);
}

#[test]
fn posix_backslashes_are_filename_characters_in_batch_keys() {
    assert_eq!(
        crate::commands::git::lexical_path_key_for_platform(r"/tmp/mesh\child/", false),
        r"/tmp/mesh\child"
    );
    assert_ne!(
        crate::commands::git::lexical_path_key_for_platform(r"/tmp/mesh\child", false),
        crate::commands::git::lexical_path_key_for_platform("/tmp/mesh/child", false)
    );
}

#[test]
fn mesh_git_state_batch_workers_are_bounded() {
    let _db = crate::db::test_support::isolated();
    let dir = TestDir::new("mesh-git-state-batch-worker-bound");
    let mesh_ids = (0..12)
        .map(|index| {
            let path = dir
                .sibling(&format!("missing-{index}"))
                .to_string_lossy()
                .into_owned();
            crate::db::create_mesh("batch worker bound", &path)
                .unwrap()
                .id
        })
        .collect::<Vec<_>>();
    let starts = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counted = starts.clone();
    let handle = _db.handle();
    let setup = move || {
        counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let handle = handle.clone();
        Box::new(crate::db::test_support::adopt(&handle)) as Box<dyn std::any::Any>
    };

    let batch = crate::commands::git::get_mesh_git_state_batch_blocking_with_rows(
        &crate::git::topology::TopologyCache::default(),
        vec![],
        mesh_ids,
        None,
        Some(&setup),
    )
    .expect("missing meshes remain per-row failures");

    assert_eq!(batch.mesh_healths.len(), 12);
    assert!(
        starts.load(std::sync::atomic::Ordering::SeqCst) <= 8,
        "batch workers must stay bounded, got {}",
        starts.load(std::sync::atomic::Ordering::SeqCst)
    );
}
