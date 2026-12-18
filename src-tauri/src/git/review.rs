use crate::models::{ChangeSetReview, ReviewGroup};
pub const LARGE_REVIEW_FILES: usize = 20;
pub const LARGE_REVIEW_LINES: usize = 800;

const LOCKFILES: &[&str] = &[
    "package-lock.json",
    "npm-shrinkwrap.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "bun.lock",
    "bun.lockb",
    "cargo.lock",
    "gemfile.lock",
    "poetry.lock",
    "uv.lock",
    "pipfile.lock",
    "composer.lock",
    "go.sum",
    "podfile.lock",
    "package.resolved",
    "mix.lock",
    "pubspec.lock",
    "flake.lock",
    "packages.lock.json",
    "gradle.lockfile",
    "pdm.lock",
    "rye.lock",
];

const GENERATED_DIRS: &[&str] = &[
    "generated",
    "__generated__",
    "dist",
    "build",
    "coverage",
    "node_modules",
    ".next",
    ".nuxt",
    "out",
    "target",
    "vendor",
    "gen",
];

const TEST_DIRS: &[&str] = &[
    "test",
    "tests",
    "__tests__",
    "__test__",
    "__specs__",
    "e2e",
    "androidtest",
    "testfixtures",
];
pub fn classify_path(path: &str) -> ReviewGroup {
    let normalized = path.replace('\\', "/").to_ascii_lowercase();
    let segments: Vec<&str> = normalized
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect();
    let Some((file_name, dirs)) = segments.split_last() else {
        return ReviewGroup::Source;
    };
    if dirs.first() == Some(&"docs") {
        return ReviewGroup::Source;
    }
    if is_snapshot(file_name, dirs) {
        return ReviewGroup::Snapshot;
    }
    if is_lockfile(file_name) {
        return ReviewGroup::Lockfile;
    }
    if is_generated(file_name, dirs) {
        return ReviewGroup::Generated;
    }
    if is_test(file_name, dirs) {
        return ReviewGroup::Tests;
    }
    ReviewGroup::Source
}
pub fn review_sort_key(path: &str) -> (u8, String) {
    (classify_path(path).rank(), path.to_string())
}

fn is_snapshot(file_name: &str, dirs: &[&str]) -> bool {
    dirs.iter()
        .any(|dir| matches!(*dir, "__snapshots__" | "snapshots" | "snapshot"))
        || file_name.ends_with(".snap")
        || file_name.contains(".snap.")
        || file_name.ends_with(".snapshot")
        || file_name.contains(".snapshot.")
        || file_name.ends_with(".approved.txt")
}

fn is_lockfile(file_name: &str) -> bool {
    LOCKFILES.contains(&file_name) || file_name.ends_with(".lock") || file_name.ends_with(".lockb")
}

fn is_generated(file_name: &str, dirs: &[&str]) -> bool {
    if dirs.iter().any(|dir| GENERATED_DIRS.contains(dir)) {
        return true;
    }
    file_name.contains(".generated.")
        || file_name.starts_with("generated.")
        || file_name.contains(".gen.")
        || file_name.ends_with(".g.dart")
        || file_name.ends_with(".freezed.dart")
        || file_name.ends_with(".g.cs")
        || file_name.ends_with(".designer.cs")
        || file_name.ends_with(".pb.go")
        || file_name.ends_with(".pb.cc")
        || file_name.ends_with(".pb.h")
        || file_name.ends_with(".pb.ts")
        || file_name.ends_with("_pb2.py")
        || file_name.ends_with("_pb2.pyi")
        || file_name.ends_with("_pb2_grpc.py")
        || file_name.ends_with("_grpc.pb.go")
        || file_name.ends_with(".min.js")
        || file_name.ends_with(".min.css")
        || file_name.ends_with(".bundle.js")
        || file_name == ".map"
        || file_name.ends_with(".map")
}

fn is_test(file_name: &str, dirs: &[&str]) -> bool {
    if dirs.iter().any(|dir| TEST_DIRS.contains(dir)) {
        return true;
    }
    if file_name.contains(".test.") || file_name.contains(".spec.") {
        return true;
    }
    let stem = file_name
        .rsplit_once('.')
        .map(|(stem, _extension)| stem)
        .unwrap_or(file_name);
    stem.starts_with("test_")
        || stem.ends_with("_test")
        || stem.ends_with("_tests")
        || stem.ends_with("_spec")
        || stem.ends_with(".test")
        || stem.ends_with(".spec")
}
pub fn summarize_changed_files<'a>(
    files: impl IntoIterator<Item = (&'a str, usize, usize)>,
) -> ChangeSetReview {
    let mut summary = ChangeSetReview {
        reading_files: 0,
        reading_additions: 0,
        reading_deletions: 0,
        mechanical_files: 0,
        mechanical_additions: 0,
        mechanical_deletions: 0,
        suggest_split: false,
        split_prompt: String::new(),
    };
    for (path, additions, deletions) in files {
        if classify_path(path).is_mechanical() {
            summary.mechanical_files += 1;
            summary.mechanical_additions += additions;
            summary.mechanical_deletions += deletions;
        } else {
            summary.reading_files += 1;
            summary.reading_additions += additions;
            summary.reading_deletions += deletions;
        }
    }
    let reading_lines = summary.reading_additions + summary.reading_deletions;
    summary.suggest_split =
        summary.reading_files >= LARGE_REVIEW_FILES || reading_lines >= LARGE_REVIEW_LINES;
    if summary.suggest_split {
        let file_word = if summary.reading_files == 1 {
            "file"
        } else {
            "files"
        };
        let line_word = if reading_lines == 1 { "line" } else { "lines" };
        summary.split_prompt = format!(
            "This change set is large ({} {} and {} changed {} need reading). Please split it into smaller, reviewable changes, keeping mechanical changes separate from source and tests, and tell me how to review each part.",
            summary.reading_files, file_word, reading_lines, line_word
        );
    }
    summary
}

#[cfg(test)]
#[path = "review_tests.rs"]
mod tests;
