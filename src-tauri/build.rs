fn main() {
    // Without these Cargo only re-runs build.rs when this file itself
    // changes, so a `git pull` between builds leaves the embedded SHA
    // stale. packed-refs covers fresh clones; the current branch's ref
    // covers the common dev case; HEAD covers detached HEAD. The paths come
    // from git because `.git` is not under this crate (and is a file in a
    // worktree, whose HEAD lives in the per-worktree git dir). Only existing
    // paths are watched: Cargo re-runs a build script on every build while a
    // watched path is missing, which rebuilt the whole crate on every cargo
    // invocation. Only this branch's ref is watched, not all of `refs/`, so
    // commits in other worktrees do not rebuild this one.
    let git_output = |args: &[&str]| {
        std::process::Command::new("git")
            .args(args)
            .output()
            .ok()
            .filter(|o| o.status.success())
            .and_then(|o| String::from_utf8(o.stdout).ok())
            .map(|s| s.trim().to_owned())
    };
    let git_path = |args: &[&str]| git_output(args).map(std::path::PathBuf::from);
    let mut watched = Vec::new();
    if let Some(git_dir) = git_path(&["rev-parse", "--git-dir"]) {
        watched.push(git_dir.join("HEAD"));
    }
    if let Some(common_dir) = git_path(&["rev-parse", "--git-common-dir"]) {
        watched.push(common_dir.join("packed-refs"));
        watched.push(common_dir.join("refs/tags"));
        if let Some(branch_ref) = git_path(&["symbolic-ref", "-q", "HEAD"]) {
            watched.push(common_dir.join(branch_ref));
        }
    }
    for path in watched.iter().filter(|path| path.exists()) {
        println!("cargo:rerun-if-changed={}", path.display());
    }
    println!("cargo:rerun-if-changed=src");

    let git_sha = git_output(&["describe", "--tags", "--always", "--dirty"])
        .unwrap_or_else(|| "unknown".to_string());
    let git_commit = git_output(&["rev-parse", "HEAD"]).unwrap_or_else(|| "unknown".to_string());
    let git_short =
        git_output(&["rev-parse", "--short=7", "HEAD"]).unwrap_or_else(|| "unknown".to_string());
    let build_time = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    println!("cargo:rustc-env=GIT_SHA={git_sha}");
    println!("cargo:rustc-env=BUILDMESH_GIT_COMMIT={git_commit}");
    println!("cargo:rustc-env=BUILDMESH_GIT_SHA_SHORT={git_short}");
    println!("cargo:rustc-env=BUILDMESH_BUILD_TIME_UNIX_S={build_time}");

    // The shard runner refuses a Buildmesh library test executable that does
    // not carry this stamp. Cargo keys a shared target by package metadata, so
    // another worktree's unchanged files can look fresh and its executable is
    // what `cargo test --no-run` reports (issue #2339). The manifest directory
    // is stable for one worktree and different for another, and the runner
    // hashes it with the same FNV-1a.
    println!("cargo:rerun-if-env-changed=BUILDMESH_TEST_ARTIFACT_OWNER");
    let manifest_dir = std::env::var("CARGO_MANIFEST_DIR").unwrap_or_default();
    let stamped =
        std::env::var("BUILDMESH_TEST_ARTIFACT_OWNER").is_ok_and(|value| !value.is_empty());
    let artifact_owner = if stamped {
        println!("cargo:rerun-if-env-changed=CARGO_MANIFEST_DIR");
        artifact_owner_stamp(&manifest_dir)
    } else {
        "buildmesh-artifact-owner-unstamped".to_owned()
    };
    println!("cargo:rustc-env=BUILDMESH_ARTIFACT_OWNER={artifact_owner}");

    // rust-embed for the mobile bundle resolves its `folder` path at
    // compile time. Make sure the directory exists even on a fresh
    // checkout where `npm run build` has not yet run, so cargo build
    // never fails on a missing path.
    let mobile_dist = std::path::Path::new("../dist/mobile");
    if !mobile_dist.exists() {
        let _ = std::fs::create_dir_all(mobile_dist);
    }

    // Windows test binary lacks the comctl32 v6 manifest that tauri-build
    // embeds into [[bin]] targets, so cargo test --lib exits with
    // STATUS_ENTRYPOINT_NOT_FOUND when the loader can't find
    // TaskDialogIndirect in System32's v5 comctl32. Delay-loading defers
    // the resolution; test code never calls these APIs so the DLL never loads.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        println!("cargo:rustc-link-arg=/DELAYLOAD:comctl32.dll");
        println!("cargo:rustc-link-lib=delayimp");

        println!("cargo:rerun-if-changed=../scripts/prepare-conpty.mjs");
        println!("cargo:rerun-if-changed=../scripts/conpty-LICENSE.txt");
        let out_dir = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
        let profile_dir = out_dir.ancestors().nth(3).expect("Cargo profile directory");
        let status = std::process::Command::new("node")
            .arg("../scripts/prepare-conpty.mjs")
            .arg(std::env::var("CARGO_CFG_TARGET_ARCH").unwrap())
            .arg(profile_dir)
            .status()
            .expect("Node.js is required to stage the Windows ConPTY runtime");
        assert!(
            status.success(),
            "failed to prepare the pinned Microsoft ConPTY runtime"
        );
        println!("cargo:rustc-link-search=native={}", profile_dir.display());
    }

    tauri_build::build()
}

fn artifact_owner_stamp(manifest_dir: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in manifest_dir.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("buildmesh-artifact-owner-{hash:016x}")
}
