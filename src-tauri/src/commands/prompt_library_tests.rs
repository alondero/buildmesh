use super::*;
use crate::preferences::PreferencesStore;

#[test]
fn list_returns_saved_prompts_in_saved_order() {
    let dir = tempfile::tempdir().unwrap();
    let store = PreferencesStore::new(dir.path().into());
    assert!(list_saved_prompts_blocking(&store).unwrap().is_empty());
    crate::preferences::prompt_library::save(
        &store,
        None,
        "Review".into(),
        "Inspect changes".into(),
    )
    .unwrap();
    crate::preferences::prompt_library::save(&store, None, "Tests".into(), "Add tests".into())
        .unwrap();
    let prompts = list_saved_prompts_blocking(&store).unwrap();
    assert_eq!(
        prompts.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(),
        ["Review", "Tests"]
    );
    assert_eq!(prompts[0].body, "Inspect changes");
}
