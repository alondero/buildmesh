use std::env;

pub fn release_profile() -> bool {
    env::var("PROFILE").as_deref() == Ok("release")
}

pub fn app_build() -> bool {
    println!("cargo:rerun-if-env-changed=TAURI_CLI_VERBOSITY");
    release_profile() || env::var_os("TAURI_CLI_VERBOSITY").is_some()
}

pub fn stamp_artifact_owner() {
    let mut owner = "buildmesh-artifact-owner-unstamped".to_owned();
    if !release_profile() {
        println!("cargo:rerun-if-env-changed=BUILDMESH_TEST_ARTIFACT_OWNER");
        if env::var("BUILDMESH_TEST_ARTIFACT_OWNER").is_ok_and(|value| !value.is_empty()) {
            println!("cargo:rerun-if-env-changed=CARGO_MANIFEST_DIR");
            owner = artifact_owner_stamp(&env::var("CARGO_MANIFEST_DIR").unwrap_or_default());
        }
    }
    println!("cargo:rustc-env=BUILDMESH_ARTIFACT_OWNER={owner}");
}

pub fn suppress_pdb_files() {
    println!("cargo:rerun-if-env-changed=BUILDMESH_RUST_DEBUG_SYMBOLS");
    let symbols_requested = env::var("BUILDMESH_RUST_DEBUG_SYMBOLS")
        .is_ok_and(|value| !matches!(value.trim().to_lowercase().as_str(), "" | "0" | "false"));
    let msvc = env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc");
    let debug_info = env::var("DEBUG").is_ok_and(|value| value != "false" && value != "0");
    if msvc && !app_build() && !debug_info && !symbols_requested {
        println!("cargo:rustc-link-arg=/DEBUG:NONE");
    }
}

fn artifact_owner_stamp(manifest_dir: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in manifest_dir.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("buildmesh-artifact-owner-{hash:016x}")
}
