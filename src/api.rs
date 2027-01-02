use crate::{eval::{self, Sel, Val}, scrape::now_ms, tsdb::{Db, Labels}};
use anyhow::{anyhow, bail, Result};
use axum::{extract::{Path, RawQuery, State}, http::StatusCode, routing::{any, get}, Json, Router};
use promql_parser::parser::Expr;
use serde_json::{json, Value};
use std::{collections::{BTreeMap, BTreeSet}, sync::{atomic::{AtomicU64, Ordering::Relaxed}, Arc, RwLock}, time::Instant};

type Shared = Arc<RwLock<Db>>;

static QUERIES: AtomicU64 = AtomicU64::new(0);
static QUERY_MICROS: AtomicU64 = AtomicU64::new(0);

fn timed(f: fn(&Db, &Params) -> Result<Value>, db: &Db, p: &Params) -> Result<Value> {
    let start = Instant::now();
    let r = f(db, p);
    QUERIES.fetch_add(1, Relaxed);
    QUERY_MICROS.fetch_add(start.elapsed().as_micros() as u64, Relaxed);
    r
}

async fn metrics(State(db): State<Shared>) -> String {
    let db = db.read().expect("db lock");
    let samples: usize = db.series().map(|s| s.samples.len()).sum();
    format!(
        "promlite_series {}\npromlite_series_limit {}\npromlite_samples {samples}\npromlite_series_rejected_total {}\npromlite_query_duration_seconds_count {}\npromlite_query_duration_seconds_sum {}\n",
        db.series_count, db.max_series, db.rejected, QUERIES.load(Relaxed), QUERY_MICROS.load(Relaxed) as f64 / 1e6,
    )
}
type Reply = (StatusCode, Json<Value>);

struct Params(Vec<(String, String)>);
impl Params {
    fn new(q: Option<String>, body: String) -> Self {
        let parse = |s: &str| form_urlencoded::parse(s.as_bytes()).into_owned().collect::<Vec<_>>();
        let mut p = parse(&q.unwrap_or_default());
        p.extend(parse(&body));
        Params(p)
    }
    fn get(&self, k: &str) -> Option<&str> { self.0.iter().find(|x| x.0 == k).map(|x| x.1.as_str()) }
    fn time(&self, k: &str, default: i64) -> Result<i64> {
        Ok(match self.get(k) { Some(v) => (v.parse::<f64>()? * 1000.0) as i64, None => default })
    }
}

fn reply(r: Result<Value>) -> Reply {
    match r {
        Ok(d) => (StatusCode::OK, Json(json!({"status": "success", "data": d}))),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({"status": "error", "errorType": "bad_data", "error": e.to_string()}))),
    }
}

fn num(v: f64) -> String {
    if v == f64::INFINITY { "+Inf".into() } else if v == f64::NEG_INFINITY { "-Inf".into() } else { v.to_string() }
}
fn secs(t: i64) -> f64 { t as f64 / 1000.0 }

fn instant(db: &Db, p: &Params) -> Result<Value> {
    let e = eval::parse(p.get("query").ok_or_else(|| anyhow!("missing query"))?)?;
    let t = p.time("time", now_ms())?;
    Ok(match eval::eval(db, &e, t)? {
        Val::Scalar(v) => json!({"resultType": "scalar", "result": [secs(t), num(v)]}),
        Val::Str(s) => json!({"resultType": "string", "result": [secs(t), s]}),
        Val::Vector(v) => json!({"resultType": "vector", "result":
            v.into_iter().map(|(l, v)| json!({"metric": l, "value": [secs(t), num(v)]})).collect::<Vec<_>>()}),
    })
}

fn range(db: &Db, p: &Params) -> Result<Value> {
    let e: Expr = eval::parse(p.get("query").ok_or_else(|| anyhow!("missing query"))?)?;
    let end = p.time("end", now_ms())?;
    let start = p.time("start", end - 3_600_000)?;
    let step = p.get("step").unwrap_or("15");
    let step = match step.parse::<f64>() {
        Ok(s) => (s * 1000.0) as i64,
        Err(_) => promql_parser::util::parse_duration(step).map_err(|e| anyhow!(e))?.as_millis() as i64,
    };
    if step <= 0 || end < start || (end - start) / step > 11_000 { bail!("invalid range or step"); }
    let mut out: BTreeMap<Labels, Vec<Value>> = BTreeMap::new();
    let mut t = start;
    while t <= end {
        match eval::eval(db, &e, t)? {
            Val::Vector(v) => for (l, v) in v { out.entry(l).or_default().push(json!([secs(t), num(v)])); },
            Val::Scalar(v) => out.entry(Labels::new()).or_default().push(json!([secs(t), num(v)])),
            Val::Str(_) => bail!("string result in range query"),
        }
        t += step;
    }
    Ok(json!({"resultType": "matrix", "result": out.into_iter().map(|(l, v)| json!({"metric": l, "values": v})).collect::<Vec<_>>()}))
}

