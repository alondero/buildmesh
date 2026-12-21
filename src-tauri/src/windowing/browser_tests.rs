use super::*;

fn rect(bounds: BrowserBounds) -> (i32, i32, u32, u32) {
    let rect = physical_rect(bounds, PhysicalSize::new(1600, 1000));
    let position = rect.position.to_physical::<i32>(1.0);
    let size = rect.size.to_physical::<u32>(1.0);
    (position.x, position.y, size.width, size.height)
}

#[test]
fn bounds_scale_from_viewport_fractions_to_physical_pixels() {
    let bounds = BrowserBounds {
        x: 0.25,
        y: 0.1,
        width: 0.5,
        height: 0.8,
    };
    assert_eq!(rect(bounds), (400, 100, 800, 800));
}

#[test]
fn bounds_never_leave_the_window_or_collapse() {
    let past_the_edge = BrowserBounds {
        x: 0.75,
        y: 0.5,
        width: 0.9,
        height: f64::NAN,
    };
    assert_eq!(rect(past_the_edge), (1200, 500, 400, 1));
}

#[test]
fn only_web_pages_and_files_can_be_opened() {
    for url in [
        "https://example.com",
        "http://localhost:3000",
        "file:///a.html",
    ] {
        assert!(is_page_url(url), "{url}");
        assert!(may_navigate(url), "{url}");
    }
    for url in [
        "javascript:alert(1)",
        "tauri://localhost",
        "ms-settings:",
        "not a url",
    ] {
        assert!(!is_page_url(url), "{url}");
        assert!(!may_navigate(url), "{url}");
    }
    assert!(!is_page_url("about:blank"));
    assert!(may_navigate("about:blank"));
}

#[test]
fn only_a_file_page_can_open_another_file() {
    let page = Some("https://example.com/");
    let file = Some("file:///repo/index.html");
    assert!(may_open_from(page, "https://example.com/next"));
    assert!(may_open_from(None, "https://example.com/next"));
    assert!(may_open_from(file, "file:///repo/next.html"));
    assert!(!may_open_from(page, "file:///etc/hosts"));
    assert!(!may_open_from(None, "file:///etc/hosts"));
    assert!(!may_open_from(file, "javascript:alert(1)"));
}
