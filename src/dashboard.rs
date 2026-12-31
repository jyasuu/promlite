use crate::{eval, tsdb::Db};
use anyhow::{Context, Result};
use serde_json::{json, Value};

/// Load a dashboard from a grafana.com gallery ID, a URL, or a file.
pub async fn load(source: &str) -> Result<Value> {
    let url = match source.parse::<u64>() {
        Ok(id) => Some(format!("https://grafana.com/api/dashboards/{id}/revisions/latest/download")),
        Err(_) => source.starts_with("http").then(|| source.to_string()),
    };
    let text = match url {
        Some(u) => reqwest::get(&u).await?.error_for_status()?.text().await?,
        None => std::fs::read_to_string(source).with_context(|| source.to_string())?,
    };
    Ok(serde_json::from_str(&text)?)
}

/// Make a gallery export provisionable: resolve `${DS_*}` inputs and clear the numeric id.
pub fn prepare(mut d: Value, datasource_uid: &str) -> Result<Value> {
    let inputs: Vec<String> = d["__inputs"].as_array().into_iter().flatten()
        .filter(|i| i["type"] == "datasource").filter_map(|i| i["name"].as_str().map(String::from)).collect();
    let mut text = d.to_string();
    for n in &inputs { text = text.replace(&format!("${{{n}}}"), datasource_uid); }
    d = serde_json::from_str(&text)?;
    if let Some(o) = d.as_object_mut() { o.remove("__inputs"); o.remove("__requires"); o.insert("id".into(), json!(null)); }
    Ok(d)
}

fn queries<'a>(panels: &'a Value, out: &mut Vec<(&'a str, &'a str)>) {
    for p in panels.as_array().into_iter().flatten() {
        for t in p["targets"].as_array().into_iter().flatten() {
            if let Some(e) = t["expr"].as_str() { out.push((p["title"].as_str().unwrap_or(""), e)); }
        }
        queries(&p["panels"], out);
    }
}

pub fn interpolate(q: &str, vars: &[(&str, &str)]) -> String {
    let mut s = q.to_string();
    for (k, v) in [("__rate_interval", "1m"), ("__interval", "15s"), ("__range", "1h")].iter().chain(vars) {
        s = s.replace(&format!("${{{k}}}"), v).replace(&format!("${k}"), v);
    }
    s
}

/// Parse and dry-run every panel query; returns (total, failures).
pub fn check(d: &Value, db: &Db, vars: &[(&str, &str)]) -> (Vec<(String, String, usize)>, Vec<String>) {
    let mut qs = Vec::new();
    queries(&d["panels"], &mut qs);
    let (mut ok, mut bad) = (Vec::new(), Vec::new());
    for (title, q) in qs {
        let q = interpolate(q, vars);
        match eval::parse(&q).and_then(|e| { eval::validate(&e)?; eval::eval(db, &e, crate::scrape::now_ms()) }) {
            Ok(eval::Val::Vector(v)) => ok.push((title.into(), q, v.len())),
            Ok(_) => ok.push((title.into(), q, 1)),
            Err(e) => bad.push(format!("{title}: {e}: {q}")),
        }
    }
    (ok, bad)
}
