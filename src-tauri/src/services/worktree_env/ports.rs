use super::{WorktreeSlot, SLOT_COUNT};
use std::collections::BTreeSet;
use std::net::{Ipv4Addr, Ipv6Addr, TcpListener};

const CLAIM_ATTEMPTS: usize = 8;

fn port_is_free(port: u16) -> bool {
    let v4 = TcpListener::bind((Ipv4Addr::LOCALHOST, port));
    let v6 = TcpListener::bind((Ipv6Addr::LOCALHOST, port));
    let v6_free = match &v6 {
        Ok(_) => true,
        Err(error) => error.kind() != std::io::ErrorKind::AddrInUse,
    };
    v4.is_ok() && v6_free
}

pub fn block_is_free(slot: WorktreeSlot) -> bool {
    slot.ports().all(port_is_free)
}

pub fn choose_slot(
    held: &BTreeSet<u16>,
    is_free: impl Fn(WorktreeSlot) -> bool,
) -> Option<WorktreeSlot> {
    (1..=SLOT_COUNT)
        .filter(|number| !held.contains(number))
        .filter_map(WorktreeSlot::new)
        .find(|slot| is_free(*slot))
}

pub fn ensure_slot(node_id: i64) -> Result<WorktreeSlot, String> {
    ensure_slot_with(node_id, block_is_free)
}

pub(crate) fn ensure_slot_with(
    node_id: i64,
    is_free: impl Fn(WorktreeSlot) -> bool,
) -> Result<WorktreeSlot, String> {
    for _ in 0..CLAIM_ATTEMPTS {
        let state = crate::db::worktree_env::slot_state(node_id).map_err(|e| e.to_string())?;
        if let Some(current) = state.current.and_then(WorktreeSlot::new) {
            if !state.held_by_others.contains(&current.number()) {
                return Ok(current);
            }
        }
        let slot = choose_slot(&state.held_by_others, &is_free)
            .ok_or_else(|| "every worktree port block is in use".to_string())?;
        if crate::db::worktree_env::claim_slot(node_id, slot.number()).map_err(|e| e.to_string())? {
            return Ok(slot);
        }
    }
    Err("could not claim a worktree port block; other nodes kept taking the chosen one".to_string())
}
