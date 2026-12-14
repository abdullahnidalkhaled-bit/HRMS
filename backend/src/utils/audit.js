const prisma = require("../config/db");
const { logger } = require("../config/logger");
const requestContext = require("./requestContext");
const permissions = require("./permissions");
const { describeError } = require("./safeError");

// The audit trail of sensitive operations (SEC-5).
//
//   await audit.record(tx, { action, entity, entityId, organizationId, before, after, ... })
//
// `tx` is the transaction client of the business operation: the audit row is written in the SAME transaction, so
// it exists if and only if the operation did. Nothing is logged by hand anywhere else.
//
// `organizationId` is the Organization the row is about (the Organization of the unit, the user, the session...): NULL only for what is
// not inside one - an action of or on a SUPER_ADMIN, the bootstrap, a system job. It is what lets an ADMIN's audit trail be told from
// another Organization's.
//
// recordMany(tx, [{ ...same fields as record() }, ...]) writes several rows with ONE statement, in the same transaction (the cleanup job audits up to 500 sessions per batch).
// A REFUSED privileged operation has no transaction to share (it was refused before it wrote anything): recordDenied() writes its row on
// its own, best effort - the refusal is the answer, and a failure to log it must never turn it into an error.
//
// What goes in is controlled twice:
//   1. an ALLOWLIST per entity: only the listed fields are ever copied from a row;
//   2. a DENY pattern: even a listed field is dropped if its name looks like a secret.
// Passwords, hashes, tokens and reset tokens therefore cannot be written, whatever a caller passes in.
const ALLOWED_FIELDS = {
  // transferId: the EmployeeUnitHistory row an EMPLOYEE_TRANSFERRED / EMPLOYEE_UNIT_ASSIGNED event points at (Phase 4)
  User: ["name", "email", "role", "isActive", "orgUnitId", "mustChangePassword", "passwordChanged", "sessionsRevoked", "transferId"],
  Organization: ["name", "isActive", "sessionsRevoked", "setupCompletedAt"], // setupCompletedAt: ORGANIZATION_SETUP_COMPLETED (the first unit was created)
  // Subscriptions and modules (Phase 10). Codes, never ids of secrets; the reason of an exception is free text written by a SUPER_ADMIN.
  Module: ["code", "name", "description", "isActive"], // the catalog: a SUPER_ADMIN changes the name, the description and whether it is offered
  SubscriptionPlan: ["code", "name", "description", "isActive", "moduleCodes", "moduleCode", "isIncluded"], // moduleCode + isIncluded: one entitlement of the plan switched on or off
  OrganizationSubscription: ["planCode", "status"], // planCode NULL = no plan; status ACTIVE or SUSPENDED
  OrganizationModule: ["moduleCode", "isEnabled"],
  OrganizationModuleException: ["moduleCode", "reason", "revokeReason"],
  ManagerAssignment: ["unitId"], // the unit a MANAGER was put into (after) and taken out of (before): ManagerAssignmentHistory has the full row
  OrgUnit: ["name", "parentId", "isActive"], // isActive: a unit is deactivated, never deleted (ORG_UNIT_DEACTIVATED)
  Attendance: ["workDate", "checkInAt", "checkOutAt", "autoClosed", "correctedAt", "orgUnitId", "timeZoneSnapshot", "voidedAt", "voidReason"], // orgUnitId: the unit the session was recorded in (the snapshot)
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

async function record(tx, { action, entity, entityId, organizationId, actorId, subjectUserId, before, after, reason, at }) {
  return tx.auditLog.create({
    data: {
      organizationId: organizationId ?? null,
      actorId: actorId === undefined ? requestContext.actorId() : actorId, // null = the system / an anonymous caller
      subjectUserId: subjectUserId ?? null,
      action,
      entity,
      entityId,
      before: snapshot(entity, before),
      after: snapshot(entity, after),
      reason: reason ?? null,
      requestId: requestContext.requestId(),
      ipAddress: requestContext.ip(), // where the request came from; null for what no request caused (the cleanup job, the bootstrap)
      createdAt: at ?? new Date(),
    },
  });
}

async function recordMany(tx, entries) {
  if (entries.length === 0) return { count: 0 };
  return tx.auditLog.createMany({
    data: entries.map(({ action, entity, entityId, organizationId, actorId, subjectUserId, before, after, reason, at }) => ({
      organizationId: organizationId ?? null,
      actorId: actorId === undefined ? requestContext.actorId() : actorId,
      subjectUserId: subjectUserId ?? null,
      action,
      entity,
      entityId,
      before: snapshot(entity, before),
      after: snapshot(entity, after),
      reason: reason ?? null,
      requestId: requestContext.requestId(),
      ipAddress: requestContext.ip(),
      createdAt: at ?? new Date(),
    })),
  });
}

// A privileged operation that the policy REFUSED (utils/permissions.js): who asked, about what, and which rule said no. Nothing of the
// request is copied - not its body, which may carry a password - only the rule's name goes in `reason`. Never throws.
async function recordDenied(actor, { action, entity = "User", entityId, subjectUserId, reason }) {
  try {
    await record(prisma, {
      action,
      entity,
      entityId: entityId ?? actor.id,
      organizationId: actor.organizationId ?? null,
      actorId: actor.id,
      subjectUserId: subjectUserId ?? null,
      reason,
    });
  } catch (err) {
    logger.warn({ err: describeError(err), action }, "audit: a refused operation could not be recorded");
  }
}

// Runs a policy check; a refusal that is a DECISION of utils/permissions.js (the error carries `auditReason`) is written to the audit trail before it is
// answered: who tried what about whom, and which rule said no. Anything else that is thrown is not a decision and is not recorded.
async function guarded(actor, { action, entity, entityId, subjectUserId }, check) {
  try {
    return await check();
  } catch (err) {
    if (permissions.isDenial(err)) await recordDenied(actor, { action, entity, entityId, subjectUserId, reason: err.auditReason });
    throw err;
  }
}

module.exports = { record, recordMany, recordDenied, guarded, snapshot, ALLOWED_FIELDS };
