const pino = require("pino");
const { logLevel } = require("./env");

// Structured JSON logs (one object per line). What must never reach a log is removed here, not left to the
// discipline of every call site: credentials and tokens are redacted wherever they appear under these names.
const REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
  "*.authorization",
  "*.cookie",
  "*.password",
  "*.currentPassword",
  "*.newPassword",
  "*.passwordHash",
  "*.token",
  "*.resetToken",
  "*.secret",
];

function createLogger({ level = logLevel, destination } = {}) {
  return pino(
    {
      level,
      base: { service: "hrms" },
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: { paths: REDACT_PATHS, censor: "[redacted]" },
    },
    destination,
  );
}

module.exports = { logger: createLogger(), createLogger, REDACT_PATHS };
