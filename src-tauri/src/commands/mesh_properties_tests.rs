use crate::commands::mesh_properties::update_mesh_column;

#[test]
fn reviewer_provider_column_validates_and_trims() {
    let _db = crate::db::test_support::isolated();
    let mesh = crate::db::create_mesh("review", "C:/mesh-reviewer-provider").unwrap();

    update_mesh_column(mesh.id, "reviewer_provider".into(), " codex ".into()).unwrap();
    assert_eq!(
        crate::db::get_mesh_by_id(mesh.id)
            .unwrap()
            .reviewer_provider
            .as_deref(),
        Some("codex")
    );

    let err =
        update_mesh_column(mesh.id, "reviewer_provider".into(), "terminal".into()).unwrap_err();
    assert!(err.contains("Terminal"), "{err}");
    update_mesh_column(mesh.id, "reviewer_provider".into(), "".into()).unwrap();
    assert_eq!(
        crate::db::get_mesh_by_id(mesh.id)
            .unwrap()
            .reviewer_provider,
        None
    );
}

#[test]
fn default_reviewer_provider_prefers_mesh_override_then_default_chain() {
    let _db = crate::db::test_support::isolated();
    let mesh = crate::db::create_mesh("review-chain", "C:/mesh-reviewer-chain").unwrap();
    crate::db::mesh_properties::set_mesh_column(mesh.id, "default_provider", "codex").unwrap();
    assert_eq!(
        crate::commands::mesh::get_default_reviewer_provider_blocking(mesh.id).unwrap(),
        "codex"
    );
    crate::db::mesh_properties::set_mesh_column(mesh.id, "reviewer_provider", "cline").unwrap();
    assert_eq!(
        crate::commands::mesh::get_default_reviewer_provider_blocking(mesh.id).unwrap(),
        "cline"
    );
}
