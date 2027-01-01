# promlite

In-memory, Prometheus-compatible server that scrapes exporters and serves Grafana.

## Run
    docker compose up --build
Open http://localhost:9090/ for the built-in UI (dashboards from `dashboards_dir`).
Grafana is optional: `docker compose --profile grafana up --build`, then http://localhost:3000.

The UI covers timeseries, stat, gauge, bargauge, table, piechart and heatmap panels, with the
organize, merge, seriesToColumns, renameByRegex, filterFieldsByName and reduce transformations. Old `graph` panels are not supported. Variables are single-select (or All);
no editing, annotations, alerting or login.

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
arithmetic, comparison, set operators, on/ignoring, group_left/right; scalar vector time abs ceil floor round clamp_min clamp_max histogram_quantile (classic buckets) label_replace label_join.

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
