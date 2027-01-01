#!/usr/bin/env python3
"""Synthetic exporter for any dashboard: invents series for every metric its queries mention.
Usage: fake_dashboard.py <port> <dashboard.json>...   then scrape /<file stem>/<0|1>"""
import http.server, json, pathlib, random, re, sys, time

WORDS = {"by", "without", "on", "ignoring", "group_left", "group_right", "and", "or", "unless", "offset", "bool", "inf", "nan"}
start = time.time()

def walk(panels):
    for p in panels:
        yield p
        yield from walk(p.get("panels") or [])

def analyse(d):
    metrics, labels = {}, {"instance", "job"}
    vars_ = d.get("templating", {}).get("list", [])
    queries = [t["expr"] for p in walk(d.get("panels", [])) for t in p.get("targets") or [] if t.get("expr")]
    for v in vars_:
        q = v.get("query")
        q = q.get("query", "") if isinstance(q, dict) else q or ""
        m = re.match(r"label_values\((?:(.*),\s*)?(\w+)\)\s*$", q, re.S)
        if m:
            labels.add(m[2])
            queries.append(m[1] or "")
    for p in walk(d.get("panels", [])):
        for t in p.get("targets") or []:
            labels.update(re.findall(r"\{\{\s*(\w+)\s*\}\}", t.get("legendFormat") or ""))
    for q in queries:
        for group in re.findall(r"\b(?:by|without|on|ignoring|group_left|group_right)\s*\(([^)]*)\)", q):
            labels.update(x.strip() for x in group.split(",") if x.strip())
        literals = {}
        for name, body in re.findall(r"([a-zA-Z_:][\w:]*)?\s*\{([^{}]*)\}", q):
            for label, op, value in re.findall(r'(\w+)\s*(=~|!~|!=|=)\s*"((?:\\.|[^"\\])*)"', body):
                labels.add(label)
                if op in ("=", "=~") and re.fullmatch(r"[\w+./ :-]+(\|[\w+./ :-]+)*", value) and "$" not in value:
                    literals.setdefault(name, {}).setdefault(label, set()).update(value.split("|"))
        bare = re.sub(r'"(?:\\.|[^"\\])*"|\{[^{}]*\}|\[[^\]]*\]|\$\w+|\b(?:by|without|on|ignoring|group_left|group_right)\s*\([^)]*\)', " ", q)
        for name in re.findall(r"(?<![\w.])([a-zA-Z_:][\w:]*)(?![\w:]|\s*\()", bare):
            if name.lower() not in WORDS:
                metrics.setdefault(name, {})
        for name, found in literals.items():
            if name:
                for label, values in found.items():
                    metrics.setdefault(name, {}).setdefault(label, set()).update(values)
    labels -= {"le", "__name__", "instance", "job", "quantile"}
    return metrics, sorted(labels)

def render(metrics, labels, i):
    t = time.time() - start
    out = []
    for name, literals in metrics.items():
        variants = [{}]
        for label, values in literals.items():
            if label not in ("job", "instance", "le"):
                variants = [dict(v, **{label: x}) for v in variants for x in sorted(values)][:24]
        for k, extra in enumerate(variants):
            ls = {label: f"{label}-{i}" for label in labels}
            ls.update(extra)
            body = ",".join(f'{a}="{b}"' for a, b in ls.items())
            seed = random.Random(f"{name}{i}{k}").random()
            if name.endswith("_bucket"):
                for n, le in enumerate(["0.005", "0.05", "0.5", "5", "+Inf"]):
                    out.append(f'{name}{{{body},le="{le}"}} {int(t * (n + 1) * (1 + seed) * 3)}')
                continue
            if name.endswith(("_total", "_sum", "_count")):
                value = t * (1 + seed * 20)
            elif name.endswith("_info"):
                value = 1
            else:
                value = (50 + seed * 500) * (1 + 0.2 * random.random())
            out.append(f"{name}{{{body}}} {value}")
    return "\n".join(out) + "\n"

boards = {pathlib.Path(f).stem: analyse(json.load(open(f))) for f in sys.argv[2:]}

class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        _, board, i = self.path.split("/")
        self.send_response(200)
        self.end_headers()
        self.wfile.write(render(*boards[board], int(i)).encode())

    def log_message(self, *args):
        pass

http.server.ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), Handler).serve_forever()
