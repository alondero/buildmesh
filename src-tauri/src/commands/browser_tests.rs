use super::*;

fn repo() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("docs")).unwrap();
    std::fs::write(dir.path().join("docs/index.html"), "<p>hi</p>").unwrap();
    std::fs::write(dir.path().join("docs/my page.html"), "<p>hi</p>").unwrap();
    dir
}

fn resolve(target: &str) -> Result<String, String> {
    resolve_target(repo().path(), target)
}

#[test]
fn full_addresses_pass_through_and_other_schemes_are_refused() {
    assert_eq!(
        resolve(" https://example.com/a?b#c ").unwrap(),
        "https://example.com/a?b#c"
    );
    assert_eq!(resolve("file:///tmp/a.html").unwrap(), "file:///tmp/a.html");
    assert!(resolve("ftp://example.com").is_err());
    assert!(resolve("tauri://localhost").is_err());
    assert!(resolve("javascript:alert(1)").is_err());
    assert!(resolve("").is_err());
}

#[test]
fn a_repository_file_becomes_a_file_url_that_keeps_its_fragment() {
    let page = resolve("docs/index.html#usage").unwrap();
    assert!(page.starts_with("file:///"), "{page}");
    assert!(page.ends_with("/docs/index.html#usage"), "{page}");
    assert!(resolve("./docs/index.html")
        .unwrap()
        .ends_with("/docs/index.html"));
    assert!(resolve("docs/my page.html")
        .unwrap()
        .ends_with("/docs/my%20page.html"));
}

#[test]
fn a_missing_html_file_is_reported_rather_than_looked_up_on_the_web() {
    for target in ["missing.html", "docs/missing.html", "./missing.htm"] {
        let error = resolve(target).unwrap_err();
        assert!(error.contains("no file named"), "{target}: {error}");
    }
}

#[test]
fn a_bare_host_gets_a_scheme() {
    assert_eq!(
        resolve("localhost:3000/app").unwrap(),
        "http://localhost:3000/app"
    );
    assert_eq!(resolve("127.0.0.1:8080").unwrap(), "http://127.0.0.1:8080/");
    assert_eq!(resolve("[::1]:8080").unwrap(), "http://[::1]:8080/");
    assert_eq!(
        resolve("example.com/a.html").unwrap(),
        "https://example.com/a.html"
    );
    assert!(resolve("npm run dev").is_err());
    assert!(resolve("readme").is_err());
}
