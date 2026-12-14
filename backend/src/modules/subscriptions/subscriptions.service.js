const prisma = require("../../config/db");
const AppError = require("../../utils/AppError");
const audit = require("../../utils/audit");
const permissions = require("../../utils/permissions");
const { moduleStates, isModuleEntitled } = require("../../utils/modules");
const { toPrisma, buildMeta } = require("../../utils/pagination");
const catalog = require("./catalog.service");
const {
  platformOnly,
  organizationNotFound,
  moduleNotFound,
  lockOrganization,
  lockPlan,
  lockModule,
  userRef,
  USER_REF,
  databaseNow,
  inTransaction,
  HISTORY_SELECT,
  historyRow,
} = require("./subscriptions.shared");

// SUBSCRIPTIONS AND MODULES OF ONE ORGANIZATION. Three SEPARATE facts decide whether an Organization can use an OPTIONAL module (prisma/schema.prisma):
//   1. ENTITLEMENT  the Organization's ACTIVE subscription has a plan that includes the module (an active PlanModule), or an explicit exception grants it, and the Organization and
//                   the module are active;
//   2. ACTIVATION   a SUPER_ADMIN has activated the module for the Organization (OrganizationModule.isEnabled) - possible only while it is entitled;
//   3. the module is AVAILABLE only when both hold. "organization_module_entitled" and "organization_module_effective" in PostgreSQL are the ONE definition (utils/modules.js): this
//      file reports their verdicts and the FACTS next to them (the plan includes it, an exception exists), and never computes a verdict itself.
// Assigning a plan activates nothing; an exception entitles but never activates; losing the entitlement (another plan, a suspension, a revoked exception, a withdrawn module) makes a
// module unavailable AT ONCE while its activation is KEPT, so it returns by itself when the entitlement does. No expiry, no renewal, no billing. Nothing is ever deleted.
// Only a SUPER_ADMIN changes any of it (the routers say so; assertPlatformAdmin says it again for a caller that gets past them); an ADMIN reads what is permitted about their own
// Organization (getOwnSubscription). Every change is audited in the transaction that makes it. A change that changes nothing writes nothing and audits nothing.

const noSubscription = () => new AppError(404, "NOT_FOUND", "This organization has no subscription");

// ---- the views -----------------------------------------------------------------------------------------------------------------------------------
const planBrief = (plan) => ({
  id: plan.id,
  code: plan.code,
  name: plan.name,
  isActive: plan.isActive,
  moduleCodes: plan.modules.map((entry) => entry.module.code).sort(),
});

// What an Organization's modules look like, for every module of the catalog: the verdicts of the database (entitled, effective) and the facts next to them.
async function describeModules(db, organizationId) {
  const [states, subscription, exceptions] = await Promise.all([
    moduleStates(db, organizationId),
    db.organizationSubscription.findUnique({
      where: { organizationId },
      select: { plan: { select: { modules: { where: { isActive: true }, select: { module: { select: { code: true } } } } } } },
    }),
    db.organizationModuleException.findMany({
      where: { organizationId, revokedAt: null },
      select: { id: true, reason: true, createdAt: true, module: { select: { code: true } }, grantedBy: USER_REF },
    }),
  ]);
  const planIncludes = new Set(subscription?.plan?.modules.map((entry) => entry.module.code) ?? []);
  const exceptionOf = new Map(exceptions.map((exception) => [exception.module.code, exception]));
  return states.map((state) => {
    const exception = exceptionOf.get(state.code);
    return {
      code: state.code,
      name: state.name,
      catalogActive: state.catalogActive,
      planIncludes: planIncludes.has(state.code),
      activeException: exception ? { id: exception.id, reason: exception.reason, createdAt: exception.createdAt, grantedBy: userRef(exception.grantedBy) } : null,
      entitled: state.entitled === true,
      enabled: state.enabled === true,
      activatedAt: state.activatedAt,
      effective: state.effective === true,
    };
  });
}

const SUBSCRIPTION_SELECT = {
  id: true,
  status: true,
  assignedAt: true,
  statusChangedAt: true,
  assignedBy: USER_REF,
  statusChangedBy: USER_REF,
  plan: { select: { id: true, code: true, name: true, isActive: true, modules: { where: { isActive: true }, select: { module: { select: { code: true } } } } } },
};

