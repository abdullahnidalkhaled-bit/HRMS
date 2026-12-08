const pino = require("pino");
const { logLevel } = require("./env");

// Structured JSON logs (one object per line). What must never reach a log is removed here, not left to the
// discipline of every call site: credentials and tokens are redacted wherever they appear under these names.
// A secret is redacted under these names at the top level and up to three levels down (error objects carry the request
// that failed, e.g. err.config.headers.authorization), so no call site has to remember to remove it.
const SECRET_NAMES = [
  "authorization",
  "cookie",
  "password",
  "currentPassword",
  "newPassword",
  "passwordHash",
  "token",
  "resetToken",
  "accessToken",
  "jwt",
  "apiKey",
  "secret",
];
const BRACKET_NAMES = ["x-api-key", "set-cookie"]; // not valid identifiers: the bracket form is needed
const PREFIXES = ["", "*.", "*.*.", "*.*.*."];

const REDACT_PATHS = [
  ...PREFIXES.flatMap((prefix) => SECRET_NAMES.map((name) => `${prefix}${name}`)),
  ...PREFIXES.flatMap((prefix) => BRACKET_NAMES.map((name) => `${prefix}["${name}"]`)),
];

function createLogger({ level = logLevel, destination } = {}) {
  return pino(
    {
      level,
      base: { service: "hrms" },
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: { paths: REDACT_PATHS, censor: "[redacted]" },
      // Callers log `err: describeError(...)` (utils/safeError.js): a plain object that is already safe. pino's default `err`
      // serializer rebuilds any object with a string `message` (the description of an AppError) as type "Object" with an empty
      // stack. It is only needed for a real Error, which pino-http logs for every 5xx.
      serializers: { err: (value) => (value instanceof Error ? pino.stdSerializers.err(value) : value) },
    },
    destination,
  );
}

module.exports = { logger: createLogger(), createLogger, REDACT_PATHS };
