mod api;
mod dashboard;
mod mcp;
mod eval;
mod scrape;
mod tsdb;
mod ui;
#[cfg(test)]
mod tests;

use anyhow::{bail, Context, Result};
use std::sync::{Arc, RwLock};

const USAGE: &str = "usage:
  promlite serve [config.yaml]
  promlite dashboard <id|url|file> <out.json> [datasource-uid]
  promlite mcp [config.yaml]          MCP server on stdio, scraping like serve
  promlite mcp --url <base-url>       MCP server on stdio, proxying to a running promlite";

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    match args.as_slice() {
        ["serve", rest @ ..] => {
            let path = rest.first().copied().unwrap_or("config.yaml");
            let cfg: scrape::Config = serde_yaml::from_str(&std::fs::read_to_string(path).with_context(|| path.to_string())?)?;
            let db = Arc::new(RwLock::new(tsdb::Db { max_series: cfg.max_series, ..Default::default() }));
            for t in cfg.targets {
                tokio::spawn(scrape::run(db.clone(), t, cfg.scrape_interval_secs, cfg.retention_secs));
            }
            // A relative dashboards_dir is resolved against the config
            // file's directory, not the process cwd, so launching from
            // elsewhere (shortcut, other shell dir) still finds them.
            let mut dashboards_dir = std::path::PathBuf::from(&cfg.dashboards_dir);
            if dashboards_dir.is_relative() {
                if let Some(parent) = std::path::Path::new(path).parent().filter(|p| !p.as_os_str().is_empty()) {
                    dashboards_dir = parent.join(dashboards_dir);
                }
            }
            let dashboard_count = std::fs::read_dir(&dashboards_dir).map(|entries| {
                entries.flatten().filter(|e| e.path().extension().is_some_and(|x| x == "json")).count()
            }).unwrap_or(0);
            if dashboard_count == 0 {
                eprintln!("warning: no dashboard JSON found in {} (check dashboards_dir in {path}); UI will list none", dashboards_dir.display());
            }
            let base = cfg.base_path.trim_end_matches('/');
            if !base.is_empty() && (!base.starts_with('/') || base.contains("..") || base.contains("//")) {
                bail!("base_path must look like /promlite (leading slash, no trailing slash): {}", cfg.base_path);
            }
            let app = || api::router(db.clone()).merge(ui::router(dashboards_dir.clone())).merge(mcp::router(db.clone(), dashboards_dir.clone()));
            // Root always works (direct access, or a proxy that strips the
            // prefix); with base_path set the same app is also mounted under
            // it for proxies that pass the full path through.
            let router = if base.is_empty() { app() } else {
                // nest() maps {base} to the inner "/" but not {base}/, and
                // relative asset URLs need the trailing slash to resolve
                // under the prefix, so redirect and serve the index there.
                app().nest(base, app()).route(&format!("{base}/"), ui::index())
            };
            let listener = tokio::net::TcpListener::bind(&cfg.listen).await?;
            eprintln!("promlite listening on {}{} ({dashboard_count} dashboards from {})", cfg.listen, base, dashboards_dir.display());
            axum::serve(listener, router).await?;
        }
        ["mcp", "--url", url] => mcp::proxy_stdio(url).await?,
        ["mcp", rest @ ..] => {
            let path = rest.first().copied().unwrap_or("config.yaml");
            let cfg: scrape::Config = serde_yaml::from_str(&std::fs::read_to_string(path).with_context(|| path.to_string())?)?;
            let db = Arc::new(RwLock::new(tsdb::Db { max_series: cfg.max_series, ..Default::default() }));
            let target_count = cfg.targets.len();
            for t in cfg.targets {
                tokio::spawn(scrape::run(db.clone(), t, cfg.scrape_interval_secs, cfg.retention_secs));
            }
            let mut dashboards_dir = std::path::PathBuf::from(&cfg.dashboards_dir);
            if dashboards_dir.is_relative() {
                if let Some(parent) = std::path::Path::new(path).parent().filter(|p| !p.as_os_str().is_empty()) {
                    dashboards_dir = parent.join(dashboards_dir);
                }
            }
            eprintln!("promlite mcp on stdio ({target_count} targets)");
            // stdio is blocking; scrape tasks keep running on other threads
            let (db2, dir2) = (db.clone(), dashboards_dir.clone());
            tokio::task::spawn_blocking(move || mcp::serve_stdio(db2, dir2)).await??;
        }
        ["dashboard", source, out, rest @ ..] => {
            let d = dashboard::prepare(dashboard::load(source).await?, rest.first().copied().unwrap_or("promlite"))?;
            let vars = [("job", "node"), ("node", "localhost:9100"), ("nodename", "host"), ("instance", ".*"), ("route", "/"), ("method", "GET")];
            let (ok, bad) = dashboard::check(&d, &tsdb::Db::default(), &vars);
            std::fs::write(out, serde_json::to_string_pretty(&d)?)?;
            println!("{} queries supported, {} unsupported", ok.len(), bad.len());
            bad.iter().for_each(|b| println!("  {b}"));
            let panels = dashboard::unsupported(&d);
            println!("{} unsupported panel features", panels.len());
            panels.iter().for_each(|p| println!("  {p}"));
        }
        _ => bail!(USAGE),
    }
    Ok(())
}
