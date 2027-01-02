use std::collections::HashMap;
use std::hash::Hash;
use std::path::Path;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime};

const CAPACITY: usize = 64;
const MAX_AGE: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Stamp(Vec<Option<(u64, SystemTime)>>);

impl Stamp {
    pub(super) fn of(path: &Path) -> Self {
        let mut wal = path.as_os_str().to_owned();
        wal.push("-wal");
        Self(
            [path, Path::new(&wal)]
                .into_iter()
                .map(|file| {
                    let meta = std::fs::metadata(file).ok()?;
                    Some((meta.len(), meta.modified().ok()?))
                })
                .collect(),
        )
    }

    pub(super) fn updated_at_ms(&self) -> Option<i64> {
        self.0
            .iter()
            .flatten()
            .filter_map(|(_, modified)| modified.duration_since(SystemTime::UNIX_EPOCH).ok())
            .map(|since| since.as_millis() as i64)
            .max()
    }
}

struct Entry<V> {
    stamp: Stamp,
    stored: Instant,
    value: V,
}

type Entries<K, V> = Mutex<HashMap<K, Entry<V>>>;

pub(super) struct StoreCache<K, V>(LazyLock<Entries<K, V>>);

impl<K: Eq + Hash, V: Clone> StoreCache<K, V> {
    pub(super) const fn new() -> Self {
        Self(LazyLock::new(|| Mutex::new(HashMap::new())))
    }

    pub(super) fn get(&self, key: &K, stamp: &Stamp) -> Option<V> {
        let cache = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let entry = cache.get(key)?;
        (entry.stamp == *stamp && entry.stored.elapsed() < MAX_AGE).then(|| entry.value.clone())
    }

    pub(super) fn put(&self, key: K, stamp: Stamp, value: V) {
        let mut cache = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if cache.len() >= CAPACITY && !cache.contains_key(&key) {
            cache.clear();
        }
        cache.insert(
            key,
            Entry {
                stamp,
                stored: Instant::now(),
                value,
            },
        );
    }
}
