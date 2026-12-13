use super::{active_paths, repository_nodes, resolve, RepositoryBatch};
use crate::env::test_helpers::{init_repo_with_commit, TestDir};

#[test]
fn repository_batch_opens_each_path_once_for_all_meshes() {
    let td = TestDir::new("batch-opens");
    init_repo_with_commit(td.path(), &[("family/parents/file.txt", "a\n")]);
    let repo_a = td.path().to_string_lossy().into_owned();
    let sub_a = td
        .path()
        .join("family/parents")
        .to_string_lossy()
        .into_owned();
    let linked = td.path().join("linked");
    crate::git::worktree::create_git_worktree(
        &repo_a,
        linked.to_str().unwrap(),
        "linked",
        "detached",
        "HEAD",
    )
    .unwrap();
    let linked_path = linked.to_string_lossy().into_owned();
    let other = td.sibling("other-repo");
    init_repo_with_commit(&other, &[("file.txt", "b\n")]);
    let repo_b = other.to_string_lossy().into_owned();
    let missing = td.path().join("missing").to_string_lossy().into_owned();

    let node = |id: i64, mesh_id: i64, path: &str, worktree_path: Option<String>| {
        crate::models::AgentNode {
            id,
            mesh_id,
            path: path.to_string(),
            use_worktree: worktree_path.is_some(),
            worktree_name: worktree_path.as_ref().map(|_| "linked".to_string()),
            worktree_path,
            ..Default::default()
        }
    };
    let nodes = vec![
        node(1, 1, &repo_a, None),
        node(2, 1, &repo_a, None),
        node(3, 1, &repo_a, Some(linked_path.clone())),
        node(4, 2, &sub_a, None),
        node(5, 2, &repo_b, None),
        node(6, 2, &repo_b, None),
        node(7, 2, &missing, None),
    ];
    let mesh_paths = [repo_a.clone(), sub_a.clone(), repo_b.clone()];

    let identity_of = |path: &str| resolve(path).ok().map(|project| project.identity);
    let mut expected_opens = std::collections::HashSet::new();
    let mut uncached_opens = 0usize;
    for mesh_path in &mesh_paths {
        expected_opens.insert(mesh_path.clone());
        uncached_opens += 1;
        let mesh_identity = identity_of(mesh_path).expect("mesh path is a repository");
        for candidate in &nodes {
            expected_opens.insert(candidate.path.clone());
            uncached_opens += 1;
            if identity_of(&candidate.path).as_ref() != Some(&mesh_identity) {
                expected_opens.insert(crate::env::node_git_path(candidate).host_path.clone());
                uncached_opens += 1;
            }
        }
        uncached_opens += repository_nodes(mesh_path, nodes.clone()).unwrap().len();
    }

    let batch = RepositoryBatch::default();
    for mesh_path in &mesh_paths {
        let expected = active_paths(&repository_nodes(mesh_path, nodes.clone()).unwrap());
        let actual = batch
            .active_paths_for(mesh_path, || Ok(nodes.clone()))
            .unwrap();
        assert_eq!(actual, expected, "active paths for {mesh_path}");
    }
    assert_eq!(
        batch.opens(),
        expected_opens.len(),
        "one batch must open each distinct path spelling exactly once"
    );
    assert!(
        batch.opens() < uncached_opens,
        "the batch ({}) must open fewer repositories than the per-mesh \
         scans ({uncached_opens})",
        batch.opens()
    );
}
