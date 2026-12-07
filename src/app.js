const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const { isProduction, publicHost, corsOrigins, trustProxy, server: serverSettings } = require('./config/env');
const { requestId, httpLogger, closeConnectionsWhenShuttingDown } = require('./middlewares/observability');
const { ipLimiter } = require('./middlewares/rateLimit');
const { notFound, errorHandler } = require('./middlewares/errorHandler');
const AppError = require('./utils/AppError');

const app = express();

app.disable('x-powered-by');
// How many proxies sit in front of the app (TRUST_PROXY, default 1 in production). It decides what
// req.ip and req.secure are, so it must match the real deployment: see README, "Trusted proxies".
if (trustProxy !== false) app.set('trust proxy', trustProxy);

// ---- first of all: request id and structured request log -------------------------------------------
app.use(requestId);
app.use(httpLogger);
app.use(closeConnectionsWhenShuttingDown);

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
