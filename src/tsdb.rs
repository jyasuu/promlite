use std::{collections::{BTreeMap, HashMap, VecDeque}, sync::Arc};

pub type Labels = BTreeMap<String, String>;
/// Prometheus staleness marker: a NaN with a reserved payload.
pub const STALE: u64 = 0x7ff0_0000_0000_0002;

pub fn is_stale(v: f64) -> bool { v.to_bits() == STALE }

pub struct Series { pub labels: Arc<Labels>, pub samples: VecDeque<(i64, f64)> }

/// In-memory store indexed by metric name. Timestamps are milliseconds.
#[derive(Default)]
pub struct Db { pub metrics: HashMap<String, HashMap<Arc<Labels>, Series>> }

impl Db {
    pub fn append(&mut self, labels: Labels, t: i64, v: f64) {
        let name = labels.get("__name__").cloned().unwrap_or_default();
        let m = self.metrics.entry(name).or_default();
        if !m.contains_key(&labels) {
            let l = Arc::new(labels.clone());
            m.insert(l.clone(), Series { labels: l, samples: VecDeque::new() });
        }
        let s = m.get_mut(&labels).expect("inserted above");
        if s.samples.back().is_none_or(|x| x.0 < t) { s.samples.push_back((t, v)); }
    }

    pub fn trim(&mut self, before: i64) {
        self.metrics.retain(|_, m| {
            m.retain(|_, s| {
                while s.samples.front().is_some_and(|x| x.0 < before) { s.samples.pop_front(); }
                !s.samples.is_empty()
            });
            !m.is_empty()
        });
    }

    pub fn series(&self) -> impl Iterator<Item = &Series> { self.metrics.values().flat_map(|m| m.values()) }
}
