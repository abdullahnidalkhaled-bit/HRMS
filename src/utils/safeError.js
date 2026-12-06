const AppError = require("./AppError");

// What may be logged about an error. The MESSAGE of a database or parser error is not on the list: Prisma puts
// the failing query and its arguments (e-mail addresses, names, ...) in it, and JSON.parse quotes the body.
// So a log line carries the error's type, its code and its stack frames, and the message only when the error is
// one of our own AppErrors (text we wrote ourselves).
function describeError(err) {
  if (!err || typeof err !== "object") return { type: typeof err };

  const description = { type: err.constructor?.name ?? "Error" };
  if (typeof err.code === "string") description.code = err.code;
  if (typeof err.type === "string") description.kind = err.type;
  if (err instanceof AppError) {
    description.message = err.message;
    description.status = err.status;
  }
  if (err.meta && Array.isArray(err.meta.target)) description.target = err.meta.target; // column names, no values

  if (typeof err.stack === "string") {
    description.frames = err.stack
      .split("\n")
      .filter((line) => /^\s+at /.test(line))
      .slice(0, 8)
      .map((line) => line.trim());
  }
  return description;
}

module.exports = { describeError };
