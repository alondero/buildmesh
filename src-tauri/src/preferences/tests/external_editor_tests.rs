use super::super::model::AppPreferences;
use super::with_store;

#[test]
fn an_older_preferences_file_loads_with_no_external_editor() {
    with_store(|store| {
        std::fs::write(store.profile_dir().join("preferences.json"), "{}").unwrap();
        assert_eq!(store.load().unwrap().external_editor, None);
    });
}

#[test]
fn the_external_editor_round_trips() {
    with_store(|store| {
        let prefs = AppPreferences {
            external_editor: Some("C:\\Program Files\\Microsoft VS Code\\Code.exe".into()),
            ..Default::default()
        };
        store.save(prefs).unwrap();
        assert_eq!(
            store.load().unwrap().external_editor.as_deref(),
            Some("C:\\Program Files\\Microsoft VS Code\\Code.exe")
        );
    });
}
