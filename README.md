# promlite

In-memory, Prometheus-compatible server that scrapes exporters and serves Grafana.

## Run
    docker compose up --build
Open http://localhost:3000/d/rYdddlPWk (Node Exporter Full, gallery ID 1860).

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
