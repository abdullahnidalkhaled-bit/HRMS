const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const prisma = require('./config/db');
const { isProduction, publicHost, corsOrigins, trustProxy, server: serverSettings, metricsToken } = require('./config/env');
const { registry, metricsMiddleware } = require('./config/metrics');
const { requestId, httpLogger, closeConnectionsWhenShuttingDown } = require('./middlewares/observability');
const { ipLimiter } = require('./middlewares/rateLimit');
const { notFound, errorHandler } = require('./middlewares/errorHandler');
const AppError = require('./utils/AppError');
const lifecycle = require('./utils/lifecycle');

const app = express();

app.disable('x-powered-by');
// How many proxies sit in front of the app (TRUST_PROXY, default 1 in production). It decides what
// req.ip and req.secure are, so it must match the real deployment: see README, "Trusted proxies".
if (trustProxy !== false) app.set('trust proxy', trustProxy);

// ---- first of all: request id, structured request log, metrics (OPS-4) -----------------------------
app.use(requestId);
app.use(httpLogger);
app.use(metricsMiddleware);
app.use(closeConnectionsWhenShuttingDown);

// ---- infrastructure endpoints: BEFORE the HTTPS enforcement (OPS-3) ---------------------------------
// Load balancers and orchestrators probe over plain HTTP from inside the network; a redirect would make every
// probe fail. None of these answers carries user data.
const live = (req, res) => res.json({ status: 'ok' });
app.get('/health', live); // kept for existing monitors; same as /health/live
app.get('/health/live', live); // the process is up

// The process can serve traffic: PostgreSQL answers, and we are not shutting down. 503 tells the balancer to wait.
// The probes are the one place that does NOT answer with the error body of the system: a load balancer reads the status code
// and the documented { status } contract (README, "Operations"), not an error object. errorClass is still set, for the metrics.
app.get('/health/ready', async (req, res) => {
  if (lifecycle.shuttingDown) {
    res.locals.errorClass = 'SHUTTING_DOWN';
    return res.status(503).json({ status: 'shutting_down' });
  }
  try {
    await Promise.race([
      prisma.$queryRaw`SELECT 1`,
      new Promise((_, reject) => setTimeout(() => reject(new Error('database check timed out')), 3000).unref()),
    ]);
    res.json({ status: 'ready' });
  } catch {
    res.locals.errorClass = 'DATABASE_UNAVAILABLE';
    res.status(503).json({ status: 'database_unavailable' }); // the cause stays out of the response
  }
});

// Prometheus metrics. They exist only when METRICS_TOKEN is set, and then only for a caller that presents it.
// Keep the endpoint on an internal network: over plain HTTP the token itself is not encrypted.
const sha256 = (value) => crypto.createHash('sha256').update(value).digest();
app.get('/metrics', async (req, res, next) => {
  if (!metricsToken) return next(); // not configured: the route does not exist (404)
  const [scheme, presented] = (req.headers.authorization || '').split(' ');
  if (scheme !== 'Bearer' || !presented || !crypto.timingSafeEqual(sha256(presented), sha256(metricsToken))) {
    res.set('WWW-Authenticate', 'Bearer'); // the header stays; the body, the errorClass and the request id come from the error handler
    return next(new AppError(401, 'UNAUTHENTICATED', 'Invalid or missing metrics token'));
  }
  res.set('Content-Type', registry.contentType);
  res.send(await registry.metrics());
});

// ---- HTTPS only in production (OPS-3) ----------------------------------------------------------------
// The app runs behind a TLS-terminating reverse proxy (Caddy, Nginx, load balancer): req.secure comes from
// X-Forwarded-Proto, and only when TRUST_PROXY says the proxy is trusted.
// A request that already arrived over plain HTTP has sent its credentials in the clear. Redirecting it (308 keeps
// the method and the body) would just send them again, so the API REFUSES it with 426 Upgrade Required; only
// harmless page loads (GET/HEAD outside /api) are redirected to the public host.
if (isProduction) {
  app.use((req, res, next) => {
    if (req.secure) return next();
    if ((req.method === 'GET' || req.method === 'HEAD') && !req.path.startsWith('/api')) {
      return res.redirect(308, `https://${publicHost}${req.originalUrl}`);
    }
    res.set({ Upgrade: 'TLS/1.2, HTTP/1.1', Connection: 'Upgrade' }); // the headers stay; the rest comes from the error handler
    next(new AppError(426, 'HTTPS_REQUIRED', 'This API is only available over HTTPS'));
  });
}

// HSTS (production only): browsers remember to use HTTPS for HSTS_MAX_AGE_SECONDS after the first secure visit.
app.use(helmet({ hsts: isProduction ? { maxAge: serverSettings.hstsMaxAgeSeconds, includeSubDomains: true } : false }));
app.use(cors({ origin: corsOrigins.length ? corsOrigins : false }));
app.use(ipLimiter); // coarse per-IP guard; the login route has its own layers, and users have a per-user limit
app.use(express.json({ limit: '10kb' }));

app.use('/api/auth', require('./modules/auth/auth.routes'));
app.use('/api/users', require('./modules/users/users.routes'));
app.use('/api/org-units', require('./modules/org-units/org-units.routes'));
app.use('/api/attendance', require('./modules/attendance/attendance.routes'));

app.use(notFound);
app.use(errorHandler);

module.exports = app;
