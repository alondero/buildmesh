use super::*;
use crate::db::test_support::isolated;
use crate::models::RoomMessageKind;

fn message(id: &str, at: i64) -> RoomMessage {
    RoomMessage {
        id: id.to_string(),
        author: "fix-login".to_string(),
        kind: RoomMessageKind::Node,
        text: format!("Report {id}"),
        at,
        node_id: Some(7),
        recipient: None,
        recipient_node_id: None,
        receipt: None,
        event: None,
        status: None,
        choices: None,
        request_key: None,
        pr: None,
        circuit: None,
        action: None,
    }
}

fn entry(id: &str, at: i64, category: RelayCategory, mesh_id: Option<i64>) -> RelayMessage {
    RelayMessage {
        seq: 0,
        category,
        mesh_id,
        source_message_id: Some(format!("source/{id}")),
        resolved_at: None,
        message: message(id, at),
    }
}

fn ids(messages: &[RelayMessage]) -> Vec<&str> {
    messages
        .iter()
        .map(|message| message.message.id.as_str())
        .collect()
}

#[test]
fn a_promoted_milestone_is_stored_once_with_its_source_back_links() {
    let _db = isolated();
    let first = record_relay_message(
        &entry("m/3/q", 100, RelayCategory::NeedsYou, Some(3)),
        false,
    )
    .unwrap()
    .expect("the first record is stored");
    let again = record_relay_message(
        &entry("m/3/q", 100, RelayCategory::NeedsYou, Some(3)),
        false,
    )
    .unwrap();

    assert!(first.seq > 0);
    assert_eq!(again, None, "the same milestone is not stored twice");
    let (stored, latest) = list_relay_messages(0, 50).unwrap();
    assert_eq!(ids(&stored), ["m/3/q"]);
    assert_eq!(latest, first.seq);
    assert_eq!(stored[0].mesh_id, Some(3));
    assert_eq!(stored[0].source_message_id.as_deref(), Some("source/m/3/q"));
    assert_eq!(stored[0].message.node_id, Some(7));
    assert_eq!(stored[0].category, RelayCategory::NeedsYou);
}

#[test]
fn a_changed_row_gets_a_newer_sequence_so_incremental_readers_see_it() {
    let _db = isolated();
    let question = entry("m/3/q", 100, RelayCategory::NeedsYou, Some(3));
    let first = record_relay_message(&question, false).unwrap().unwrap();
    let other = record_relay_message(
        &entry("m/3/pr", 200, RelayCategory::PrMerged, Some(3)),
        false,
    )
    .unwrap()
    .unwrap();
    let resolved = RelayMessage {
        resolved_at: Some(300),
        ..question.clone()
    };

    let changed = record_relay_message(&resolved, true).unwrap().unwrap();
    let unchanged = record_relay_message(&resolved, true).unwrap();

    assert!(changed.seq > other.seq && other.seq > first.seq);
    assert_eq!(
        unchanged, None,
        "replacing with identical content changes nothing"
    );
    let (since, latest) = list_relay_messages(other.seq, 50).unwrap();
    assert_eq!(ids(&since), ["m/3/q"]);
    assert_eq!(since[0].resolved_at, Some(300));
    assert_eq!(latest, changed.seq);
    let (all, _) = list_relay_messages(0, 50).unwrap();
    assert_eq!(
        ids(&all),
        ["m/3/q", "m/3/pr"],
        "the first page stays in time order"
    );
}

#[test]
fn the_first_page_is_the_newest_rows_oldest_first() {
    let _db = isolated();
    for (id, at) in [("a", 100), ("b", 200), ("c", 300), ("d", 400)] {
        record_relay_message(&entry(id, at, RelayCategory::CheckIn, Some(1)), false).unwrap();
    }

    let (page, _) = list_relay_messages(0, 2).unwrap();

    assert_eq!(ids(&page), ["c", "d"]);
}

#[test]
fn a_cursor_page_returns_every_row_after_the_cursor_whatever_the_limit() {
    let _db = isolated();
    for (id, at) in [("a", 100), ("b", 200), ("c", 300), ("d", 400)] {
        record_relay_message(&entry(id, at, RelayCategory::CheckIn, Some(1)), false).unwrap();
    }
    let (all, _) = list_relay_messages(0, 50).unwrap();
    let after_a = all[0].seq;

    let (rest, latest) = list_relay_messages(after_a, 1).unwrap();

    assert_eq!(ids(&rest), ["b", "c", "d"]);
    assert_eq!(latest, all[3].seq);
}