async function describeSubscription(db, organizationId) {
  const subscription = await db.organizationSubscription.findUnique({ where: { organizationId }, select: SUBSCRIPTION_SELECT });
  return {
    plan: subscription?.plan ? planBrief(subscription.plan) : null,
    status: subscription?.status ?? null, // null = the Organization has no subscription at all
    assignedAt: subscription?.assignedAt ?? null,
    assignedBy: userRef(subscription?.assignedBy),
    statusChangedAt: subscription?.statusChangedAt ?? null,
    statusChangedBy: userRef(subscription?.statusChangedBy),
    modules: await describeModules(db, organizationId),
  };
}

const subscriptionAudit = (subscription) => ({ planCode: subscription?.plan?.code ?? null, status: subscription?.status ?? null });

async function assertOrganizationExists(organizationId) {
  if (!(await prisma.organization.findUnique({ where: { id: organizationId }, select: { id: true } }))) throw organizationNotFound();
}

// ---- the subscription of one Organization -----------------------------------------------------------------------------------------------------
async function getSubscription(actor, organizationId) {
  await platformOnly(actor, { action: "SUBSCRIPTION_READ_DENIED", entity: "OrganizationSubscription", entityId: actor.id });
  await assertOrganizationExists(organizationId);
  return describeSubscription(prisma, organizationId);
}

// Assign a plan, change it, or take it away (planId null). Assigning a plan ACTIVATES NOTHING: an Organization on a plan that includes ATTENDANCE still needs a SUPER_ADMIN to
// activate the module. A plan that is not active cannot be assigned (409 PLAN_INACTIVE; PostgreSQL refuses it too); moving to a plan without a module makes it unavailable at once
// and keeps its activation. The status of the subscription is not touched by a change of plan. Lock order: the Organization, then the plan (FOR SHARE: it must stay as it is).
async function setSubscription(actor, organizationId, { planId }) {
  await platformOnly(actor, { action: "SUBSCRIPTION_CHANGE_DENIED", entity: "OrganizationSubscription", entityId: actor.id });
  return inTransaction(prisma, async (tx) => {
    await lockOrganization(tx, organizationId);
    const plan = planId ? await lockPlan(tx, planId, { share: true }) : null;

    const current = await tx.organizationSubscription.findUnique({ where: { organizationId }, select: SUBSCRIPTION_SELECT });
    if ((current?.plan?.id ?? null) === (plan?.id ?? null)) return describeSubscription(tx, organizationId); // nothing changes: nothing is written, nothing is audited
    if (plan && !plan.isActive) throw new AppError(409, "PLAN_INACTIVE", "An inactive subscription plan cannot be assigned");

    const now = await databaseNow(tx);
    const data = { planId: plan?.id ?? null, assignedAt: now, assignedById: actor.id };
    const row = current
      ? await tx.organizationSubscription.update({ where: { id: current.id }, data, select: { id: true } })
      : await tx.organizationSubscription.create({ data: { organizationId, ...data }, select: { id: true } });
    const action = !plan ? "ORGANIZATION_SUBSCRIPTION_REMOVED" : current?.plan ? "ORGANIZATION_SUBSCRIPTION_CHANGED" : "ORGANIZATION_SUBSCRIPTION_ASSIGNED";
    await audit.record(tx, {
      action,
      entity: "OrganizationSubscription",
      entityId: row.id,
      organizationId,
      before: subscriptionAudit(current),
      after: { planCode: plan?.code ?? null, status: current?.status ?? "ACTIVE" },
    });
    return describeSubscription(tx, organizationId);
  });
}

// Suspend the subscription (every optional module becomes unavailable to the Organization at once: exceptions do not override it) or reactivate it. The subscription must exist (404).
async function setSubscriptionStatus(actor, organizationId, { status, reason }) {
  await platformOnly(actor, { action: "SUBSCRIPTION_STATUS_CHANGE_DENIED", entity: "OrganizationSubscription", entityId: actor.id });
  return inTransaction(prisma, async (tx) => {
    await lockOrganization(tx, organizationId);
    const current = await tx.organizationSubscription.findUnique({ where: { organizationId }, select: SUBSCRIPTION_SELECT });
    if (!current) throw noSubscription();
    if (current.status === status) return describeSubscription(tx, organizationId);

    await tx.organizationSubscription.update({
      where: { id: current.id },
      data: { status, statusChangedAt: await databaseNow(tx), statusChangedById: actor.id },
    });
    await audit.record(tx, {
      action: status === "SUSPENDED" ? "ORGANIZATION_SUBSCRIPTION_SUSPENDED" : "ORGANIZATION_SUBSCRIPTION_REACTIVATED",
      entity: "OrganizationSubscription",
      entityId: current.id,
      organizationId,
      before: subscriptionAudit(current),
      after: { planCode: current.plan?.code ?? null, status },
      reason,
    });
    return describeSubscription(tx, organizationId);
  });
}

