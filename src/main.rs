mod api;
mod dashboard;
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
  promlite dashboard <id|url|file> <out.json> [datasource-uid]";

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
            let listener = tokio::net::TcpListener::bind(&cfg.listen).await?;
            eprintln!("promlite listening on {}", cfg.listen);
            axum::serve(listener, api::router(db).merge(ui::router(cfg.dashboards_dir.into()))).await?;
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
