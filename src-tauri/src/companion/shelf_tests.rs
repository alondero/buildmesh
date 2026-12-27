use super::*;

fn read_to_the_end(shelf: &Shelf, first: &Value, cap: usize) -> String {
    let mut text = first["partial"].as_str().unwrap().to_owned();
    let mut next = first["next_offset"].as_u64();
    while let Some(offset) = next {
        let page = shelf
            .page(
                first["result"].as_u64().unwrap() as usize,
                offset as usize,
                cap,
            )
            .unwrap();
        assert_eq!(page["offset"], offset);
        text.push_str(page["partial"].as_str().unwrap());
        next = page["next_offset"].as_u64();
    }
    text
}

#[test]
fn an_oversized_result_is_read_to_its_end() {
    let mut shelf = Shelf::default();
    let whole = json!({"diff": "é😀\n\"x\"".repeat(5_000)});
    let first = shelf.fit(whole.clone(), 1_001);
    assert_eq!(first["truncated"], true);
    assert_eq!(first["total_bytes"], whole.to_string().len());
    assert!(first["note"].as_str().unwrap().contains("read_result"));
    let text = read_to_the_end(&shelf, &first, 1_001);
    assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), whole);
}

#[test]
fn a_result_that_fits_is_untouched() {
    let mut shelf = Shelf::default();
    let small = json!({"nodes": []});
    assert_eq!(shelf.fit(small.clone(), 1_000), small);
    assert!(shelf.page(1, 0, 10).is_err(), "nothing was kept");
}

#[test]
fn a_page_shortened_again_still_points_at_the_next_byte() {
    let mut shelf = Shelf::default();
    let whole = json!("abcdefghij".repeat(1_000));
    let first = shelf.fit(whole.clone(), 5_000);
    let shorter = cut(&first, 1_200).unwrap();
    assert_eq!(shorter["next_offset"], 1_200);
    assert_eq!(
        read_to_the_end(&shelf, &shorter, 5_000),
        whole.as_str().unwrap()
    );
    let last = shelf.page(1, 9_000, 5_000).unwrap();
    assert_eq!(last["truncated"], false);
    let last = cut(&last, 400).unwrap();
    assert_eq!(last["truncated"], true);
    assert_eq!(last["next_offset"], 9_400);
}

#[test]
fn a_page_request_outside_the_result_is_refused() {
    let mut shelf = Shelf::default();
    shelf.fit(json!("😀".repeat(100)), 40);
    assert!(shelf.page(0, 0, 40).is_err());
    assert!(shelf.page(2, 0, 40).is_err());
    assert!(shelf.page(1, 400, 40).unwrap_err().contains("ends at"));
    assert!(shelf.page(1, usize::MAX, 40).is_err());
    let tiny = shelf.page(1, 0, 1).unwrap();
    assert_eq!(tiny["partial"], "😀", "a page always advances");
}

#[test]
fn results_read_together_fit_together_and_only_long_ones_are_cut() {
    let mut shelf = Shelf::default();
    let long = |name: &str| json!({ "text": format!("{name} {}", "\"\\\n".repeat(20_000)) });
    let shown = shelf.fit_all(
        vec![
            ("inspect_node".into(), long("first")),
            ("get_machine_load".into(), json!({"supported": true})),
            ("get_node_changes".into(), long("second")),
        ],
        20_000,
    );
    assert!(
        shown.to_string().len() <= 20_000,
        "{}",
        shown.to_string().len()
    );
    let results = shown["results"].as_array().unwrap();
    assert_eq!(results[1]["result"], json!({"supported": true}));
    for (index, name) in [(0, "first"), (2, "second")] {
        let text = read_to_the_end(&shelf, &results[index]["result"], 20_000);
        assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), long(name));
    }
}
