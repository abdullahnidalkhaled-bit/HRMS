const { Prisma } = require("@prisma/client");
const AppError = require("../../utils/AppError");
const audit = require("../../utils/audit");
const permissions = require("../../utils/permissions");

// What the services of this module share: the policy check, the locks, the small views and the translation of the database's own refusals. Nothing here decides whether
// an Organization may use a module: that is "organization_module_entitled" / "organization_module_effective" in PostgreSQL (utils/modules.js), and only they.

// A refusal here is a decision of the policy, so it is audited like the others (utils/audit.js, guarded). Only a SUPER_ADMIN reaches the platform operations.
const platformOnly = (actor, denied) => audit.guarded(actor, denied, () => permissions.assertPlatformAdmin(actor));

const organizationNotFound = () => new AppError(404, "NOT_FOUND", "Organization not found");
const moduleNotFound = () => new AppError(404, "NOT_FOUND", "Module not found");
const planNotFound = () => new AppError(404, "NOT_FOUND", "Subscription plan not found");

// ---- locks ------------------------------------------------------------------------------------------------------------------------------------
// ONE ORDER, everywhere: Organization rows (ascending id) -> SubscriptionPlan row -> Module row -> PlanModule / OrganizationSubscription / OrganizationModule /
// OrganizationModuleException rows. Every operation below that locks several of them takes them in that order, so none waits for another in a circle. The protected operations of
// a module (attendance) lock the Organization row FOR SHARE, which a change of that Organization's subscription or modules (FOR NO KEY UPDATE) waits for, and vice versa.

// One change of one Organization's subscription state at a time: its row is locked BEFORE anything is read (FOR NO KEY UPDATE: it does not block the foreign keys that point at
// the Organization), so concurrent changes of the same Organization serialise and each one sees the committed result of the one before it. Answers the row.
async function lockOrganization(tx, id) {
  const [organization] = await tx.$queryRaw`SELECT "id", "isActive" FROM "Organization" WHERE "id" = ${id} FOR NO KEY UPDATE`;
  if (!organization) throw organizationNotFound();
  return organization;
}

// The Organizations whose availability of a module can change with a change of ONE plan's entitlements, locked in ascending id order (the statement sorts before it locks).
// A plan-level change waits for the operations of those Organizations that are in flight, and they for it.
function lockOrganizationsOfPlan(tx, planId) {
  return tx.$queryRaw`
    SELECT o."id" FROM "Organization" o
     WHERE o."id" IN (SELECT s."organizationId" FROM "OrganizationSubscription" s WHERE s."planId" = ${planId})
     ORDER BY o."id" FOR NO KEY UPDATE OF o`;
}

// The Organizations whose availability of a module can change with a change of the catalog: those with an activation, an exception or a plan that includes it.
function lockOrganizationsOfModule(tx, moduleId) {
  return tx.$queryRaw`
    SELECT o."id" FROM "Organization" o
     WHERE o."id" IN (
             SELECT "organizationId" FROM "OrganizationModule" WHERE "moduleId" = ${moduleId}
             UNION SELECT "organizationId" FROM "OrganizationModuleException" WHERE "moduleId" = ${moduleId}
             UNION SELECT s."organizationId" FROM "OrganizationSubscription" s JOIN "PlanModule" pm ON pm."planId" = s."planId" WHERE pm."moduleId" = ${moduleId})
     ORDER BY o."id" FOR NO KEY UPDATE OF o`;
}

// A plan / a module row locked for the transaction. `share` = FOR SHARE (we depend on it staying as it is), otherwise FOR NO KEY UPDATE (we change it). Answers the row.
async function lockPlan(tx, id, { share = false } = {}) {
  const [plan] = share
    ? await tx.$queryRaw`SELECT "id", "code", "name", "description", "isActive" FROM "SubscriptionPlan" WHERE "id" = ${id} FOR SHARE`
    : await tx.$queryRaw`SELECT "id", "code", "name", "description", "isActive" FROM "SubscriptionPlan" WHERE "id" = ${id} FOR NO KEY UPDATE`;
  if (!plan) throw planNotFound();
  return plan;
}

async function lockModule(tx, code, { share = false } = {}) {
  const [module] = share
    ? await tx.$queryRaw`SELECT "id", "code", "name", "description", "isActive" FROM "Module" WHERE "code" = ${code} FOR SHARE`
    : await tx.$queryRaw`SELECT "id", "code", "name", "description", "isActive" FROM "Module" WHERE "code" = ${code} FOR NO KEY UPDATE`;
  if (!module) throw moduleNotFound();
  return module;
}

// ---- small views ------------------------------------------------------------------------------------------------------------------------------
const userRef = (user) => (user ? { id: user.id, name: user.name } : null);
const USER_REF = { select: { id: true, name: true } };

// The DATABASE's clock, as a UTC Date: the time of an assignment, an activation, a status change (the same clock as the revocation of an exception).
async function databaseNow(tx) {
  const [{ now }] = await tx.$queryRaw`SELECT (now() AT TIME ZONE 'UTC') AS "now"`;
  return now;
}

// The database's own refusals of the two rules that the services check first and that PostgreSQL repeats for every writer. When one of them still arrives (a race that the
// locks did not cover, or a writer that skipped the check) it is the same clean 409, never the database's text. Only MATCHED here, never copied.
function mapDatabaseRefusal(err) {
  const text = `${err?.message ?? ""} ${err?.meta?.message ?? ""}`;
  if (/The module cannot be activated/.test(text) || /OrganizationModule_activation_requires_entitlement/.test(text)) {
    return new AppError(409, "MODULE_NOT_ENTITLED", "The organization is not entitled to this module");
  }
  if (/subscription plan that is not active cannot be assigned/.test(text) || /OrganizationSubscription_plan_must_be_active/.test(text)) {
    return new AppError(409, "PLAN_INACTIVE", "An inactive subscription plan cannot be assigned");
  }
  return null;
}

// Runs a transaction; a refusal of the database that has a clean answer becomes that answer.
async function inTransaction(prisma, work, options) {
  try {
    return await prisma.$transaction(work, options);
  } catch (err) {
    throw mapDatabaseRefusal(err) ?? err;
  }
}

// The audit trail rows of one entity of one Organization (the history of a subscription, of a module's activation), newest first, with the actor.
const HISTORY_SELECT = { id: true, action: true, before: true, after: true, reason: true, createdAt: true, actor: USER_REF };
const historyRow = (row) => ({ id: row.id, action: row.action, actor: userRef(row.actor), before: row.before, after: row.after, reason: row.reason, createdAt: row.createdAt });

module.exports = {
  Prisma,
  platformOnly,
  organizationNotFound,
  moduleNotFound,
  planNotFound,
  lockOrganization,
  lockOrganizationsOfPlan,
  lockOrganizationsOfModule,
  lockPlan,
  lockModule,
  userRef,
  USER_REF,
  databaseNow,
  mapDatabaseRefusal,
  inTransaction,
  HISTORY_SELECT,
  historyRow,
};
