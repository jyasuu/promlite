"""Synthetic ASP.NET Core metrics on :8099, for trying the latency dashboards."""
import http.server, random, threading, time

LE = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5]
data = {}

def traffic():
    while True:
        for _ in range(40):
            route = random.choice(["/", "/api/orders"])
            code = random.choices([200, 404, 500], [92, 5, 3])[0]
            d = data.setdefault((route, code), [0] * (len(LE) + 1))
            x = random.lognormvariate(-3, 1)
            for i, le in enumerate(LE):
                d[i] += x <= le
            d[-1] += 1
        time.sleep(1)

class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        out = ["http_server_active_requests %d" % random.randint(1, 9), "kestrel_active_connections %d" % random.randint(5, 20)]
        for (route, code), d in list(data.items()):
            l = f'http_route="{route}",http_request_method="GET",http_response_status_code="{code}",url_scheme="http",network_protocol_version="1.1"'
            if code >= 500:
                l += f',error_type="{code}"'
            for le, n in zip(LE + ["+Inf"], d):
                out.append(f'http_server_request_duration_seconds_bucket{{{l},le="{le}"}} {n}')
            out.append(f"http_server_request_duration_seconds_count{{{l}}} {d[-1]}")
        self.send_response(200)
        self.end_headers()
        self.wfile.write(("\n".join(out) + "\n").encode())

    def log_message(self, *a):
        pass

threading.Thread(target=traffic, daemon=True).start()
http.server.ThreadingHTTPServer(("0.0.0.0", 8099), H).serve_forever()
