const prisma = require("../../config/db");
const AppError = require("../../utils/AppError");
const audit = require("../../utils/audit");
const managerAssignments = require("../../utils/managerAssignments");
const { loadOrgUnit, unitForAccount, assertUnitActive } = require("../../utils/orgUnitAccess");
const permissions = require("../../utils/permissions");
const { toPrisma, buildMeta } = require("../../utils/pagination");

// MANAGER ASSIGNMENT (Phase 3). A manager belongs to exactly one unit - the "orgUnitId" of their account - and several managers may share it. Assigning a
// manager means setting that unit; PostgreSQL records every REAL change in the Manager Assignment History (a trigger of "User", for every writer), and this
// service says who did it and why, audits the row, and decides everything the database cannot know: who may, and what is a valid assignment.
//
// The rules, in the order they are checked:
//   authorization  an ADMIN, in their own Organization (the manager of another Organization does not exist for them: 404, audited as a refusal), nobody else
//                  - the platform identity included - and nobody for themselves                          (utils/permissions.js, assertCanAssignManager)
//   the manager    must be a MANAGER (400 NOT_A_MANAGER) and active (409 MANAGER_INACTIVE). An inactive manager is brought back, with a unit, by the ordinary
//                  re-activation (PATCH /api/users/:id { isActive: true, orgUnitId }), which is recorded in the history the same way
//   the unit       must exist, be ACTIVE and be of the manager's Organization (400 INVALID_ORG_UNIT; for an ADMIN another Organization's unit does not exist)
//   no change      the manager is already in that unit: 200, changed: false, nothing written - no history row, no audit row
// Everything is read again inside the transaction, under the locks (the unit first, FOR SHARE, then the manager's row - the order of every operation that puts
// an account into a unit, utils/orgUnitAccess.js), so what was decided is still true when it is written.
const TARGET_SELECT = { id: true, role: true, isActive: true, organizationId: true, orgUnitId: true };

function assertAssignable(target) {
  if (target.role !== permissions.MANAGER) {
    throw new AppError(400, "NOT_A_MANAGER", "Only a MANAGER can be assigned to a unit as a manager");
  }
  if (!target.isActive) {
    throw new AppError(409, "MANAGER_INACTIVE", "An inactive manager cannot be assigned: re-activate the account with a unit instead");
  }
}

async function assignManager(actor, managerId, { orgUnitId, reason }) {
  const target = await prisma.user.findUnique({ where: { id: managerId }, select: TARGET_SELECT });
  if (!target) throw new AppError(404, "NOT_FOUND", "User not found");

  const denied = { action: "MANAGER_ASSIGN_DENIED", entityId: managerId, subjectUserId: managerId };
  await audit.guarded(actor, denied, () => permissions.assertCanAssignManager(actor, target));
  assertAssignable(target);
  // another Organization's unit does not exist for an ADMIN (and the attempt is audited)
  const unit = await audit.guarded(actor, denied, async () => unitForAccount(actor, await loadOrgUnit(orgUnitId), target.organizationId));

  return prisma.$transaction(async (tx) => {
    const lockedUnit = await assertUnitActive(tx, unit.id); // the unit first, under its lock: it cannot be deactivated while this is decided
    const [fresh] = await tx.$queryRaw`
      SELECT "id", "role", "isActive", "organizationId", "orgUnitId" FROM "User" WHERE "id" = ${managerId} FOR NO KEY UPDATE`;
    if (!fresh) throw new AppError(404, "NOT_FOUND", "User not found");
    permissions.assertCanAssignManager(actor, fresh); // the decision again, on the row this transaction holds
    assertAssignable(fresh);
    if (lockedUnit.organizationId !== fresh.organizationId) throw new AppError(400, "INVALID_ORG_UNIT", "The unit belongs to another organization");

    if (fresh.orgUnitId === unit.id) return { changed: false, managerId, orgUnitId: unit.id, assignment: null };

    await managerAssignments.setAssignmentContext(tx, actor.id, reason ?? null);
    const before = await managerAssignments.latestAssignment(tx, managerId);
    await tx.user.update({ where: { id: managerId }, data: { orgUnitId: unit.id }, select: { id: true } }); // PostgreSQL records the assignment here
    const row = await managerAssignments.auditNewAssignment(tx, managerId, before?.id ?? null);
    if (!row) throw new Error("the manager assignment was not recorded"); // the database did not write a row for a real change: never answer success
    return { changed: true, managerId, orgUnitId: unit.id, assignment: managerAssignments.presentAssignment(actor, row) };
  });
}

// The timeline of one manager, newest first. It stays when the manager is deactivated or demoted (a user who never was a manager has an empty one). A manager
// of another Organization does not exist for an ADMIN (404, the answer for an unknown id).
async function listAssignments(actor, managerId, query) {
  permissions.assertOrganizationAdmin(actor);
  const target = await prisma.user.findUnique({ where: { id: managerId }, select: { id: true, organizationId: true } });
  if (!target) throw new AppError(404, "NOT_FOUND", "User not found");
  permissions.assertSameOrganization(actor, target.organizationId, "User not found");

  const where = { managerId };
  const [rows, total] = await Promise.all([
    prisma.managerAssignmentHistory.findMany({ where, select: managerAssignments.ASSIGNMENT_SELECT, orderBy: { effectiveAt: "desc" }, ...toPrisma(query) }),
    prisma.managerAssignmentHistory.count({ where }),
  ]);
  return { data: rows.map((row) => managerAssignments.presentAssignment(actor, row)), meta: buildMeta(query, total) };
}

module.exports = { assignManager, listAssignments };
