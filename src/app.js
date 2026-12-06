const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const { isProduction, publicHost, corsOrigins, trustProxy } = require('./config/env');
const { ipLimiter } = require('./middlewares/rateLimit');
const { notFound, errorHandler } = require('./middlewares/errorHandler');

const app = express();

app.disable('x-powered-by');
// How many proxies sit in front of the app (TRUST_PROXY, default 1 in production). It decides what
// req.ip and req.secure are, so it must match the real deployment: see README, "Trusted proxies".
if (trustProxy !== false) app.set('trust proxy', trustProxy);
if (isProduction) {
  // The app runs behind a TLS-terminating reverse proxy (Caddy, Nginx, load balancer).
  // Second line of defense: refuse plain HTTP if the proxy was misconfigured.
  app.use((req, res, next) => {
    if (req.secure) return next();
    res.redirect(308, `https://${publicHost}${req.originalUrl}`);
  });
}

app.use(helmet());
app.use(cors({ origin: corsOrigins.length ? corsOrigins : false }));
app.use(ipLimiter); // coarse per-IP guard; the login route has its own layers, and users have a per-user limit
app.use(express.json({ limit: '10kb' }));

app.get('/health', (req, res) => res.json({ status: 'ok' }));

app.use('/api/auth', require('./modules/auth/auth.routes'));
app.use('/api/users', require('./modules/users/users.routes'));
app.use('/api/org-units', require('./modules/org-units/org-units.routes'));
app.use('/api/attendance', require('./modules/attendance/attendance.routes'));

app.use(notFound);
app.use(errorHandler);

module.exports = app;