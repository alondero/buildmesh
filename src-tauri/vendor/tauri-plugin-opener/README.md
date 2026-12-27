# Vendored tauri-plugin-opener

This is `tauri-plugin-opener` 2.7.3 from
[`tauri-apps/plugins-workspace`](https://github.com/tauri-apps/plugins-workspace),
vendored with one security fix so the crate leaves the dependency tree's
affected `zbus` 5 line.

RUSTSEC-2026-0724 affects `zbus` before 6.9.0: a D-Bus message carrying an
unknown header field makes the connection stop reading. The crate's only
released dependency requirement is `zbus ^5.9`, while `zbus 6.9.0` fixes the
advisory and removes the blocking API. The Linux/BSD `reveal_item_in_dir`
implementation in `src/reveal_item_in_dir.rs` is therefore ported to zbus 6.9's
async API, run through `zbus::block_on` on a dedicated thread as before.

Remove this vendored copy and go back to the crates.io dependency once a
published `tauri-plugin-opener` release requires `zbus >= 6.9.0`
(upstream tracking issue: `tauri-apps/plugins-workspace#3716`).
