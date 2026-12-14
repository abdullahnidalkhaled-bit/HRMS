const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const { corsOrigins } = require('./config/env');
const { requestId, httpLogger } = require('./middlewares/observability');
const { ipLimiter } = require('./middlewares/rateLimit');
const rejectNulBytes = require('./middlewares/rejectNulBytes');
const { notFound, errorHandler } = require('./middlewares/errorHandler');

const app = express();

app.disable('x-powered-by');

// ---- first of all: request id and structured request log -------------------------------------------
app.use(requestId);
app.use(httpLogger);

// helmet's default security headers, without Strict-Transport-Security (no HTTPS pinning of the development host).
app.use(helmet({ strictTransportSecurity: false }));
app.use(cors({ origin: corsOrigins.length ? corsOrigins : false }));
app.use(ipLimiter); // coarse per-IP guard; the login route has its own layers, and users have a per-user limit
app.use(express.json({ limit: '10kb' }));
app.use(rejectNulBytes); // a NUL character in the path, query or body is invalid input: a 400 here, not a database error (a 500) later

app.use('/api/auth', require('./modules/auth/auth.routes'));
app.use('/api/users', require('./modules/employee-transfers/employee-transfers.routes')); // /:id/transfer(s): BEFORE the users router (no router-level middleware: see its routes file)
app.use('/api/users', require('./modules/users/users.routes'));
const subscriptions = require('./modules/subscriptions/subscriptions.routes');
app.use('/api/modules', subscriptions.modulesRouter); // the module catalog (SUPER_ADMIN)
app.use('/api/subscription', subscriptions.ownRouter); // what an ADMIN may read about their own Organization's subscription and modules
app.use('/api/subscription-plans', subscriptions.plansRouter);
app.use('/api/organizations', subscriptions.organizationRouter); // /:id/subscription, /:id/modules...: BEFORE the organizations router (no router-level middleware: see its routes file)
app.use('/api/organizations', require('./modules/organizations/organizations.routes'));
app.use('/api/managers', require('./modules/manager-assignments/manager-assignments.routes'));
app.use('/api/org-units', require('./modules/org-units/org-units.routes'));
app.use('/api/attendance', require('./modules/attendance/attendance.routes'));

app.use(notFound);
app.use(errorHandler);

module.exports = app;
