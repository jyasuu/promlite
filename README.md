# promlite

In-memory, Prometheus-compatible server that scrapes exporters and serves Grafana.

## Run
    docker compose up --build
Open http://localhost:9090/ for the built-in UI (dashboards from `dashboards_dir`).
Grafana is optional: `docker compose --profile grafana up --build`, then http://localhost:3000.

The UI covers timeseries, stat, gauge, bargauge, table, text, piechart, heatmap and
status-history panels, including legacy rows/graph/singlestat/table-old dashboards.
Variables: query (label_values/query_result/label_names/metrics), custom, interval,
constant and textbox, with multi-select, include-all, regex extraction and repeats.
No editing, annotations, alerting or login.

Without Docker:

    cargo run --release -- serve config.yaml

## Another gallery dashboard
    cargo run --release -- dashboard <id|url|file> deploy/grafana/dashboards/name.json
It lists every panel query the engine cannot evaluate.

## Limits and self-monitoring
`max_series` (default 50000, 0 = unlimited) rejects new series once full; scrape health metrics are exempt.
`/metrics` reports series, samples, rejected samples and query latency; the bundled config scrapes it as job `promlite`.

## Supported PromQL
Selectors, offset; rate irate increase delta, *_over_time; sum avg min max count topk bottomk (by/without);
arithmetic, comparison, set operators, on/ignoring, group_left/right; scalar vector time abs ceil floor round clamp_min clamp_max histogram_quantile (classic buckets) label_replace label_join sort sort_desc sort_by_label sort_by_label_desc.

Not supported: subqueries, @, native histograms, recording rules, alerting, persistence.

![overview](docs/overview.png)
![detail](docs/detail.png)

## Latency dashboards (ASP.NET Core)
Provisioned from dotnet/aspire. Point a target at your app, or try them with `python3 tools/fake_aspnet.py` and a target on port 8099.

![latency](docs/latency.png)

## Built-in UI
![node](docs/ui-node.png)
![latency](docs/ui-latency.png)

## Try a dashboard with synthetic data
    python3 tools/fake_dashboard.py 8098 path/to/name.json
then add a target `http://127.0.0.1:8098/name/0` to the config.

## Subpath reverse proxy

All UI asset and API URLs are relative, so a proxy that strips the prefix
needs no configuration:

    location /promlite/ { proxy_pass http://127.0.0.1:9090/; }

For a proxy that passes the full path through, set `base_path` in the
config; the whole app (UI, `/api/v1`, `/metrics`, `/mcp`) is then also
mounted under it, with or without a trailing slash:

    # config.yaml
    base_path: /promlite
    location /promlite/ { proxy_pass http://127.0.0.1:9090; }

Root paths keep working either way, so direct access and health checks
are unaffected. Grafana as a datasource should point at the subpath URL
(`http://host/promlite`) in the non-stripping setup.

## MCP server

Read-only Model Context Protocol server with tools `query`, `query_range`,
`series`, `labels`, `label_values`, `dashboards` and `dashboard`:

- HTTP: `POST /mcp` on the serve listener (under `base_path` too),
  streamable-HTTP style JSON-RPC.
- stdio, scraping like serve: `promlite mcp [config.yaml]`
- stdio, proxying to a running promlite:
  `promlite mcp --url http://127.0.0.1:9090` (append the base path if set)

Example client config:

    {"mcpServers": {"promlite": {"command": "promlite",
      "args": ["mcp", "--url", "http://127.0.0.1:9090"]}}}
