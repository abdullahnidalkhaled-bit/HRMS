const prisma = require("../../config/db");
const AppError = require("../../utils/AppError");
const audit = require("../../utils/audit");
const employeeTransfers = require("../../utils/employeeTransfers");
const { loadOrgUnit, unitForAccount, assertUnitActive } = require("../../utils/orgUnitAccess");
const permissions = require("../../utils/permissions");
const { toPrisma, buildMeta } = require("../../utils/pagination");

// EMPLOYEE TRANSFER (Phase 4). An EMPLOYEE belongs to exactly one unit - the "orgUnitId" of their account. Transferring them means setting that unit, to another
// ACTIVE unit of THEIR Organization; PostgreSQL records every REAL change in the Employee Unit History (a trigger of "User", for every writer), and this service says
// who did it and why, audits the row, and decides everything the database cannot know: who may, and what is a valid transfer.
//
// The rules, in the order they are checked:
//   authorization  a SUPER_ADMIN in any Organization, an ADMIN in their own (the employee of another Organization does not exist for them: 404, audited as a refusal),
//                  nobody else - a MANAGER or an EMPLOYEE never gets here (the route refuses them)                     (utils/permissions.js, assertCanTransferEmployee)
//   the employee   must be an EMPLOYEE (400 NOT_AN_EMPLOYEE: a manager's unit is changed by a manager assignment) and active (409 EMPLOYEE_INACTIVE)
//   the unit       must exist, be ACTIVE and be of the employee's Organization (400 INVALID_ORG_UNIT; for an ADMIN another Organization's unit does not exist). The
//                  Organization of the employee itself can never change: the request has no field for it, and the unit decides nothing about it
//   no change      the employee is already in that unit: 200, changed: false, nothing written - no history row, no audit row
// Everything is read again inside the transaction, under the locks, so what was decided is still true when it is written. LOCK ORDER, the one of every operation that
// puts an account into a unit (utils/orgUnitAccess.js): the DESTINATION unit first (FOR SHARE, paired with the lock a deactivation takes), then the employee's row
// (FOR NO KEY UPDATE; the guard of the history takes the same lock before it reads the employee's last row). The source unit is not locked: leaving a unit needs nothing
// from it, and a deactivation of it either sees this employee (UNIT_NOT_EMPTY) or the transfer already committed.
const TARGET_SELECT = { id: true, role: true, isActive: true, organizationId: true, orgUnitId: true };

function assertTransferable(target) {
  if (target.role !== permissions.EMPLOYEE) {
    throw new AppError(400, "NOT_AN_EMPLOYEE", "Only an EMPLOYEE can be transferred: the unit of a manager is changed by a manager assignment (PUT /api/managers/:id/assignment)");
  }
  if (!target.isActive) {
    throw new AppError(409, "EMPLOYEE_INACTIVE", "An inactive employee cannot be transferred");
  }
}

async function transferEmployee(actor, userId, { orgUnitId, reason }) {
  const target = await prisma.user.findUnique({ where: { id: userId }, select: TARGET_SELECT });
  if (!target) throw new AppError(404, "NOT_FOUND", "User not found");

  const denied = { action: "EMPLOYEE_TRANSFER_DENIED", entity: "User", entityId: userId, subjectUserId: userId };
  await audit.guarded(actor, denied, () => permissions.assertCanTransferEmployee(actor, target));
  assertTransferable(target);
  // another Organization's unit does not exist for an ADMIN (and the attempt is audited); a SUPER_ADMIN is told why
  const unit = await audit.guarded(actor, denied, async () => unitForAccount(actor, await loadOrgUnit(orgUnitId), target.organizationId));

  return prisma.$transaction(async (tx) => {
    const lockedUnit = await assertUnitActive(tx, unit.id); // the destination first, under its lock: it cannot be deactivated while this is decided
    const [fresh] = await tx.$queryRaw`
      SELECT "id", "role", "isActive", "organizationId", "orgUnitId" FROM "User" WHERE "id" = ${userId} FOR NO KEY UPDATE`;
    if (!fresh) throw new AppError(404, "NOT_FOUND", "User not found");
    permissions.assertCanTransferEmployee(actor, fresh); // the decision again, on the row this transaction holds
    assertTransferable(fresh);
    if (lockedUnit.organizationId !== fresh.organizationId) throw new AppError(400, "INVALID_ORG_UNIT", "The unit belongs to another organization");

    if (fresh.orgUnitId === unit.id) return { changed: false, userId, orgUnitId: unit.id, transfer: null };

    await employeeTransfers.setTransferContext(tx, actor.id, reason ?? null);
    const before = await employeeTransfers.latestTransfer(tx, userId);
    await tx.user.update({ where: { id: userId }, data: { orgUnitId: unit.id }, select: { id: true } }); // PostgreSQL records the transfer here
    const row = await employeeTransfers.auditNewTransfer(tx, userId, before?.id ?? null);
    if (!row) throw new Error("the employee transfer was not recorded"); // the database did not write a row for a real change: never answer success
    return { changed: true, userId, orgUnitId: unit.id, transfer: employeeTransfers.presentTransfer(actor, row) };
  });
}

// The transfer history of one employee, newest first. It stays when the employee is deactivated (a user who never was transferred has an empty one). An employee of
// another Organization does not exist for an ADMIN (404, the answer for an unknown id); somebody who is not an administrator is refused before anything about the
// target is looked up, so ids cannot be probed through the difference between "unknown" and "not yours".
async function listTransfers(actor, userId, query) {
  if (!permissions.isAdministrator(actor)) permissions.assertCanReadTransfers(actor, { id: userId });
  const target = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, organizationId: true } });
  if (!target) throw new AppError(404, "NOT_FOUND", "User not found");
  permissions.assertCanReadTransfers(actor, target);

  const where = { userId };
  const [rows, total] = await Promise.all([
    prisma.employeeUnitHistory.findMany({ where, select: employeeTransfers.TRANSFER_SELECT, orderBy: { effectiveAt: "desc" }, ...toPrisma(query) }),
    prisma.employeeUnitHistory.count({ where }),
  ]);
  return { data: rows.map((row) => employeeTransfers.presentTransfer(actor, row)), meta: buildMeta(query, total) };
}

module.exports = { transferEmployee, listTransfers };
