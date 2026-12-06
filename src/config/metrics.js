const client = require("prom-client");
const prisma = require("./db");
const lifecycle = require("../utils/lifecycle");
const { hashingStats } = require("../utils/password");

// Operational metrics in the Prometheus text format (OPS-4). Labels are low-cardinality on purpose: the ROUTE PATTERN
// (/api/users/:id), never the real URL, so a user id or a token in a path can never become a label.
const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry }); // process_*, nodejs_eventloop_lag_*, heap, GC...

const requests = new client.Counter({
  name: "http_requests_total",
  help: "HTTP requests by method, route pattern and status",
  labelNames: ["method", "route", "status"],
  registers: [registry],
});
const duration = new client.Histogram({
  name: "http_request_duration_seconds",
  help: "HTTP request duration",
  labelNames: ["method", "route", "status"],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [registry],
});
const errors = new client.Counter({
  name: "http_errors_total",
  help: "HTTP error responses by route pattern and class (4xx client, 5xx server)",
  labelNames: ["route", "status_class"],
  registers: [registry],
});

// Gauges filled when the endpoint is scraped, so they are never stale.
new client.Gauge({
  name: "hr_database_up",
  help: "1 if PostgreSQL answers SELECT 1, else 0",
  registers: [registry],
  async collect() {
    try {
      await prisma.$queryRaw`SELECT 1`;
      this.set(1);
    } catch {
      this.set(0);
    }
  },
});
new client.Gauge({
  name: "hr_shutting_down",
  help: "1 once the process started its graceful shutdown",
  registers: [registry],
  collect() {
    this.set(lifecycle.shuttingDown ? 1 : 0);
  },
});
for (const [name, help, read] of [
  ["hr_password_hash_active", "password hashes running now", () => hashingStats.active],
  ["hr_password_hash_queued", "password hashes waiting for a free slot", () => hashingStats.queued],
  ["hr_password_hash_rejected", "requests refused (503) because the hashing queue was full, since start", () => hashingStats.rejected],
]) {
  new client.Gauge({
    name,
    help,
    registers: [registry],
    collect() {
      this.set(read());
    },
  });
}

// The routers are mounted in app.js under these prefixes (a test keeps both lists in step). Express forgets the prefix
// (req.baseUrl) when an error leaves a router - every 401, 403 and 404 raised inside one - so the label is rebuilt from
// the URL: the prefix plus the matched route's own path. A request that fails before a route inside a mounted router
// matched (authentication is router-wide) is labeled "<prefix>/*", everything else that matched nothing "unmatched".
const MOUNTS = ["/api/auth", "/api/users", "/api/org-units", "/api/attendance"];

function routeLabel(req) {
  const path = req.originalUrl.split("?")[0];
  const mount = MOUNTS.find((prefix) => path === prefix || path.startsWith(`${prefix}/`));
  if (req.route) {
    const own = req.route.path === "/" ? "" : req.route.path;
    return `${req.baseUrl || mount || ""}${own}` || "/";
  }
  return mount ? `${mount}/*` : "unmatched";
}

function metricsMiddleware(req, res, next) {
  const stop = duration.startTimer();
  res.on("finish", () => {
    const labels = { method: req.method, route: routeLabel(req), status: String(res.statusCode) };
    stop(labels);
    requests.inc(labels);
    if (res.statusCode >= 400) errors.inc({ route: labels.route, status_class: res.statusCode >= 500 ? "5xx" : "4xx" });
  });
  next();
}

module.exports = { registry, metricsMiddleware, routeLabel, MOUNTS };
