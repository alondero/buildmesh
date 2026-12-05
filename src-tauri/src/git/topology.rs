use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

use git2::{Oid, Repository};

use crate::git::primitives;

const MAX_TOPOLOGY_ENTRIES: usize = 1024;

type AheadBehind = (u32, u32);

#[derive(Default)]
struct Inner {
    entries: HashMap<(Oid, Oid), AheadBehind>,
    insertion_order: VecDeque<(Oid, Oid)>,
}

#[derive(Clone, Default)]
pub struct TopologyCache {
    inner: Arc<Mutex<Inner>>,
}

impl TopologyCache {
    pub fn ahead_behind(
        &self,
        repo: &Repository,
        local: Oid,
        upstream: Oid,
    ) -> Result<AheadBehind, git2::Error> {
        if !topology_is_cacheable(repo) {
            return primitives::ahead_behind(repo, local, upstream);
        }

        let key = (local, upstream);
        if let Some(cached) = self.inner.lock().unwrap().entries.get(&key).copied() {
            return Ok(cached);
        }

        let fresh = primitives::ahead_behind(repo, local, upstream)?;
        let mut inner = self.inner.lock().unwrap();
        if !inner.entries.contains_key(&key) {
            inner.insertion_order.push_back(key);
            while inner.insertion_order.len() > MAX_TOPOLOGY_ENTRIES {
                if let Some(evicted) = inner.insertion_order.pop_front() {
                    inner.entries.remove(&evicted);
                }
            }
        }
        inner.entries.insert(key, fresh);
        Ok(fresh)
    }
}

fn topology_is_cacheable(repo: &Repository) -> bool {
    if repo.is_shallow() {
        return false;
    }
    let common_dir = repo.commondir();
    if common_dir.join("info").join("grafts").exists() {
        return false;
    }
    if common_dir.join("refs").join("replace").exists() {
        return false;
    }
    match std::fs::read_to_string(common_dir.join("packed-refs")) {
        Ok(packed_refs) => !packed_refs
            .lines()
            .any(|line| line.contains("refs/replace/")),
        Err(_) => true,
    }
}

#[cfg(test)]
#[path = "topology_tests.rs"]
mod tests;
