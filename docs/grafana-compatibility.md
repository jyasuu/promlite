# Grafana dashboard compatibility

The built-in UI renders Grafana dashboard JSON directly. This page records
what was actually tested, so "compatible" means something checkable.

## Tested dashboards

Downloaded from grafana.com (plus the two bundled ASP.NET Core dashboards),
rendered against node_exporter + `tools/fake_aspnet.py`, every row expanded
and every panel queried. Query errors and unsupported-panel placeholders
were counted in the browser; "No data" is expected where the exporter for
that dashboard was not running.

| Dashboard | Gallery ID | Schema | Panels | Query errors | Unsupported |
|---|---|---|---|---|---|
| ASP.NET Core | bundled | — | 10 | 0 | 0 |
| ASP.NET Core Endpoint | bundled | — | 6 | 0 | 0 |
| Node Exporter Full | 1860 | 41 | 124 | 0 | 0 |
| Node Exporter Dashboard EN | 11074 | 26 | 24 | 0 | 0 |
| Redis Exporter 1.x | 763 | 39 | 13 | 0 | 0 |
| MySQL Overview | 7362 | 16 | 36 | 0 | 0 |
| Prometheus Blackbox Exporter | 7587 | 16 | 10 | 0 | 0 |
| Kubernetes Cluster | 7249 | 16 | 15 | 0 | 0 |
| Kubernetes Cluster (Prometheus) | 6417 | 16 | 29 | 0 | 0 |
| Kubernetes cluster monitoring | 315 | 12 | 21 | 0 | 0 |
| Docker and system monitoring | 893 | 13 | 20 | 0 | 0 |
| Prometheus 2.0 Overview | 3662 | 14 | 30 | 0 | 0 |

338 panels total, including legacy `rows[]` dashboards and
`graph`/`singlestat`/`table-old` panels, which are normalized to the modern
shape at load. Dashboards without a `uid` (pre-schema-14 exports) are listed
by file name.

## Supported

- Panels: timeseries, stat, gauge, bargauge, table, text, piechart, row;
  legacy graph, singlestat, table-old (including multi-target pivot tables).
- Layout: `gridPos` grid, collapsible rows, repeated panels.
- Variables: query (`label_values()`, `query_result()`, `label_names()`,
  `metrics()`), custom, interval, constant, textbox; chained variables,
  multi/include-all, regex extraction, hidden variables, `$__interval`,
  `$__rate_interval`, `$__range`, `$__auto_interval(_interval)`.
- Formatting: legends (list/table, calcs), units, decimals, thresholds
  (absolute/percentage), value mappings, stacking (normal/percent),
  negative-Y, field overrides (byName/byNames/byRegexp/byFrameRefID),
  `organize` transformation, data links, legacy series overrides and
  table styles.
- PromQL: see README. `sort`, `sort_desc`, `sort_by_label(_desc)` included.

## Degraded or unsupported

Rendered with a visible placeholder or badge, never silently blank:

- Panel types: heatmap, histogram, logs, traces, geomap, canvas,
  nodeGraph, state-timeline, status-history, alertlist, dashlist, news.
- Transformations other than `organize`: the panel renders untransformed
  with an "unsupported transformation" badge.
- Ad-hoc filter variables; dashboard annotations, links and editing.
- Dual-axis and log-scale axes are drawn on a single linear axis.
- Per-panel `timeFrom`/`timeShift`/`maxDataPoints` are ignored; query step
  is derived from the selected range.
- PromQL subqueries, `@` modifier and native histograms (see README).

## Top 20 by downloads (2027-01-01)

The 20 most-downloaded Prometheus dashboards on grafana.com (1860, 14584,
9614, 7645, 7636, 14981, 7639, 7630, 13659, 10991, 12239, 11350, 11829,
11352, 15661, 11340, 2583, 10441, 14798, 4701), rows expanded, every panel
queried against synthetic exporter data derived from the dashboards' own
queries: 495/495 panels rendered, 0 query errors, 0 unsupported placeholders,
0 page crashes. Remaining "No data" panels are label mismatches in the
synthetic data (e.g. ArgoCD filters on `job`, which scrape overwrites).