// The history of the subscription IS the append-only audit trail: every assignment, change, removal and status change, with who, when, before, after and why. (No second table.)
async function getSubscriptionHistory(actor, organizationId, query) {
  await platformOnly(actor, { action: "SUBSCRIPTION_HISTORY_READ_DENIED", entity: "OrganizationSubscription", entityId: actor.id });
  await assertOrganizationExists(organizationId);
  const where = { organizationId, entity: "OrganizationSubscription" };
  const [rows, total] = await Promise.all([
    prisma.auditLog.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: HISTORY_SELECT, ...toPrisma(query) }),
    prisma.auditLog.count({ where }),
  ]);
  return { data: rows.map(historyRow), meta: buildMeta(query, total) };
}

// What an ADMIN may read about THEIR OWN Organization, and nothing more: the plan, its state and the availability of each module. The Organization is the one of the AUTHENTICATED
// user (never a parameter); no exception reasons, no names of whoever made a change, no other Organization's data.
async function getOwnSubscription(actor) {
  const { organizationId } = await audit.guarded(actor, { action: "OWN_SUBSCRIPTION_READ_DENIED", entity: "OrganizationSubscription", entityId: actor.id }, () =>
    permissions.assertCanReadOwnSubscription(actor),
  );
  const [subscription, states] = await Promise.all([
    prisma.organizationSubscription.findUnique({
      where: { organizationId },
      select: { status: true, assignedAt: true, plan: { select: { code: true, name: true, modules: { where: { isActive: true }, select: { module: { select: { code: true } } } } } } },
    }),
    moduleStates(prisma, organizationId),
  ]);
  return {
    plan: subscription?.plan ? { code: subscription.plan.code, name: subscription.plan.name, moduleCodes: subscription.plan.modules.map((entry) => entry.module.code).sort() } : null,
    status: subscription?.status ?? null,
    assignedAt: subscription?.assignedAt ?? null,
    modules: states.map((state) => ({ code: state.code, name: state.name, entitled: state.entitled === true, enabled: state.enabled === true, effective: state.effective === true })),
  };
}

// ---- the modules of one Organization ----------------------------------------------------------------------------------------------------------
async function listModules(actor, organizationId) {
  await platformOnly(actor, { action: "ORGANIZATION_MODULES_READ_DENIED", entity: "OrganizationModule", entityId: actor.id });
  await assertOrganizationExists(organizationId);
  return { data: await describeModules(prisma, organizationId) };
}

// Why an activation is refused: the verdict is the database's (it said "not entitled"); the specific code only reads the FACTS that explain it, in a fixed order.
async function explainRefusal(tx, organizationId, organization, module) {
  if (!organization.isActive) return new AppError(409, "ORGANIZATION_INACTIVE", "The organization is not active");
  if (!module.isActive) return new AppError(409, "MODULE_INACTIVE", "This module is not offered");
  const subscription = await tx.organizationSubscription.findUnique({ where: { organizationId }, select: { status: true, planId: true } });
  if (!subscription || !subscription.planId) return new AppError(409, "SUBSCRIPTION_REQUIRED", "The organization has no subscription plan");
  if (subscription.status !== "ACTIVE") return new AppError(409, "SUBSCRIPTION_SUSPENDED", "The organization's subscription is suspended");
  return new AppError(409, "MODULE_NOT_ENTITLED", "The organization is not entitled to this module");
}

