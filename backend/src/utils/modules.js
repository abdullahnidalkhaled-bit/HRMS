const { logger } = require("../config/logger");
const AppError = require("./AppError");
const permissions = require("./permissions");
const { describeError } = require("./safeError");

// The optional modules of the system. The CORE capabilities - accounts, organization units, manager assignments (and the transfers and histories that belong to them) -
// are always available to an Organization and are not modules: they have no row and no code here. Only an optional module can be unavailable.
const ATTENDANCE = "ATTENDANCE";

// "Is this module available to this Organization?" has ONE definition, in PostgreSQL, in two functions that nothing else in the system re-implements (not in this file, not in a
// service, not in a test helper):
//   "organization_module_entitled"(org, code)  the organization is ENTITLED: the organization and the module are active, its subscription is ACTIVE and has a plan, and the plan's
//                                              entitlement of the module is active or an active exception grants it. Anything missing means NO: it fails closed.
//   "organization_module_effective"(org, code) entitled AND ACTIVATED by a SUPER_ADMIN (OrganizationModule.isEnabled). This is what "available" means.
// The database repeats the second for a new attendance session (trigger "Attendance_new_session_module_enabled") and the first for an activation (trigger
// "OrganizationModule_activation_requires_entitlement"). `db` is the Prisma client or a transaction client, so a check can be part of the transaction that depends on it: in a
// transaction a concurrent change is seen by the next statement (READ COMMITTED), which is what makes "re-check under the transaction" meaningful.
async function isModuleEffective(db, organizationId, code) {
  if (!organizationId) return false;
  const [row] = await db.$queryRaw`SELECT "organization_module_effective"(${organizationId}, ${code}) AS "effective"`;
  return row?.effective === true; // anything but a plain true - null, a missing row - is "not available"
}

async function isModuleEntitled(db, organizationId, code) {
  if (!organizationId) return false;
  const [row] = await db.$queryRaw`SELECT "organization_module_entitled"(${organizationId}, ${code}) AS "entitled"`;
  return row?.entitled === true;
}

// Every optional module of the catalog with its state for ONE Organization, as the database computes it: entitled, activated (and since when), effective. One statement.
async function moduleStates(db, organizationId) {
  return db.$queryRaw`
    SELECT m."code", m."name", m."description", m."isActive" AS "catalogActive",
           "organization_module_entitled"(${organizationId}, m."code") AS "entitled",
           COALESCE(om."isEnabled", false) AS "enabled",
           om."activatedAt",
           "organization_module_effective"(${organizationId}, m."code") AS "effective"
      FROM "Module" m
      LEFT JOIN "OrganizationModule" om ON om."moduleId" = m."id" AND om."organizationId" = ${organizationId}
     ORDER BY m."code"`;
}

// The codes of every optional module that is available to the Organization, sorted. [] for no Organization (the platform identity) or for none.
async function effectiveModuleCodes(db, organizationId) {
  if (!organizationId) return [];
  const rows = await db.$queryRaw`SELECT m."code" FROM "Module" m WHERE "organization_module_effective"(${organizationId}, m."code") ORDER BY m."code"`;
  return rows.map((row) => row.code);
}

// A refusal because the module is not available. It is a DECISION of the policy (it carries `auditReason`), so a service that catches it through audit.guarded records it.
const moduleUnavailable = () => permissions.deny(403, "MODULE_NOT_AVAILABLE", "This module is not available to your organization", "MODULE_NOT_AVAILABLE");

// Fails CLOSED: throws 403 MODULE_NOT_AVAILABLE unless the module is available, and when that cannot be determined (the database failed) it logs the failure - without the SQL, the
// parameters or any secret - and throws a generic 500: access is never granted on an error. Used by the middleware (middlewares/requireModule.js) and by the services of a module, so that
// a direct call of a service cannot bypass what the route enforces. With `lock`, the Organization's row is first locked FOR SHARE in the caller's transaction: the changes of its
// subscription and modules lock it FOR NO KEY UPDATE, so a change that is in flight is waited for, and one that comes later waits for this transaction.
async function assertModuleAvailable(db, organizationId, code, { lock = false } = {}) {
  if (!organizationId) throw permissions.deny(403, "FORBIDDEN", "You are not allowed to do this", "NO_ORGANIZATION");
  let effective;
  try {
    if (lock) await db.$queryRaw`SELECT "id" FROM "Organization" WHERE "id" = ${organizationId} FOR SHARE`;
    effective = await isModuleEffective(db, organizationId, code);
  } catch (err) {
    logger.error({ err: describeError(err), module: code }, "the availability of a module could not be determined: access denied");
    throw new AppError(500, "MODULE_CHECK_FAILED", "The availability of this module could not be determined");
  }
  if (!effective) throw moduleUnavailable();
}

module.exports = { ATTENDANCE, isModuleEffective, isModuleEntitled, moduleStates, effectiveModuleCodes, assertModuleAvailable, moduleUnavailable };