#[test]
fn retention_is_a_row_cap_that_drops_the_oldest_and_keeps_quiet_history() {
    let _db = isolated();
    let conn = crate::db::write_conn();
    let ancient = entry("ancient", 1, RelayCategory::CheckIn, Some(1));
    record_relay_message_inner(&conn, &ancient, false).unwrap();
    for index in 0..RELAY_RETENTION as i64 - 1 {
        let row = entry(
            &format!("row/{index}"),
            1_000 + index,
            RelayCategory::CheckIn,
            Some(2),
        );
        insert_inner(&conn, &row).unwrap();
    }
    let count = |conn: &Connection| -> i64 {
        conn.query_row("SELECT COUNT(*) FROM relay_messages", [], |row| row.get(0))
            .unwrap()
    };
    assert_eq!(count(&conn), RELAY_RETENTION as i64);
    assert!(
        relay_message_inner(&conn, "ancient").unwrap().is_some(),
        "an old row inside the cap is kept however long ago it was written"
    );

    let newest = entry("newest", 9_000_000, RelayCategory::CheckIn, Some(2));
    record_relay_message_inner(&conn, &newest, false).unwrap();

    assert_eq!(count(&conn), RELAY_RETENTION as i64);
    assert!(relay_message_inner(&conn, "ancient").unwrap().is_none());
    assert!(relay_message_inner(&conn, "newest").unwrap().is_some());
}

#[test]
fn a_row_written_at_the_cap_is_kept_even_when_its_timestamp_is_the_oldest() {
    let _db = isolated();
    let conn = crate::db::write_conn();
    for index in 0..RELAY_RETENTION as i64 {
        let row = entry(
            &format!("row/{index}"),
            1_000 + index,
            RelayCategory::CheckIn,
            Some(2),
        );
        insert_inner(&conn, &row).unwrap();
    }

    let late = entry("late", 1, RelayCategory::Blocked, Some(1));
    let stored = record_relay_message_inner(&conn, &late, false)
        .unwrap()
        .expect("the new row is announced");

    let kept = relay_message_inner(&conn, "late")
        .unwrap()
        .expect("the announced row is stored");
    assert_eq!(kept.seq, stored.seq);
    assert!(relay_message_inner(&conn, "row/0").unwrap().is_none());
}

#[test]
fn a_read_cursor_only_moves_forward() {
    let _db = isolated();

    assert_eq!(advance_read_cursor(RELAY_SCOPE, 500).unwrap(), Some(500));
    assert_eq!(advance_read_cursor(RELAY_SCOPE, 400).unwrap(), None);
    assert_eq!(advance_read_cursor(RELAY_SCOPE, 500).unwrap(), None);
    assert_eq!(advance_read_cursor(RELAY_SCOPE, 900).unwrap(), Some(900));
}

#[test]
fn relay_unread_counts_incoming_rows_after_the_cursor_and_nothing_before_one_exists() {
    let _db = isolated();
    record_relay_message(&entry("old", 100, RelayCategory::PrMerged, Some(1)), false).unwrap();
    record_relay_message(&entry("new", 300, RelayCategory::NeedsYou, Some(1)), false).unwrap();
    record_relay_message(
        &entry("mine", 400, RelayCategory::Directive, Some(1)),
        false,
    )
    .unwrap();
    record_relay_message(&entry("card", 500, RelayCategory::Action, None), false).unwrap();

    assert_eq!(relay_unread_count().unwrap(), 0);

    advance_read_cursor(RELAY_SCOPE, 200).unwrap();
    assert_eq!(relay_unread_count().unwrap(), 1);
}

