use super::crypto_provider;

#[test]
fn crypto_provider_is_the_ring_backend() {
    use rustls::crypto::ring;

    let groups: Vec<_> = crypto_provider()
        .kx_groups
        .iter()
        .map(|group| group.name())
        .collect();
    let expected: Vec<_> = ring::DEFAULT_KX_GROUPS
        .iter()
        .map(|group| group.name())
        .collect();

    assert_eq!(groups, expected);
    assert!(
        !groups
            .iter()
            .any(|group| format!("{group:?}").contains("MLKEM")),
        "ring ships no post-quantum key exchange; got {groups:?}"
    );
}
