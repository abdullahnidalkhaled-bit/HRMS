const AppError = require("../utils/AppError");

// PostgreSQL text cannot hold a NUL character (U+0000), and neither can jsonb: the statement fails (SQLSTATE 22021 / 22P05) and, unclassified, the client got a generic 500 for what is
// plainly their own invalid input. A NUL is never legitimate in a name, an e-mail address, a search term or a reason, so the request is REJECTED - not silently cleaned: changing what
// the caller sent would store something they did not send - with the one validation answer of the system, before authentication, before any query, before anything can be written.
//
// What is looked at, everything the client controls and the application can pass on to the database:
//   - the PATH: a percent-encoded NUL (%00) in a path parameter. Express decodes it into the parameter, so the raw path is the one place that sees it whatever the route is.
//   - the QUERY STRING: every key and every value (the parser has decoded them), arrays and nested objects included.
//   - the JSON BODY: every key and every value, down to MAX_DEPTH levels. (A NUL arrives as the escape \u0000: JSON.parse turns it into the character.)
// Headers cannot carry a NUL (Node refuses the request itself).
//
// The answer is  400 VALIDATION_ERROR "Invalid input"  with details [{ field, message }] like every other validation failure: `field` is the dotted path as the schemas name it
// ("name", "address.street", "items.0"), "path" for the URL path, and a KEY that holds the NUL is reported by its parent ("address.<key>"): the offending text itself is never echoed.
// Every offending field is listed (at most MAX_FIELDS), so one request names all its problems at once.
const NUL = "\u0000";
const MESSAGE = "must not contain a NUL (U+0000) character";
const MAX_FIELDS = 20;
const MAX_DEPTH = 32; // a body is capped at 10 kb, so this only bounds a hostile shape; what lies deeper is not walked (and is refused by the schemas as before)
const ENCODED_NUL_IN_PATH = /%00/i;

function collect(value, path, found, depth) {
  if (found.length >= MAX_FIELDS) return;
  if (typeof value === "string") {
    if (value.includes(NUL)) found.push(path);
    return;
  }
  if (value === null || typeof value !== "object" || depth >= MAX_DEPTH) return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => collect(item, path === "" ? String(index) : `${path}.${index}`, found, depth + 1));
    return;
  }
  for (const key of Object.keys(value)) {
    if (key.includes(NUL)) {
      found.push(path === "" ? "<key>" : `${path}.<key>`);
      continue;
    }
    collect(value[key], path === "" ? key : `${path}.${key}`, found, depth + 1);
  }
}

function rejectNulBytes(req, res, next) {
  const found = [];
  if (ENCODED_NUL_IN_PATH.test(req.path ?? "")) found.push("path");

  // req.query is a lazy getter in Express 5; a query string the parser cannot read is the framework's own 400 later on, not ours to judge.
  try {
    collect(req.query, "", found, 0);
  } catch {
    // ignored on purpose
  }
  collect(req.body, "", found, 0);

  if (found.length === 0) return next();
  return next(
    new AppError(
      400,
      "VALIDATION_ERROR",
      "Invalid input",
      found.map((field) => ({ field, message: MESSAGE })),
    ),
  );
}

module.exports = rejectNulBytes;
