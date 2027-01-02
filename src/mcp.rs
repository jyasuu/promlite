//! MCP server (Model Context Protocol), read-only.
//!
//! Two transports share one JSON-RPC handler:
//! - `POST /mcp` on the serve HTTP listener (streamable HTTP, JSON replies)
//! - `promlite mcp [config.yaml]` on stdio, scraping like `serve`
//! - `promlite mcp --url http://host:9090[/base]` on stdio, proxying to a
//!   running promlite's `/mcp` endpoint

use crate::{api, tsdb::Db, ui};
use anyhow::Result;
use axum::{extract::State, http::StatusCode, routing::post, Json, Router};
use serde_json::{json, Value};
use std::{io::BufRead, path::PathBuf, sync::{Arc, RwLock}};

pub type Shared = Arc<RwLock<Db>>;

fn tools() -> Value {
    let obj = |props: Value, required: Value| json!({"type": "object", "properties": props, "required": required});
    let s = |d: &str| json!({"type": "string", "description": d});
    let n = |d: &str| json!({"type": "number", "description": d});
    json!([
        {"name": "query", "description": "Instant PromQL query. Returns Prometheus resultType/result JSON.",
         "inputSchema": obj(json!({"query": s("PromQL expression"), "time": n("Unix seconds, default now")}), json!(["query"]))},
        {"name": "query_range", "description": "Range PromQL query. Returns matrix result JSON.",
         "inputSchema": obj(json!({"query": s("PromQL expression"), "start": n("Unix seconds, default end-3600"),
             "end": n("Unix seconds, default now"), "step": s("Step seconds or duration like 15s/1m, default 15")}), json!(["query"]))},
        {"name": "series", "description": "Label sets of series matching the selectors (all series when omitted).",
         "inputSchema": obj(json!({"match": {"type": "array", "items": {"type": "string"},
             "description": "Vector selectors, e.g. up{job=\"node\"}"}}), json!([]))},
        {"name": "labels", "description": "Label names present on series matching the selectors.",
         "inputSchema": obj(json!({"match": {"type": "array", "items": {"type": "string"}}}), json!([]))},
        {"name": "label_values", "description": "Values of one label, optionally restricted by match selectors.",
         "inputSchema": obj(json!({"label": s("Label name, e.g. __name__ or job"),
             "match": {"type": "array", "items": {"type": "string"}}}), json!(["label"]))},
        {"name": "dashboards", "description": "List built-in UI dashboards (name and title).",
         "inputSchema": obj(json!({}), json!([]))},
        {"name": "dashboard", "description": "Full Grafana dashboard JSON by name from the dashboards list.",
         "inputSchema": obj(json!({"name": s("Dashboard name")}), json!(["name"]))},
    ])
}

fn call(db: &Shared, dir: &std::path::Path, name: &str, args: &Value) -> Result<Value> {
    match name {
        "dashboards" => Ok(json!(ui::read(dir).into_iter()
            .map(|(n, d)| json!({"name": n, "title": d["title"]})).collect::<Vec<_>>())),
        "dashboard" => {
            let want = args["name"].as_str().unwrap_or("");
            ui::read(dir).into_iter().find(|(n, _)| n == want).map(|(_, d)| d)
                .ok_or_else(|| anyhow::anyhow!("no dashboard named {want}"))
        }
        _ => {
            let db = db.read().expect("db lock");
            api::mcp_query(&db, name, args)
        }
    }
}

/// Handle one JSON-RPC message; None for notifications (no reply).
pub fn handle(db: &Shared, dir: &std::path::Path, msg: &Value) -> Option<Value> {
    let id = msg.get("id").cloned();
    let method = msg["method"].as_str().unwrap_or("");
    if id.is_none() { return None; }
    let id = id.unwrap();
    let result = match method {
        "initialize" => Ok(json!({
            "protocolVersion": msg["params"]["protocolVersion"].as_str().unwrap_or("2025-03-26"),
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "promlite", "version": env!("CARGO_PKG_VERSION")},
        })),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({"tools": tools()})),
        "tools/call" => {
            let name = msg["params"]["name"].as_str().unwrap_or("");
            let args = &msg["params"]["arguments"];
            Ok(match call(db, dir, name, args) {
                Ok(v) => json!({"content": [{"type": "text", "text": v.to_string()}], "isError": false}),
                Err(e) => json!({"content": [{"type": "text", "text": e.to_string()}], "isError": true}),
            })
        }
        _ => Err(json!({"code": -32601, "message": format!("method not found: {method}")})),
    };
    Some(match result {
        Ok(r) => json!({"jsonrpc": "2.0", "id": id, "result": r}),
        Err(e) => json!({"jsonrpc": "2.0", "id": id, "error": e}),
    })
}

pub fn router(db: Shared, dir: PathBuf) -> Router {
    Router::new().route("/mcp", post(|State((db, dir)): State<(Shared, PathBuf)>, Json(msg): Json<Value>| async move {
        match handle(&db, &dir, &msg) {
            Some(reply) => (StatusCode::OK, Json(reply)),
            None => (StatusCode::ACCEPTED, Json(json!(null))),
        }
    })).with_state((db, dir))
}

/// stdio transport against the in-process db.
pub fn serve_stdio(db: Shared, dir: PathBuf) -> Result<()> {
    use std::io::Write;
    let stdin = std::io::stdin();
    let mut out = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() { continue; }
        let msg: Value = serde_json::from_str(&line)?;
        if let Some(reply) = handle(&db, &dir, &msg) {
            writeln!(out, "{reply}")?;
            out.flush()?;
        }
    }
    Ok(())
}

/// stdio transport proxying each message to a running promlite's /mcp.
pub async fn proxy_stdio(url: &str) -> Result<()> {
    use std::io::Write;
    let endpoint = format!("{}/mcp", url.trim_end_matches('/'));
    let client = reqwest::Client::new();
    let (tx, mut rx) = tokio::sync::mpsc::channel::<String>(16);
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            match line { Ok(l) if !l.trim().is_empty() => { if tx.blocking_send(l).is_err() { break; } }
                Ok(_) => {}, Err(_) => break }
        }
    });
    let mut out = std::io::stdout().lock();
    while let Some(line) = rx.recv().await {
        let msg: Value = serde_json::from_str(&line)?;
        let is_notification = msg.get("id").is_none();
        let resp = client.post(&endpoint).header("content-type", "application/json").body(msg.to_string()).send().await?;
        if !is_notification {
            writeln!(out, "{}", resp.text().await?)?;
            out.flush()?;
        }
    }
    Ok(())
}