// Activate or deactivate ONE module of ONE Organization: only a SUPER_ADMIN, and nothing else does it. ACTIVATING needs the organization's entitlement (the database says so; 409 with
// the reason) - nothing activates by itself, not a plan, not an exception. DEACTIVATING is always allowed, never deletes the row, and takes effect at once. Lock order: the
// Organization's row, the module row (FOR SHARE), then the activation row.
async function setModuleEnabled(actor, organizationId, code, { isEnabled }) {
  await platformOnly(actor, { action: "ORGANIZATION_MODULE_CHANGE_DENIED", entity: "OrganizationModule", entityId: actor.id });
  return inTransaction(prisma, async (tx) => {
    const organization = await lockOrganization(tx, organizationId);
    const module = await lockModule(tx, code, { share: true });
    await tx.$queryRaw`SELECT "id" FROM "OrganizationModule" WHERE "organizationId" = ${organizationId} AND "moduleId" = ${module.id} FOR NO KEY UPDATE`;
    const current = await tx.organizationModule.findUnique({
      where: { organizationId_moduleId: { organizationId, moduleId: module.id } },
      select: { id: true, isEnabled: true },
    });

    // No row is "not activated": switching OFF what was never switched on is no change, and writes no row.
    if ((current?.isEnabled ?? false) !== isEnabled) {
      if (isEnabled && !(await isModuleEntitled(tx, organizationId, code))) throw await explainRefusal(tx, organizationId, organization, module);
      const data = { isEnabled, changedById: actor.id, ...(isEnabled ? { activatedAt: await databaseNow(tx) } : {}) };
      const row = current
        ? await tx.organizationModule.update({ where: { id: current.id }, data, select: { id: true } })
        : await tx.organizationModule.create({ data: { organizationId, moduleId: module.id, ...data }, select: { id: true } });
      await audit.record(tx, {
        action: isEnabled ? "ORGANIZATION_MODULE_ENABLED" : "ORGANIZATION_MODULE_DISABLED",
        entity: "OrganizationModule",
        entityId: row.id,
        organizationId,
        before: { moduleCode: module.code, isEnabled: current?.isEnabled ?? false },
        after: { moduleCode: module.code, isEnabled },
      });
    }
    const [described] = (await describeModules(tx, organizationId)).filter((entry) => entry.code === module.code);
    return described;
  });
}

// The history of the activation of one module of one Organization: the audit rows about it (every activation and deactivation, with who and when), newest first.
async function getModuleHistory(actor, organizationId, code, query) {
  await platformOnly(actor, { action: "MODULE_HISTORY_READ_DENIED", entity: "OrganizationModule", entityId: actor.id });
  await assertOrganizationExists(organizationId);
  if (!(await prisma.module.findUnique({ where: { code }, select: { id: true } }))) throw moduleNotFound();
  const where = {
    organizationId,
    entity: "OrganizationModule",
    OR: [{ after: { path: ["moduleCode"], equals: code } }, { before: { path: ["moduleCode"], equals: code } }],
  };
  const [rows, total] = await Promise.all([
    prisma.auditLog.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: HISTORY_SELECT, ...toPrisma(query) }),
    prisma.auditLog.count({ where }),
  ]);
  return { data: rows.map(historyRow), meta: buildMeta(query, total) };
}

// ---- exceptions -----------------------------------------------------------------------------------------------------------------------------
// An exception: the Organization is ENTITLED to the module although its plan does not include it (while its subscription is active and has a plan). It activates nothing. At most
// one is active per Organization and module (the partial unique index "OrganizationModuleException_one_active" is the last guard; the check below is the clear answer).
async function grantException(actor, organizationId, code, { reason }) {
  await platformOnly(actor, { action: "MODULE_EXCEPTION_GRANT_DENIED", entity: "OrganizationModuleException", entityId: actor.id });
  try {
    return await inTransaction(prisma, async (tx) => {
      await lockOrganization(tx, organizationId);
      const module = await lockModule(tx, code, { share: true });
      if (!module.isActive) throw new AppError(409, "MODULE_INACTIVE", "This module is not offered");
      const existing = await tx.organizationModuleException.findFirst({ where: { organizationId, moduleId: module.id, revokedAt: null }, select: { id: true } });
      if (existing) throw new AppError(409, "MODULE_EXCEPTION_EXISTS", "This organization already has an active exception for this module");

      const exception = await tx.organizationModuleException.create({
        data: { organizationId, moduleId: module.id, reason, grantedById: actor.id },
        select: { id: true, reason: true, createdAt: true },
      });
      await audit.record(tx, {
        action: "MODULE_EXCEPTION_GRANTED",
        entity: "OrganizationModuleException",
        entityId: exception.id,
        organizationId,
        after: { moduleCode: module.code, reason },
        reason,
      });
      return { id: exception.id, moduleCode: module.code, reason: exception.reason, createdAt: exception.createdAt };
    });
  } catch (err) {
    if (err?.code === "P2002") throw new AppError(409, "MODULE_EXCEPTION_EXISTS", "This organization already has an active exception for this module");
    throw err;
  }
}

