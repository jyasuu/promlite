use crate::tsdb::{Db, Labels, STALE};
use serde::Deserialize;
use std::{collections::HashSet, sync::{Arc, RwLock}, time::{Duration, Instant}};

#[derive(Deserialize, Clone)]
pub struct Target { pub job: String, pub url: String, #[serde(default)] pub labels: Labels }

#[derive(Deserialize)]
#[serde(default)]
pub struct Config { pub listen: String, pub scrape_interval_secs: u64, pub retention_secs: u64, pub max_series: usize, pub dashboards_dir: String, pub base_path: String, pub targets: Vec<Target> }

impl Default for Config {
    fn default() -> Self { Config { listen: "0.0.0.0:9090".into(), scrape_interval_secs: 15, retention_secs: 21_600, max_series: 50_000, dashboards_dir: "deploy/grafana/dashboards".into(), base_path: String::new(), targets: vec![] } }
}

/// Parse one line of the text exposition format.
pub fn parse_line(line: &str) -> Option<(Labels, f64)> {
    let line = line.trim();
    if line.is_empty() || line.starts_with('#') { return None; }
    let end = line.find(|c: char| c == '{' || c.is_whitespace())?;
    let mut labels = Labels::from([("__name__".to_string(), line[..end].to_string())]);
    let mut rest = &line[end..];
    if let Some(mut body) = rest.strip_prefix('{') {
        loop {
            body = body.trim_start_matches([',', ' ']);
            if let Some(after) = body.strip_prefix('}') { rest = after; break; }
            let (name, after) = body.split_once('=')?;
            let after = after.trim_start().strip_prefix('"')?;
            let mut value = String::new();
            let mut chars = after.char_indices();
            loop {
                match chars.next()? {
                    (i, '"') => { body = &after[i + 1..]; break; }
                    (_, '\\') => value.push(match chars.next()?.1 { 'n' => '\n', c => c }),
                    (_, c) => value.push(c),
                }
            }
            if !value.is_empty() { labels.insert(name.trim().to_string(), value); }
        }
    }
    let v = rest.split_whitespace().next()?.parse().ok()?;
    Some((labels, v))
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

pub async fn run(db: Arc<RwLock<Db>>, target: Target, interval: u64, retention: u64) {
    let client = reqwest::Client::builder().timeout(Duration::from_secs(interval.max(1))).build().expect("http client");
    let instance = target.url.split("://").last().unwrap_or("").split('/').next().unwrap_or("").to_string();
    let mut base = target.labels.clone();
    base.insert("job".into(), target.job.clone());
    base.entry("instance".into()).or_insert(instance);
    let mut tick = tokio::time::interval(Duration::from_secs(interval.max(1)));
    let mut previous: HashSet<Labels> = HashSet::new();
    loop {
        tick.tick().await;
        let (start, t) = (Instant::now(), now_ms());
        let body = async { client.get(&target.url).send().await?.error_for_status()?.text().await }.await;
        if let Err(e) = &body { eprintln!("scrape {} failed: {e}", target.url); }
        let up = body.is_ok() as u8 as f64;
        let samples: Vec<_> = body.unwrap_or_default().lines().filter_map(parse_line).collect();
        let mut current = HashSet::new();
        let count = samples.len() as f64;
        let mut db = db.write().expect("db lock");
        for (mut l, v) in samples {
            l.extend(base.clone());
            current.insert(l.clone());
            db.append(l, t, v);
        }
        for gone in previous.difference(&current) { db.append(gone.clone(), t, f64::from_bits(STALE)); }
        for (name, v) in [("up", up), ("scrape_duration_seconds", start.elapsed().as_secs_f64()), ("scrape_samples_scraped", count)] {
            let mut l = base.clone();
            l.insert("__name__".into(), name.into());
            db.append_unlimited(l, t, v);
        }
        db.trim(t - retention as i64 * 1000);
        previous = current;
    }
}
