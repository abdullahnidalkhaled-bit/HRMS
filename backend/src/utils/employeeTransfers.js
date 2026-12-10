const audit = require("./audit");

// The EMPLOYEE UNIT HISTORY (Phase 4), from the application's side - the same division of work as the manager assignment history (utils/managerAssignments.js).
// PostgreSQL WRITES the rows (trigger "User_record_employee_unit": every time an EMPLOYEE's unit really changes, in the same statement, for every writer -
// migration employee_unit_recording); the application's part is
//   1. to say WHO and WHY, for the transaction, before it changes the account (setTransferContext), so that the row is attributed;
//   2. to see whether the change made a row, and to AUDIT it in the same transaction (auditNewTransfer);
//   3. to read the history and present it (latestTransfer, presentTransfer).
// Nothing here inserts into the history: a row the database would not write itself is refused by its guard. It is NOT the manager assignment history: a MANAGER's
// unit is recorded in a table of its own (the two never share a row).

const TRANSFER_SELECT = {
  id: true,
  userId: true,
  organizationId: true,
  fromUnitId: true,
  toUnitId: true,
  effectiveAt: true,
  actorId: true,
  reason: true,
  createdAt: true,
  fromUnit: { select: { id: true, name: true } },
  toUnit: { select: { id: true, name: true } },
};

// Transaction-local (set_config(..., true)): the settings die with the transaction, so a pooled connection never carries them to another request. The actor
// setting is the one the manager history reads too; the reason has its own name so that the two histories can never read each other's.
async function setTransferContext(tx, actorId, reason) {
  await tx.$executeRaw`SELECT set_config('hr.actor_id', ${actorId ?? ""}, true), set_config('hr.transfer_reason', ${reason ?? ""}, true)`;
}

// The employee's newest row (or null): the order of an employee's rows is the order of their effectiveAt, strictly increasing.
function latestTransfer(db, userId) {
  return db.employeeUnitHistory.findFirst({ where: { userId }, orderBy: { effectiveAt: "desc" }, select: TRANSFER_SELECT });
}

// Call it after the change, in the same transaction, with the id of the row that was newest BEFORE it (null for none). When the change made a row, it is audited
// here - EMPLOYEE_UNIT_ASSIGNED for a first placement as an employee (no unit before), EMPLOYEE_TRANSFERRED for a transfer - and returned; when it did not (the unit
// did not change), nothing is written and null comes back. The audit row is about the EMPLOYEE (entity User, their id; the unit they left and the unit they
// entered as before / after) and points at the history row (after.transferId).
async function auditNewTransfer(tx, userId, previousLatestId) {
  const latest = await latestTransfer(tx, userId);
  if (!latest || latest.id === previousLatestId) return null;
  await audit.record(tx, {
    action: latest.fromUnitId ? "EMPLOYEE_TRANSFERRED" : "EMPLOYEE_UNIT_ASSIGNED",
    entity: "User",
    entityId: userId,
    organizationId: latest.organizationId,
    subjectUserId: userId,
    before: { orgUnitId: latest.fromUnitId },
    after: { orgUnitId: latest.toUnitId, transferId: latest.id },
    reason: latest.reason,
  });
  return latest;
}

// A row as the API shows it. The unit names are the CURRENT names (a unit can be renamed, or deactivated, after the transfer: its id is what is historical).
// To everybody but a SUPER_ADMIN the Organization stays hidden, as everywhere in this API.
function presentTransfer(actor, row) {
  const { organizationId, ...visible } = row;
  return actor.role === "SUPER_ADMIN" ? { ...visible, organizationId } : visible;
}

module.exports = { TRANSFER_SELECT, setTransferContext, latestTransfer, auditNewTransfer, presentTransfer };
