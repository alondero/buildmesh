use super::*;
use std::cell::RefCell;

#[derive(Default)]
struct PersonOnlyTarget {
    writes: RefCell<Vec<String>>,
    cleared: RefCell<Vec<i64>>,
}

impl DriveTarget for PersonOnlyTarget {
    fn is_live(&self, _node_id: i64) -> bool {
        true
    }
    fn status(&self, _node_id: i64) -> Option<SessionStatus> {
        Some(SessionStatus::AwaitingInput)
    }
    fn is_plain_terminal(&self, _node_id: i64) -> bool {
        false
    }
    fn person_submits_prompts(&self, _node_id: i64) -> Option<String> {
        Some("Freebuff".into())
    }
    fn write_prompt(
        &self,
        _node_id: i64,
        payload: &str,
    ) -> Result<crate::agent::process::InputDisposition, String> {
        self.writes.borrow_mut().push(payload.to_string());
        Ok(crate::agent::process::InputDisposition::Accepted)
    }
    fn clear_attention(&self, node_id: i64) {
        self.cleared.borrow_mut().push(node_id);
    }
}

#[test]
fn a_person_only_harness_is_never_driven() {
    let driver = PtyDriver::new(PersonOnlyTarget::default());
    assert_eq!(
        driver.send_prompt(4, "continue"),
        Err(DriveError::PersonSubmitsPrompts("Freebuff".into()))
    );
    assert!(driver.target.writes.borrow().is_empty());
    assert!(driver.target.cleared.borrow().is_empty());
}
