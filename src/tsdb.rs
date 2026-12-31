use std::{collections::{BTreeMap, HashMap, VecDeque}, sync::Arc};

pub type Labels = BTreeMap<String, String>;
/// Prometheus staleness marker: a NaN with a reserved payload.
pub const STALE: u64 = 0x7ff0_0000_0000_0002;

pub fn is_stale(v: f64) -> bool { v.to_bits() == STALE }

pub struct Series { pub labels: Arc<Labels>, pub samples: VecDeque<(i64, f64)> }

/// In-memory store indexed by metric name. Timestamps are milliseconds.
#[derive(Default)]
pub struct Db {
    pub metrics: HashMap<String, HashMap<Arc<Labels>, Series>>,
    /// 0 means unlimited.
    pub max_series: usize,
    pub series_count: usize,
    pub rejected: u64,
}

impl Db {
    pub fn append(&mut self, labels: Labels, t: i64, v: f64) { self.insert(labels, t, v, true) }

    /// Append, ignoring the series limit (scrape health metrics).
    pub fn append_unlimited(&mut self, labels: Labels, t: i64, v: f64) { self.insert(labels, t, v, false) }

    fn insert(&mut self, labels: Labels, t: i64, v: f64, limited: bool) {
        let name = labels.get("__name__").cloned().unwrap_or_default();
        let m = self.metrics.entry(name).or_default();
        if !m.contains_key(&labels) {
            if is_stale(v) { return; }
            if limited && self.max_series > 0 && self.series_count >= self.max_series {
                self.rejected += 1;
                return;
            }
            self.series_count += 1;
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
        self.series_count = self.metrics.values().map(HashMap::len).sum();
    }

    pub fn series(&self) -> impl Iterator<Item = &Series> { self.metrics.values().flat_map(|m| m.values()) }
}
