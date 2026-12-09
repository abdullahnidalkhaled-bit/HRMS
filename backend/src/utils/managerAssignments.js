const audit = require("./audit");

// The MANAGER ASSIGNMENT HISTORY, from the application's side. PostgreSQL WRITES the rows (trigger "User_record_manager_assignment": every time a
// MANAGER's unit really changes, in the same statement, for every writer - migration manager_assignment_recording); the application's part is
//   1. to say WHO and WHY, for the transaction, before it changes the account (setAssignmentContext), so that the row is attributed;
//   2. to see whether the change made a row, and to AUDIT it in the same transaction (auditNewAssignment);
//   3. to read the history and present it (latestAssignment, presentAssignment).
// Nothing here inserts into the history: a row the database would not write itself is refused by its guard.

const ASSIGNMENT_SELECT = {
  id: true,
  managerId: true,
  organizationId: true,
  previousUnitId: true,
  newUnitId: true,
  effectiveAt: true,
  actorId: true,
  reason: true,
  createdAt: true,
  previousUnit: { select: { id: true, name: true } },
  newUnit: { select: { id: true, name: true } },
};

// Transaction-local (set_config(..., true)): the settings die with the transaction, so a pooled connection never carries them to another request.
async function setAssignmentContext(tx, actorId, reason) {
  await tx.$executeRaw`SELECT set_config('hr.actor_id', ${actorId ?? ""}, true), set_config('hr.assignment_reason', ${reason ?? ""}, true)`;
}

// The manager's newest row (or null): the order of a manager's rows is the order of their effectiveAt, strictly increasing.
function latestAssignment(db, managerId) {
  return db.managerAssignmentHistory.findFirst({ where: { managerId }, orderBy: { effectiveAt: "desc" }, select: ASSIGNMENT_SELECT });
}

// Call it after the change, in the same transaction, with the id of the row that was newest BEFORE it (null for none). When the change made a row, it is
// audited here - MANAGER_ASSIGNED for a first assignment, MANAGER_REASSIGNED for a change - and returned; when it did not (the unit did not change), nothing
// is written and null comes back.
async function auditNewAssignment(tx, managerId, previousLatestId) {
  const latest = await latestAssignment(tx, managerId);
  if (!latest || latest.id === previousLatestId) return null;
  await audit.record(tx, {
    action: latest.previousUnitId ? "MANAGER_REASSIGNED" : "MANAGER_ASSIGNED",
    entity: "ManagerAssignment",
    entityId: latest.id,
    organizationId: latest.organizationId,
    subjectUserId: managerId,
    before: { unitId: latest.previousUnitId },
    after: { unitId: latest.newUnitId },
    reason: latest.reason,
  });
  return latest;
}

// A row as the API shows it. The unit names are the CURRENT names (a unit can be renamed, or deactivated, after the assignment: its id is what is historical).
// To an ADMIN the Organization stays hidden, as everywhere in this API; a SUPER_ADMIN is told.
function presentAssignment(actor, row) {
  const { organizationId, ...visible } = row;
  return actor.role === "SUPER_ADMIN" ? { ...visible, organizationId } : visible;
}

module.exports = { ASSIGNMENT_SELECT, setAssignmentContext, latestAssignment, auditNewAssignment, presentAssignment };
