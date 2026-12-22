use super::*;

impl PreferencesStore {
    pub(crate) fn save(&self, prefs: AppPreferences) -> Result<(), String> {
        self.update(|current| *current = prefs).map(drop)
    }
}