// Revoke the ACTIVE exception, once. The row stays (it is the record of the grant): its revokedAt, revokedById and revokeReason are set by one conditional statement - of two
// concurrent revocations one finds nothing to revoke - and PostgreSQL refuses to change it in any other way.
async function revokeException(actor, organizationId, code, { reason }) {
  await platformOnly(actor, { action: "MODULE_EXCEPTION_REVOKE_DENIED", entity: "OrganizationModuleException", entityId: actor.id });
  return inTransaction(prisma, async (tx) => {
    await lockOrganization(tx, organizationId);
    const module = await lockModule(tx, code, { share: true });
    const rows = await tx.$queryRaw`
      UPDATE "OrganizationModuleException"
         SET "revokedAt" = (now() AT TIME ZONE 'UTC'), "revokedById" = ${actor.id}, "revokeReason" = ${reason}
       WHERE "organizationId" = ${organizationId} AND "moduleId" = ${module.id} AND "revokedAt" IS NULL
      RETURNING "id", "reason", "createdAt", "revokedAt"`;
    if (rows.length === 0) throw new AppError(404, "NOT_FOUND", "This organization has no active exception for this module");
    const [exception] = rows;
    await audit.record(tx, {
      action: "MODULE_EXCEPTION_REVOKED",
      entity: "OrganizationModuleException",
      entityId: exception.id,
      organizationId,
      before: { moduleCode: module.code, reason: exception.reason },
      after: { moduleCode: module.code, reason: exception.reason, revokeReason: reason },
      reason,
    });
    return { id: exception.id, moduleCode: module.code, reason: exception.reason, createdAt: exception.createdAt, revokedAt: exception.revokedAt, revokeReason: reason };
  });
}

// The exceptions of one module of one Organization, the history included (default) or only the active one: who granted, why, when, and the revocation. Newest first.
async function listExceptions(actor, organizationId, code, query) {
  await platformOnly(actor, { action: "MODULE_EXCEPTIONS_READ_DENIED", entity: "OrganizationModuleException", entityId: actor.id });
  await assertOrganizationExists(organizationId);
  const module = await prisma.module.findUnique({ where: { code }, select: { id: true } });
  if (!module) throw moduleNotFound();
  const where = { organizationId, moduleId: module.id, ...(query.status === "active" ? { revokedAt: null } : {}) };
  const [rows, total] = await Promise.all([
    prisma.organizationModuleException.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true, reason: true, createdAt: true, revokedAt: true, revokeReason: true, grantedBy: USER_REF, revokedBy: USER_REF },
      ...toPrisma(query),
    }),
    prisma.organizationModuleException.count({ where }),
  ]);
  const data = rows.map((row) => ({
    id: row.id,
    moduleCode: code,
    reason: row.reason,
    grantedBy: userRef(row.grantedBy),
    createdAt: row.createdAt,
    revokedAt: row.revokedAt,
    revokedBy: userRef(row.revokedBy),
    revokeReason: row.revokeReason,
  }));
  return { data, meta: buildMeta(query, total) };
}

module.exports = {
  // the catalog and the plans (catalog.service.js)
  listCatalog: catalog.listCatalog,
  getCatalogModule: catalog.getCatalogModule,
  updateCatalogModule: catalog.updateCatalogModule,
  listPlans: catalog.listPlans,
  getPlan: catalog.getPlan,
  createPlan: catalog.createPlan,
  updatePlan: catalog.updatePlan,
  setPlanModule: catalog.setPlanModule,
  // the subscription and the modules of one Organization
  getSubscription,
  setSubscription,
  setSubscriptionStatus,
  getSubscriptionHistory,
  getOwnSubscription,
  listModules,
  setModuleEnabled,
  getModuleHistory,
  grantException,
  revokeException,
  listExceptions,
};
