const requestContext = require("./requestContext");

// The audit trail of sensitive operations (SEC-5).
//
//   await audit.record(tx, { action, entity, entityId, before, after, ... })
//
// `tx` is the transaction client of the business operation: the audit row is written in the SAME transaction, so
// it exists if and only if the operation did. Nothing is logged by hand anywhere else.
//
// What goes in is controlled twice:
//   1. an ALLOWLIST per entity: only the listed fields are ever copied from a row;
//   2. a DENY pattern: even a listed field is dropped if its name looks like a secret.
// Passwords, hashes, tokens and reset tokens therefore cannot be written, whatever a caller passes in.
const ALLOWED_FIELDS = {
  User: ["name", "email", "role", "isActive", "orgUnitId", "mustChangePassword", "passwordChanged", "sessionsRevoked"],
  OrgUnit: ["name", "parentId", "isActive"], // isActive: a unit is deactivated, never deleted (ORG_UNIT_DEACTIVATED)
  Attendance: ["checkInAt", "checkOutAt", "autoClosed", "correctedAt"],
};
const SECRET_NAME = /pass|token|secret|hash|authorization|cookie|credential/i;
// Two fields have "password" in their name but are only yes/no flags ("a password was changed", "the user must choose a
// new one"). They are the exception to the deny pattern, and only while their value really is a boolean.
const BOOLEAN_FLAGS = new Set(["passwordChanged", "mustChangePassword"]);

function serialize(value) {
  return value instanceof Date ? value.toISOString() : value;
}

// A plain JSON object with the allowed, non-secret fields of `row` (or undefined when there is no row).
function snapshot(entity, row) {
  if (!row) return undefined;
  const allowed = ALLOWED_FIELDS[entity];
  if (!allowed) throw new Error(`audit: no field allowlist for entity "${entity}"`);

  const out = {};
  for (const field of allowed) {
    if (!(field in row) || row[field] === undefined) continue;
    if (BOOLEAN_FLAGS.has(field)) {
      if (typeof row[field] === "boolean") out[field] = row[field];
      continue;
    }
    if (SECRET_NAME.test(field)) continue;
    out[field] = serialize(row[field]);
  }
  return out;
}

async function record(tx, { action, entity, entityId, actorId, subjectUserId, before, after, reason, at }) {
  return tx.auditLog.create({
    data: {
      actorId: actorId === undefined ? requestContext.actorId() : actorId, // null = the system / an anonymous caller
      subjectUserId: subjectUserId ?? null,
      action,
      entity,
      entityId,
      before: snapshot(entity, before),
      after: snapshot(entity, after),
      reason: reason ?? null,
      requestId: requestContext.requestId(),
      createdAt: at ?? new Date(),
    },
  });
}

module.exports = { record, snapshot, ALLOWED_FIELDS };