#[test]
fn channel_unread_is_counted_on_the_server_for_every_mesh_with_a_cursor() {
    let _db = isolated();
    let mut status = message("status/7/2026-12-19T10:00:00Z/running", 300);
    status.event = Some(RoomEvent::Status);
    let legacy_status = message("status/7/2026-12-19T10:01:00Z/idle", 310);
    let legacy_question = message("status/7/2026-12-19T10:02:00Z/awaiting_input", 320);
    let mut mine = message("mine", 330);
    mine.kind = RoomMessageKind::User;
    for row in [
        message("before", 100),
        message("said", 250),
        status,
        legacy_status,
        legacy_question,
        mine,
    ] {
        crate::db::append_room_message(4, &row, false, &[]).unwrap();
    }
    crate::db::append_room_message(5, &message("other", 900), false, &[]).unwrap();

    assert_eq!(channel_unread_counts().unwrap(), []);

    advance_read_cursor(&mesh_scope(4), 200).unwrap();
    assert_eq!(channel_unread_counts().unwrap(), [(4, 2, 200)]);

    advance_read_cursor(&mesh_scope(4), 400).unwrap();
    advance_read_cursor(&mesh_scope(5), 100).unwrap();
    assert_eq!(channel_unread_counts().unwrap(), [(4, 0, 400), (5, 1, 100)]);
}

#[test]
fn a_channel_page_returns_only_rows_written_after_the_cursor() {
    let _db = isolated();
    crate::db::append_room_message(4, &message("first", 100), false, &[]).unwrap();
    crate::db::append_room_message(4, &message("second", 200), false, &[]).unwrap();
    let (all, cursor) = list_room_messages_after(4, 0).unwrap();
    assert_eq!(all.len(), 2);

    crate::db::append_room_message(4, &message("third", 50), false, &[]).unwrap();
    crate::db::append_room_message(9, &message("elsewhere", 300), false, &[]).unwrap();
    let (fresh, next) = list_room_messages_after(4, cursor).unwrap();

    assert_eq!(
        fresh.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
        ["third"],
        "a row is new by when it was written, not by its timestamp"
    );
    assert!(next > cursor);
    assert_eq!(list_room_messages_after(4, next).unwrap().0, []);
}

#[test]
fn deleting_a_mesh_removes_its_relay_rows_and_its_read_cursor() {
    let _db = isolated();
    let mesh = crate::db::create_mesh("relay-delete", "C:/relay-delete").unwrap();
    record_relay_message(
        &entry("gone", 100, RelayCategory::PrMerged, Some(mesh.id)),
        false,
    )
    .unwrap();
    record_relay_message(&entry("kept", 200, RelayCategory::Action, None), false).unwrap();
    advance_read_cursor(&mesh_scope(mesh.id), 100).unwrap();
    advance_read_cursor(RELAY_SCOPE, 100).unwrap();

    crate::db::delete_mesh(mesh.id).unwrap();

    let (stored, _) = list_relay_messages(0, 50).unwrap();
    assert_eq!(ids(&stored), ["kept"]);
    assert_eq!(channel_unread_counts().unwrap(), []);
    assert_eq!(advance_read_cursor(RELAY_SCOPE, 50).unwrap(), None);
}

#[test]
fn frequent_progress_never_pushes_out_a_milestone_from_the_table_or_the_first_page() {
    let _db = isolated();
    let conn = crate::db::write_conn();
    let merged = entry("merged", 1, RelayCategory::PrMerged, Some(1));
    record_relay_message_inner(&conn, &merged, false).unwrap();
    for index in 0..RELAY_PROGRESS_RETENTION as i64 {
        let row = entry(
            &format!("row/{index}"),
            1_000 + index,
            RelayCategory::Progress,
            Some(2),
        );
        insert_inner(&conn, &row).unwrap();
    }

    let newest = entry("newest", 9_000_000, RelayCategory::Progress, Some(2));
    record_relay_message_inner(&conn, &newest, false).unwrap();

    assert!(relay_message_inner(&conn, "merged").unwrap().is_some());
    assert!(relay_message_inner(&conn, "row/0").unwrap().is_none());
    assert!(relay_message_inner(&conn, "row/1").unwrap().is_some());
    let (page, _) = list_relay_messages_inner(&conn, 0, 2).unwrap();
    let last_row = format!("row/{}", RELAY_PROGRESS_RETENTION - 1);
    assert_eq!(
        page.iter()
            .map(|row| row.message.id.as_str())
            .collect::<Vec<_>>(),
        ["merged", last_row.as_str(), "newest"]
    );
}
