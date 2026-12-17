use super::*;
use base64::Engine;
use std::cell::RefCell;
use std::path::{Path, PathBuf};

const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR";

struct Checkout {
    _dir: tempfile::TempDir,
    root: PathBuf,
    outside: PathBuf,
}

fn checkout() -> Checkout {
    let dir = tempfile::tempdir().expect("temp dir");
    let root = dir.path().join("repo");
    let outside = dir.path().join("secrets");
    fs::create_dir_all(root.join("docs/pr-screenshots/x")).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(root.join("docs/pr-screenshots/x/after.png"), PNG).unwrap();
    fs::write(outside.join("leak.png"), PNG).unwrap();
    Checkout {
        _dir: dir,
        root,
        outside,
    }
}

fn link_dir(link: &Path, target: &Path) {
    #[cfg(windows)]
    crate::env::test_helpers::junction_dir(link, target);
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).expect("symlink");
}

#[test]
fn relative_image_inside_the_checkout_is_served_with_its_bytes() {
    let c = checkout();
    let image = read_image_at(
        &c.root,
        "docs/pr-screenshots/x/after.png",
        CHAT_IMAGE_MAX_BYTES,
    );
    assert_eq!(image.status, ChatFileStatus::Ok);
    assert_eq!(image.mime.as_deref(), Some("image/png"));
    let data = base64::engine::general_purpose::STANDARD
        .decode(image.data.expect("image data"))
        .unwrap();
    assert_eq!(data, PNG);
}

#[test]
fn dot_slash_and_backslash_spellings_resolve_inside_the_checkout() {
    let c = checkout();
    for spelling in [
        "./docs/pr-screenshots/x/after.png",
        "docs\\pr-screenshots\\x\\after.png",
        "docs/pr-screenshots/../pr-screenshots/x/after.png",
    ] {
        #[cfg(unix)]
        if spelling.contains('\\') {
            continue;
        }
        assert_eq!(
            read_image_at(&c.root, spelling, CHAT_IMAGE_MAX_BYTES).status,
            ChatFileStatus::Ok,
            "{spelling}"
        );
    }
}

#[test]
fn absolute_path_inside_the_checkout_is_served() {
    let c = checkout();
    let absolute = c.root.join("docs/pr-screenshots/x/after.png");
    let image = read_image_at(&c.root, &absolute.to_string_lossy(), CHAT_IMAGE_MAX_BYTES);
    assert_eq!(image.status, ChatFileStatus::Ok);
}

#[test]
fn dot_dot_escape_is_refused_whether_or_not_the_target_exists() {
    let c = checkout();
    for escape in [
        "../secrets/leak.png",
        "../secrets/absent.png",
        "docs/../../secrets/leak.png",
    ] {
        let image = read_image_at(&c.root, escape, CHAT_IMAGE_MAX_BYTES);
        assert_eq!(image.status, ChatFileStatus::Outside, "{escape}");
        assert!(image.data.is_none());
        assert_eq!(
            read_preview_at(&c.root, escape, CHAT_PREVIEW_MAX_BYTES).status,
            ChatFileStatus::Outside,
            "{escape}"
        );
    }
}

#[test]
fn absolute_path_through_another_spelling_of_the_checkout_is_served() {
    let c = checkout();
    let alias = c.root.parent().unwrap().join("repo-alias");
    link_dir(&alias, &c.root);
    let real = c
        .root
        .join("docs")
        .join("pr-screenshots")
        .join("x")
        .join("after.png");
    assert_eq!(
        read_image_at(&alias, &real.to_string_lossy(), CHAT_IMAGE_MAX_BYTES).status,
        ChatFileStatus::Ok
    );
    let absent = c.outside.join("absent.png");
    assert_eq!(
        read_image_at(&alias, &absent.to_string_lossy(), CHAT_IMAGE_MAX_BYTES).status,
        ChatFileStatus::Outside
    );
}

#[test]
fn absolute_path_outside_the_checkout_is_refused() {
    let c = checkout();
    let leak = c.outside.join("leak.png");
    let image = read_image_at(&c.root, &leak.to_string_lossy(), CHAT_IMAGE_MAX_BYTES);
    assert_eq!(image.status, ChatFileStatus::Outside);
    assert!(image.data.is_none());
}

#[test]
fn a_link_inside_the_checkout_that_points_outside_is_refused() {
    let c = checkout();
    link_dir(&c.root.join("docs").join("escape"), &c.outside);
    let image = read_image_at(&c.root, "docs/escape/leak.png", CHAT_IMAGE_MAX_BYTES);
    assert_eq!(image.status, ChatFileStatus::Outside);
    assert!(image.data.is_none());
}

#[test]
fn home_unc_and_protocol_relative_paths_are_refused() {
    let c = checkout();
    for path in [
        "~/leak.png",
        "//host/share/leak.png",
        "\\\\host\\share\\leak.png",
        "",
    ] {
        assert_eq!(
            confine(&c.root, path).unwrap_err(),
            ChatFileStatus::Outside,
            "{path:?}"
        );
    }
}

#[test]
fn missing_file_and_directory_report_their_own_states() {
    let c = checkout();
    assert_eq!(
        read_image_at(&c.root, "docs/moved.png", CHAT_IMAGE_MAX_BYTES).status,
        ChatFileStatus::Missing
    );
    assert_eq!(
        read_preview_at(&c.root, "docs", CHAT_PREVIEW_MAX_BYTES).status,
        ChatFileStatus::NotFile
    );
}

