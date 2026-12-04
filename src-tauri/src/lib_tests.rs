use super::main_window_title;
use crate::instance_guard::MAIN_WINDOW_TITLE_PREFIX;

#[test]
fn title_leads_with_package_version() {
    let title = main_window_title();
    assert!(title.starts_with(MAIN_WINDOW_TITLE_PREFIX));
    assert!(title.contains(env!("CARGO_PKG_VERSION")));
}