/// Label sets matching any `match[]` selector (all series when none given).
fn matching(db: &Db, p: &Params) -> Result<Vec<Arc<Labels>>> {
    let mut sels = Vec::new();
    for (_, m) in p.0.iter().filter(|x| x.0 == "match[]") {
        let Expr::VectorSelector(vs) = eval::parse(m)? else { bail!("match[] must be a selector") };
        sels.push(Sel::new(&vs)?);
    }
    if sels.is_empty() { return Ok(db.series().map(|s| s.labels.clone()).collect()); }
    Ok(sels.iter().flat_map(|s| s.select(db).map(|x| x.labels.clone())).collect::<BTreeSet<_>>().into_iter().collect())
}

macro_rules! handler {
    ($f:expr) => {
        any(|State(db): State<Shared>, RawQuery(q): RawQuery, body: String| async move {
            let p = Params::new(q, body);
            tokio::task::block_in_place(|| { let db = db.read().expect("db lock"); reply($f(&db, &p)) })
        })
    };
}

pub fn router(db: Shared) -> Router {
    Router::new()
        .route("/api/v1/query", handler!(|db: &Db, p: &Params| timed(instant, db, p)))
        .route("/api/v1/query_range", handler!(|db: &Db, p: &Params| timed(range, db, p)))
        .route("/api/v1/series", handler!(|db: &Db, p: &Params| Ok(json!(matching(db, p)?.iter().map(|l| (**l).clone()).collect::<Vec<_>>()))))
        .route("/api/v1/labels", handler!(|db: &Db, p: &Params| Ok(json!(matching(db, p)?.iter().flat_map(|l| l.keys().cloned()).collect::<BTreeSet<_>>()))))
        .route("/api/v1/label/{name}/values", get(|Path(name): Path<String>, State(db): State<Shared>, RawQuery(q): RawQuery| async move {
            let p = Params::new(q, String::new());
            let db = db.read().expect("db lock");
            reply(matching(&db, &p).map(|v| json!(v.iter().filter_map(|l| l.get(&name).cloned()).collect::<BTreeSet<_>>())))
        }))
        .route("/api/v1/metadata", handler!(|_: &Db, _: &Params| Ok(json!({}))))
        .route("/api/v1/status/buildinfo", handler!(|_: &Db, _: &Params| Ok(json!({"version": "2.50.0", "revision": "promlite"}))))
        .route("/metrics", get(metrics))
        .route("/-/healthy", get(|| async { "ok" }))
        .with_state(db)
}

/// MCP tool entry point: same evaluation as the HTTP API, args as JSON.
pub fn mcp_query(db: &Db, tool: &str, args: &Value) -> Result<Value> {
    let mut p: Vec<(String, String)> = Vec::new();
    for k in ["query", "step"] {
        if let Some(v) = args[k].as_str() { p.push((k.into(), v.into())); }
    }
    for k in ["time", "start", "end"] {
        if let Some(v) = args[k].as_f64() { p.push((k.into(), v.to_string())); }
    }
    for m in args["match"].as_array().into_iter().flatten() {
        if let Some(m) = m.as_str() { p.push(("match[]".into(), m.into())); }
    }
    let p = Params(p);
    match tool {
        "query" => timed(instant, db, &p),
        "query_range" => timed(range, db, &p),
        "series" => Ok(json!(matching(db, &p)?.iter().map(|l| (**l).clone()).collect::<Vec<_>>())),
        "labels" => Ok(json!(matching(db, &p)?.iter().flat_map(|l| l.keys().cloned()).collect::<BTreeSet<_>>())),
        "label_values" => {
            let name = args["label"].as_str().ok_or_else(|| anyhow!("missing label"))?;
            Ok(json!(matching(db, &p)?.iter().filter_map(|l| l.get(name).cloned()).collect::<BTreeSet<_>>()))
        }
        _ => bail!("unknown tool: {tool}"),
    }
}
