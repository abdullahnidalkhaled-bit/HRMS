const AppError = require("./AppError");

// Maps ANY thrown value to the AppError the client should see, or to null when the error is UNEXPECTED (a bug or an
// infrastructure failure nobody classified): the caller then answers a generic 500. Pure: no request, no response, no
// logging, and it never throws, whatever it is given (null, a string, an object with a hostile getter...).
//
// Never in the result: the original message of anything that is not an AppError. A Prisma message contains the failing
// query with its arguments (e-mail addresses, names), a JSON parser quotes the body, a driver names its host and port.
// Every text below is written here, by us.

const isClientStatus = (status) => Number.isInteger(status) && status >= 400 && status < 500;
const isHttpErrorStatus = (status) => Number.isInteger(status) && status >= 400 && status <= 599;

const conflict = (message, details) => new AppError(409, "CONFLICT", message, details);
const unavailable = () => new AppError(503, "SERVICE_UNAVAILABLE", "Service temporarily unavailable");

// The database could not be reached, or did not answer in time: P1001 (cannot reach), P1002 (timed out reaching),
// P1008 (operation timed out), P1017 (server closed the connection).
const DATABASE_UNREACHABLE = new Set(["P1001", "P1002", "P1008", "P1017"]);

// What Prisma reports (meta.error) for the two TIMEOUTS of an interactive transaction, both code P2028: it could not start
// within maxWait, or it ran past its timeout.
const TRANSACTION_TIMED_OUT = /Unable to start a transaction in the given time|expired transaction/;

// Prisma errors are recognized by their `code` (a string like "P2002") or their `name`, never only by `instanceof`: the
// same error arrives from a second copy of the client or from a transaction wrapper.
function fromPrisma(err) {
  switch (err.code) {
    case "P2002": // unique constraint
      return conflict("A record with the same unique value already exists");
    case "P2003": // foreign key constraint
      return conflict("Operation violates a relation with other records");
    case "P2025": // record to update/delete not found
      return new AppError(404, "NOT_FOUND", "Record not found");
    case "P2034": // transaction failed because of a write conflict or a deadlock: the client may simply retry
      return conflict("The operation conflicted with a concurrent request, please retry", { retryable: true });
    case "P2024": // timed out waiting for a free connection of the pool
      return unavailable();
    default:
  }
  // P2028 is raised for several unrelated transaction failures. Only a transaction that timed out is temporary (the client
  // may retry). One that is unknown or already committed or closed is a bug of ours and stays unexpected. The detail is only
  // MATCHED here, never copied.
  if (err.code === "P2028" && typeof err.meta?.error === "string" && TRANSACTION_TIMED_OUT.test(err.meta.error)) return unavailable();
  if (DATABASE_UNREACHABLE.has(err.code) || err.name === "PrismaClientInitializationError") return unavailable();

  // PostgreSQL reports ON DELETE RESTRICT as 23001 (restrict_violation), which Prisma does not map to P2003. The message
  // is only MATCHED here, never copied.
  if (typeof err.message === "string" && /violates RESTRICT setting of foreign key/.test(err.message)) {
    return conflict("Operation violates a relation with other records");
  }

  // PostgreSQL's own transaction failures. Prisma gives a MODEL call that was chosen as the victim of a deadlock no code at all (a
  // PrismaClientUnknownRequestError, never the P2034 above: measured on Prisma 6.19 / PostgreSQL 19), and a raw statement P2010 with
  // the SQLSTATE in meta. The transaction was rolled back completely, so asking the client to retry is safe:
  //   40P01 deadlock_detected, 40001 serialization_failure -> 409, retryable;  55P03 lock_not_available (the role's lock_timeout) -> 503.
  // The SQLSTATE is only MATCHED here, never copied.
  const sqlstate = err.code === "P2010" ? err.meta?.code : /PostgresError \{ code: "(40P01|40001|55P03|23P01|22021|22P05)"/.exec(String(err.message))?.[1];
  if (sqlstate === "40P01" || sqlstate === "40001") return conflict("The operation conflicted with a concurrent request, please retry", { retryable: true });
  if (sqlstate === "55P03") return unavailable();
  // 23P01 exclusion_violation: an exclusion constraint refused the change (today: the sessions of one user never overlap). It is a conflict with what is already stored.
  if (sqlstate === "23P01") return conflict("The operation conflicts with an existing record");
  // 22021 character_not_in_repertoire ("invalid byte sequence for encoding UTF8: 0x00") and 22P05 untranslatable_character (jsonb cannot hold \u0000): PostgreSQL refused TEXT it was
  // given - only the content of a value supplied by the client can cause that, and middlewares/rejectNulBytes.js refuses such input first. This is the backstop for a path that
  // reaches the database anyway: the same 400 as a failed validation, with no message of the database in it. Any OTHER database error stays what it was.
  if (sqlstate === "22021" || sqlstate === "22P05") return new AppError(400, "VALIDATION_ERROR", "Invalid input");

  // PrismaClientValidationError (the code built an invalid query) and PrismaClientUnknownRequestError / RustPanicError are
  // BUGS of ours, not of the client: they fall through to "unexpected" (a generic 500), their message is never exposed.
  return null;
}

function toAppErrorUnsafe(err) {
  if (err instanceof AppError) return isHttpErrorStatus(err.status) ? err : null; // an AppError with a nonsense status is a bug
  if (err === null || typeof err !== "object") return null; // throw "text", throw null, throw undefined, throw 42

  const prisma = fromPrisma(err);
  if (prisma) return prisma;

  // body-parser (express.json): a body that is not JSON, or one over the limit.
  if (err.type === "entity.parse.failed") return new AppError(400, "INVALID_JSON", "Malformed JSON body");
  if (err.type === "entity.too.large") return new AppError(413, "PAYLOAD_TOO_LARGE", "Body too large");

  // Express and its middleware report their own client errors (a malformed URL, an unsupported encoding...) with a 4xx
  // status: those are the client's fault, not ours. The status must be a real integer in 400-499; anything else (a string,
  // 99, 600, a 5xx a library chose) is not trusted.
  const status = [err.status, err.statusCode].find(isClientStatus);
  if (status !== undefined) return new AppError(status, "BAD_REQUEST", "Bad request");

  return null;
}

function toAppError(err) {
  try {
    return toAppErrorUnsafe(err);
  } catch {
    return null; // reading a property of the value threw (a Proxy, a hostile getter): it is unexpected, nothing more is known
  }
}

module.exports = { toAppError };
