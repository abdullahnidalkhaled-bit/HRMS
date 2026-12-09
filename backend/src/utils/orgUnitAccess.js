const prisma = require("../config/db");
const AppError = require("./AppError");
const permissions = require("./permissions");

// What every operation that PUTS AN ACCOUNT INTO A UNIT needs, in one place (it used to live in the users service; the manager assignment of Phase 3 does exactly the
// same thing): finding the unit, saying who may see it, and the paired row lock that keeps an active user out of a deactivated unit. Moved here, not changed.

// The unit with its Organization, or null when no unit is given. A unit that does not exist is a 400 - and so is a DEACTIVATED one
// (DELETE /api/org-units/:id): to this API it is gone, nobody can be assigned to it.
async function loadOrgUnit(orgUnitId) {
  if (!orgUnitId) return null;
  const unit = await prisma.orgUnit.findFirst({
    where: { id: orgUnitId, isActive: true },
    select: { id: true, organizationId: true },
  });
  if (!unit)
    throw new AppError(
      400,
      "INVALID_ORG_UNIT",
      "Organizational unit does not exist",
    );
  return unit;
}

// The unit a change would put an account in, seen by the actor. A unit of ANOTHER Organization does not exist for an ADMIN (the answer is
// the one for an id that was never used, and the attempt is audited); a SUPER_ADMIN is told the real reason.
function unitForAccount(actor, unit, accountOrganizationId) {
  if (!unit || unit.organizationId === accountOrganizationId) return unit;
  if (permissions.isSuperAdmin(actor)) {
    throw new AppError(400, "INVALID_ORG_UNIT", "The unit belongs to another organization");
  }
  throw permissions.deny(400, "INVALID_ORG_UNIT", "Organizational unit does not exist", "CROSS_ORGANIZATION");
}

// An ACTIVE user belongs to an ACTIVE unit. PostgreSQL's foreign key only says that the unit EXISTS (it always does: units are
// deactivated, never deleted), so this is the check - made under a row lock that PAIRS with the one the deactivation of a unit takes
// (org-units.service.js, deleteUnit: FOR NO KEY UPDATE, before it counts the users). FOR SHARE conflicts with that lock, and when it had to
// wait, the condition is evaluated again on the committed row: whichever of the two comes first, the other waits for it to commit and
// then sees its result - the unit finds this user, or this user finds the unit deactivated. A plain read could not do it: both would
// pass on a stale state, and an active user would be left in a deactivated unit. Called inside the transaction of the user's change.
// It answers the locked unit ({ id, organizationId }), so that the caller can compare Organizations on the row it holds.
//
// LOCK ORDER of everything that puts an account into a unit: THIS lock (the unit) first, then the account's own row (an UPDATE, or a
// SELECT ... FOR NO KEY UPDATE). The deactivation of a unit takes the hierarchy lock and then the unit's row, never an account's, so none of
// them can wait for another in a circle.
async function assertUnitActive(tx, unitId, message = "Organizational unit does not exist") {
  const rows = await tx.$queryRaw`SELECT "id", "organizationId" FROM "OrgUnit" WHERE "id" = ${unitId} AND "isActive" FOR SHARE`;
  if (rows.length === 0) throw new AppError(400, "INVALID_ORG_UNIT", message);
  return rows[0];
}

module.exports = { loadOrgUnit, unitForAccount, assertUnitActive };
