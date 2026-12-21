use super::super::model::{AppPreferences, LinkTarget};
use super::with_store;

#[test]
fn an_older_preferences_file_keeps_links_in_the_system_browser() {
    with_store(|store| {
        std::fs::write(store.profile_dir().join("preferences.json"), "{}").unwrap();
        assert_eq!(store.load().unwrap().link_target, LinkTarget::System);
    });
}

#[test]
fn the_link_target_round_trips() {
    with_store(|store| {
        let prefs = AppPreferences {
            link_target: LinkTarget::Buildmesh,
            ..Default::default()
        };
        store.save(prefs).unwrap();
        assert_eq!(store.load().unwrap().link_target, LinkTarget::Buildmesh);
    });
}