#[test]
fn an_image_over_the_size_limit_is_not_served() {
    let c = checkout();
    let image = read_image_at(&c.root, "docs/pr-screenshots/x/after.png", 4);
    assert_eq!(image.status, ChatFileStatus::TooLarge);
    assert_eq!(image.size, Some(PNG.len() as u64));
    assert!(image.data.is_none());
}

#[test]
fn non_image_content_is_not_served_even_with_an_image_extension() {
    let c = checkout();
    fs::write(c.root.join("fake.png"), "#!/bin/sh\necho pwned\n").unwrap();
    fs::write(
        c.root.join("page.svg"),
        "<html><script>alert(1)</script></html>",
    )
    .unwrap();
    for path in ["fake.png", "page.svg"] {
        let image = read_image_at(&c.root, path, CHAT_IMAGE_MAX_BYTES);
        assert_eq!(image.status, ChatFileStatus::Unsupported, "{path}");
        assert!(image.data.is_none());
    }
}

#[test]
fn each_allowed_image_type_is_recognised_by_its_content() {
    let c = checkout();
    let cases: [(&str, &[u8], &str); 5] = [
        ("a.jpg", b"\xFF\xD8\xFF\xE0rest", "image/jpeg"),
        ("a.gif", b"GIF89a....", "image/gif"),
        ("a.webp", b"RIFF\0\0\0\0WEBPVP8 ", "image/webp"),
        (
            "a.svg",
            b"\xEF\xBB\xBF<?xml version=\"1.0\"?>\n<svg xmlns=\"http://www.w3.org/2000/svg\"/>",
            "image/svg+xml",
        ),
        ("diagram.png", PNG, "image/png"),
    ];
    for (name, bytes, mime) in cases {
        fs::write(c.root.join(name), bytes).unwrap();
        let image = read_image_at(&c.root, name, CHAT_IMAGE_MAX_BYTES);
        assert_eq!(image.mime.as_deref(), Some(mime), "{name}");
    }
}

#[test]
fn text_preview_returns_the_file_content() {
    let c = checkout();
    fs::write(c.root.join("notes.md"), "one\ntwo\nthree\n").unwrap();
    let preview = read_preview_at(&c.root, "notes.md", CHAT_PREVIEW_MAX_BYTES);
    assert_eq!(preview.status, ChatFileStatus::Ok);
    assert_eq!(preview.content.as_deref(), Some("one\ntwo\nthree\n"));
}

#[test]
fn binary_or_oversized_files_have_no_text_preview() {
    let c = checkout();
    fs::write(c.root.join("big.log"), "x".repeat(64)).unwrap();
    let binary = read_preview_at(
        &c.root,
        "docs/pr-screenshots/x/after.png",
        CHAT_PREVIEW_MAX_BYTES,
    );
    assert_eq!(binary.status, ChatFileStatus::Unsupported);
    assert!(binary.content.is_none());
    let big = read_preview_at(&c.root, "big.log", 16);
    assert_eq!(big.status, ChatFileStatus::TooLarge);
    assert!(big.content.is_none());
}

fn scripts(c: &Checkout) -> [&'static str; 3] {
    let marker = c.root.join("executed");
    let marker = marker.to_string_lossy();
    fs::write(
        c.root.join("script.sh"),
        format!("#!/bin/sh\ntouch '{marker}'\n"),
    )
    .unwrap();
    fs::write(
        c.root.join("run.ps1"),
        format!("New-Item -ItemType File '{marker}'\n"),
    )
    .unwrap();
    fs::write(
        c.root.join("tool.py"),
        format!("open(r'{marker}', 'w').close()\n"),
    )
    .unwrap();
    ["script.sh", "run.ps1", "tool.py"]
}

#[test]
fn scripts_open_only_as_an_argument_to_the_configured_editor() {
    let c = checkout();
    for script in scripts(&c) {
        let launches = RefCell::new(Vec::<(String, PathBuf)>::new());
        open_confined_in_editor(&c.root, script, Some("my-editor"), |editor, target| {
            launches
                .borrow_mut()
                .push((editor.to_string(), target.to_path_buf()));
            Ok(())
        })
        .expect("the editor launch is accepted");
        let launches = launches.into_inner();
        assert_eq!(launches.len(), 1, "{script}");
        assert_eq!(launches[0].0, "my-editor", "{script}");
        assert_eq!(
            launches[0].1,
            simplified(fs::canonicalize(c.root.join(script)).unwrap()),
            "{script}"
        );
    }
    assert!(!c.root.join("executed").exists());
}

#[test]
fn without_an_editor_setting_nothing_is_launched() {
    let c = checkout();
    for script in scripts(&c) {
        for editor in [None, Some(""), Some("   ")] {
            let mut launched = false;
            let error = open_confined_in_editor(&c.root, script, editor, |_, _| {
                launched = true;
                Ok(())
            })
            .unwrap_err();
            assert!(!launched, "{script} {editor:?}");
            assert!(error.contains("External editor"), "{error}");
        }
    }
    assert!(!c.root.join("executed").exists());
}

#[test]
fn the_editor_is_never_handed_a_path_outside_the_checkout() {
    let c = checkout();
    let mut launched = false;
    let error =
        open_confined_in_editor(&c.root, "../secrets/leak.png", Some("my-editor"), |_, _| {
            launched = true;
            Ok(())
        })
        .unwrap_err();
    assert!(!launched);
    assert!(error.contains("outside"), "{error}");
}
