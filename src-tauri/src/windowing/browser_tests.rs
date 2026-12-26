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
fn cutouts_are_measured_from_the_page_corner() {
    let bounds = |x, y, width, height| BrowserBounds {
        x,
        y,
        width,
        height,
    };
    let page = bounds(0.25, 0.1, 0.5, 0.8);
    let client = PhysicalSize::new(1600, 1000);
    assert_eq!(
        cutout_edges(page, &[bounds(0.5, 0.3, 0.25, 0.2)], client),
        [[400, 200, 800, 400]]
    );
    assert!(cutout_edges(page, &[], client).is_empty());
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

#[test]
fn a_web_page_cannot_navigate_to_a_file_the_person_has_not_opened() {
    let page = Some("https://example.com/");
    assert!(!allow_navigation(901, page, "file:///repo/index.html"));
    assert!(!allow_navigation(901, None, "file:///repo/index.html"));
    assert!(allow_navigation(901, page, "https://example.com/next"));
    assert!(!allow_navigation(901, page, "javascript:alert(1)"));
}

#[test]
fn back_returns_to_files_opened_in_the_same_tab() {
    let page = Some("https://example.com/");
    expect_file(902, "file:///repo/my%20page.html#top");
    assert!(allow_navigation(
        902,
        page,
        "file:///repo/my%20page.html#top"
    ));
    assert!(allow_navigation(902, page, "file:///repo/my%20page.html"));
    let file = Some("file:///repo/my%20page.html");
    assert!(allow_navigation(902, file, "file:///repo/linked.html"));
    assert!(allow_navigation(902, page, "file:///repo/linked.html"));
    assert!(!allow_navigation(903, page, "file:///repo/linked.html"));
    assert!(!allow_navigation(902, page, "file:///repo/other.html"));
}

#[test]
fn a_requested_file_opens_when_the_engine_respells_its_address() {
    let page = Some("https://example.com/");
    for (node_id, requested, reported) in [
        (
            904,
            "file:///c:/site/index.html",
            "file:///C:/site/index.html",
        ),
        (
            905,
            "file:////wsl.localhost/Ubuntu/a.html",
            "file://wsl.localhost/Ubuntu/a.html",
        ),
    ] {
        expect_file(node_id, requested);
        assert!(allow_navigation(node_id, page, "https://example.com/frame"));
        assert!(allow_navigation(node_id, page, reported), "{requested}");
        assert!(
            allow_navigation(node_id, page, reported),
            "Back to {reported}"
        );
        assert!(!allow_navigation(node_id, page, "file:///etc/hosts"));
    }
}

#[test]
fn an_unused_file_request_does_not_linger() {
    let page = Some("https://example.com/");
    expect_file(906, "file:///repo/index.html");
    expect_file(906, "https://example.com/");
    assert!(!allow_navigation(906, page, "file:///etc/hosts"));
    expect_file(906, "file:///repo/index.html");
    cancel_expected_file(906);
    assert!(!allow_navigation(906, page, "file:///etc/hosts"));
}
