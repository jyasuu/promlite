//! Built-in web UI: embedded assets plus the dashboard JSON directory.
use axum::{extract::Path, http::{header, StatusCode}, response::IntoResponse, routing::get, Json, Router};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Arc};

pub fn read(dir: &std::path::Path) -> Vec<(String, Value)> {
    let mut out: Vec<(String, Value)> = std::fs::read_dir(dir).into_iter().flatten().flatten()
        .map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "json"))
        .filter_map(|p| Some((p.file_stem()?.to_str()?.to_string(), serde_json::from_str(&std::fs::read_to_string(&p).ok()?).ok()?)))
        .collect();
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

fn asset(kind: &'static str, body: &'static str) -> axum::routing::MethodRouter {
    get(move || async move { ([(header::CONTENT_TYPE, kind)], body) })
}

pub fn index() -> axum::routing::MethodRouter {
    // Relative asset URLs resolve against the page path; served at
    // {base} without a trailing slash they would escape the prefix,
    // so pin them with a <base> element in that case.
    get(|axum::extract::OriginalUri(uri): axum::extract::OriginalUri| async move {
        let html = include_str!("../web/index.html");
        let path = uri.path();
        let body = if path.len() > 1 && !path.ends_with('/') {
            let seg = path.rsplit('/').next().unwrap_or("");
            html.replacen("<title>", &format!("<base href=\"{seg}/\"><title>"), 1)
        } else { html.to_string() };
        ([(header::CONTENT_TYPE, "text/html; charset=utf-8")], body)
    })
}

pub fn router(dir: PathBuf) -> Router {
    let dir = Arc::new(dir);
    let list_dir = dir.clone();
    Router::new()
        .route("/", index())
        .route("/app.js", asset("text/javascript", include_str!("../web/app.js")))
        .route("/style.css", asset("text/css", include_str!("../web/style.css")))
        .route("/uplot.js", asset("text/javascript", include_str!("../web/vendor/uPlot.iife.min.js")))
        .route("/uplot.css", asset("text/css", include_str!("../web/vendor/uPlot.min.css")))
        .route("/ui/dashboards", get(move || async move {
            Json(read(&list_dir).into_iter().map(|(n, d)| json!({"name": n, "title": d["title"]})).collect::<Vec<_>>())
        }))
        .route("/ui/dashboards/{name}", get(move |Path(name): Path<String>| async move {
            // only names found by listing the directory are served
            match read(&dir).into_iter().find(|x| x.0 == name) {
                Some((_, d)) => Json(d).into_response(),
                None => StatusCode::NOT_FOUND.into_response(),
            }
        }))
}
