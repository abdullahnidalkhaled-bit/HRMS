const prisma = require("../../config/db");
const AppError = require("../../utils/AppError");
const audit = require("../../utils/audit");
const permissions = require("../../utils/permissions");
const { isModuleEffective } = require("../../utils/modules");

// SUBSCRIPTION PLANS AND OPTIONAL MODULES. Three SEPARATE facts decide whether an Organization can use an optional module (prisma/schema.prisma):
//   1. ENTITLEMENT  the Organization's plan includes the module (PlanModule), or an explicit exception grants it (OrganizationModuleException);
//   2. ACTIVATION   a SUPER_ADMIN has activated the module for the Organization (OrganizationModule.isEnabled);
//   3. the module is AVAILABLE only when both hold: the SQL function "organization_module_effective" is the one definition (utils/modules.js).
// Assigning a plan activates nothing; an exception entitles but never activates; taking a module out of a plan (moving the Organization to another plan, or revoking an
// exception) makes it unavailable AT ONCE while its activation is KEPT, so it returns by itself when the entitlement does. No expiry, no renewal. Nothing is ever deleted.
// Only a SUPER_ADMIN reaches any of this (the routers say so; assertPlatformAdmin says it again for a caller that gets past them), and every change is audited in the
// transaction that makes it. A change that changes nothing writes nothing and audits nothing.

// A refusal here is a decision of the policy, so it is audited like the others (utils/audit.js, guarded).
const platformOnly = (actor, denied) => audit.guarded(actor, denied, () => permissions.assertPlatformAdmin(actor));

const organizationNotFound = () => new AppError(404, "NOT_FOUND", "Organization not found");
const moduleNotFound = () => new AppError(404, "NOT_FOUND", "Module not found");

// One change of one Organization's subscription state at a time: its row is locked BEFORE anything is read (FOR NO KEY UPDATE: it does not block the foreign keys that point at
// the Organization), so concurrent changes of the same Organization serialise and each one sees the committed result of the one before it.
async function lockOrganization(tx, id) {
  const rows = await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id" = ${id} FOR NO KEY UPDATE`;
  if (rows.length === 0) throw organizationNotFound();
}

async function loadModule(db, code) {
  const found = await db.module.findUnique({ where: { code }, select: { id: true, code: true, name: true } });
  if (!found) throw moduleNotFound();
  return found;
}

const planView = (plan) => ({
  id: plan.id,
  code: plan.code,
  name: plan.name,
  description: plan.description,
  moduleCodes: plan.modules.map((entry) => entry.module.code).sort(),
  createdAt: plan.createdAt,
});
const PLAN_INCLUDE = { modules: { select: { module: { select: { code: true } } } } };

// What an Organization's modules look like: for every optional module, whether the plan entitles it, the active exception (if any), whether it is activated and - the
// verdict of the database - whether it is available.
async function describeModules(db, organizationId) {
  const [modules, subscription, enabled, exceptions] = await Promise.all([
    db.module.findMany({ orderBy: { code: "asc" }, select: { id: true, code: true, name: true } }),
    db.organizationSubscription.findUnique({ where: { organizationId }, select: { plan: { select: { modules: { select: { moduleId: true } } } } } }),
    db.organizationModule.findMany({ where: { organizationId }, select: { moduleId: true, isEnabled: true } }),
    db.organizationModuleException.findMany({ where: { organizationId, revokedAt: null }, select: { id: true, moduleId: true, reason: true, createdAt: true } }),
  ]);
  const inPlan = new Set(subscription?.plan?.modules.map((entry) => entry.moduleId) ?? []);
  const enabledIds = new Set(enabled.filter((entry) => entry.isEnabled).map((entry) => entry.moduleId));
  const exceptionOf = new Map(exceptions.map((exception) => [exception.moduleId, exception]));

  return Promise.all(
    modules.map(async (module) => {
      const exception = exceptionOf.get(module.id);
      return {
        code: module.code,
        name: module.name,
        entitledByPlan: inPlan.has(module.id),
        activeException: exception ? { id: exception.id, reason: exception.reason, createdAt: exception.createdAt } : null,
        entitled: inPlan.has(module.id) || Boolean(exception),
        enabled: enabledIds.has(module.id),
        effective: await isModuleEffective(db, organizationId, module.code),
      };
    }),
  );
}

async function describeSubscription(db, organizationId) {
  const subscription = await db.organizationSubscription.findUnique({
    where: { organizationId },
    select: { plan: { include: PLAN_INCLUDE } },
  });
  return {
    plan: subscription?.plan ? planView(subscription.plan) : null,
    modules: await describeModules(db, organizationId),
  };
}

// ---- plans ------------------------------------------------------------------------------------------------------------------------------------
async function listPlans(actor) {
  await platformOnly(actor, { action: "SUBSCRIPTION_PLAN_LIST_DENIED", entity: "SubscriptionPlan", entityId: actor.id });
  const plans = await prisma.subscriptionPlan.findMany({ orderBy: { code: "asc" }, include: PLAN_INCLUDE });
  return { data: plans.map(planView) };
}

// A plan and the modules it includes, in ONE transaction. A plan never changes afterwards (the application role can only SELECT and INSERT here), so what an Organization is
// entitled to changes only by moving it to another plan, which is audited.
async function createPlan(actor, { code, name, description, moduleCodes }) {
  await platformOnly(actor, { action: "SUBSCRIPTION_PLAN_CREATE_DENIED", entity: "SubscriptionPlan", entityId: actor.id });
  const wanted = [...new Set(moduleCodes)];
  try {
    return await prisma.$transaction(async (tx) => {
      const modules = await tx.module.findMany({ where: { code: { in: wanted } }, select: { id: true, code: true } });
      if (modules.length !== wanted.length) {
        const known = new Set(modules.map((module) => module.code));
        throw new AppError(400, "INVALID_MODULE", "A module of the plan does not exist", { unknown: wanted.filter((moduleCode) => !known.has(moduleCode)) });
      }
      const plan = await tx.subscriptionPlan.create({
        data: { code, name, description: description ?? null, modules: { create: modules.map((module) => ({ moduleId: module.id })) } },
        include: PLAN_INCLUDE,
      });
      const view = planView(plan);
      await audit.record(tx, {
        action: "SUBSCRIPTION_PLAN_CREATED",
        entity: "SubscriptionPlan",
        entityId: plan.id,
        organizationId: null, // a plan belongs to no Organization
        after: { code: view.code, name: view.name, moduleCodes: view.moduleCodes },
      });
      return view;
    });
  } catch (err) {
    if (err?.code === "P2002") throw new AppError(409, "PLAN_CODE_EXISTS", "A subscription plan with this code already exists");
    throw err;
  }
}

// ---- the subscription of one Organization -----------------------------------------------------------------------------------------------------
async function getSubscription(actor, organizationId) {
  await platformOnly(actor, { action: "SUBSCRIPTION_READ_DENIED", entity: "OrganizationSubscription", entityId: actor.id });
  if (!(await prisma.organization.findUnique({ where: { id: organizationId }, select: { id: true } }))) throw organizationNotFound();
  return describeSubscription(prisma, organizationId);
}

// Assign a plan, change it, or take it away (planId null). Assigning a plan ACTIVATES NOTHING: an Organization on a plan that includes ATTENDANCE still needs a SUPER_ADMIN to
// activate the module. Moving to a plan without a module makes it unavailable at once and keeps its activation.
async function setSubscription(actor, organizationId, { planId }) {
  await platformOnly(actor, { action: "SUBSCRIPTION_CHANGE_DENIED", entity: "OrganizationSubscription", entityId: actor.id });
  return prisma.$transaction(async (tx) => {
    await lockOrganization(tx, organizationId);
    const plan = planId ? await tx.subscriptionPlan.findUnique({ where: { id: planId }, select: { id: true, code: true } }) : null;
    if (planId && !plan) throw new AppError(404, "NOT_FOUND", "Subscription plan not found");

    const current = await tx.organizationSubscription.findUnique({
      where: { organizationId },
      select: { id: true, planId: true, plan: { select: { code: true } } },
    });
    if ((current?.planId ?? null) === (plan?.id ?? null)) return describeSubscription(tx, organizationId); // nothing changes: nothing is written, nothing is audited

    const row = current
      ? await tx.organizationSubscription.update({ where: { id: current.id }, data: { planId: plan?.id ?? null }, select: { id: true } })
      : await tx.organizationSubscription.create({ data: { organizationId, planId: plan?.id ?? null }, select: { id: true } });
    await audit.record(tx, {
      action: current?.planId ? "ORGANIZATION_SUBSCRIPTION_CHANGED" : "ORGANIZATION_SUBSCRIPTION_ASSIGNED",
      entity: "OrganizationSubscription",
      entityId: row.id,
      organizationId,
      before: { planCode: current?.plan?.code ?? null },
      after: { planCode: plan?.code ?? null },
    });
    return describeSubscription(tx, organizationId);
  });
}

// ---- the modules of one Organization ----------------------------------------------------------------------------------------------------------
async function listModules(actor, organizationId) {
  await platformOnly(actor, { action: "ORGANIZATION_MODULES_READ_DENIED", entity: "OrganizationModule", entityId: actor.id });
  if (!(await prisma.organization.findUnique({ where: { id: organizationId }, select: { id: true } }))) throw organizationNotFound();
  return { data: await describeModules(prisma, organizationId) };
}

// Activate or deactivate ONE module of ONE Organization: only a SUPER_ADMIN, and nothing else does it. Lock order: the Organization's row, then the activation row.
async function setModuleEnabled(actor, organizationId, code, { isEnabled }) {
  await platformOnly(actor, { action: "ORGANIZATION_MODULE_CHANGE_DENIED", entity: "OrganizationModule", entityId: actor.id });
  return prisma.$transaction(async (tx) => {
    await lockOrganization(tx, organizationId);
    const module = await loadModule(tx, code);
    await tx.$queryRaw`SELECT "id" FROM "OrganizationModule" WHERE "organizationId" = ${organizationId} AND "moduleId" = ${module.id} FOR NO KEY UPDATE`;
    const current = await tx.organizationModule.findUnique({
      where: { organizationId_moduleId: { organizationId, moduleId: module.id } },
      select: { id: true, isEnabled: true },
    });

    // No row is "not activated": switching OFF what was never switched on is no change, and writes no row.
    if ((current?.isEnabled ?? false) !== isEnabled) {
      const row = current
        ? await tx.organizationModule.update({ where: { id: current.id }, data: { isEnabled }, select: { id: true } })
        : await tx.organizationModule.create({ data: { organizationId, moduleId: module.id, isEnabled }, select: { id: true } });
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

// An exception: the Organization is ENTITLED to the module although its plan does not include it. It activates nothing. At most one is active per Organization and module
// (the partial unique index "OrganizationModuleException_one_active" is the last guard; the check below is the clear answer).
async function grantException(actor, organizationId, code, { reason }) {
  await platformOnly(actor, { action: "MODULE_EXCEPTION_GRANT_DENIED", entity: "OrganizationModuleException", entityId: actor.id });
  try {
    return await prisma.$transaction(async (tx) => {
      await lockOrganization(tx, organizationId);
      const module = await loadModule(tx, code);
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
  return prisma.$transaction(async (tx) => {
    await lockOrganization(tx, organizationId);
    const module = await loadModule(tx, code);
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

module.exports = { listPlans, createPlan, getSubscription, setSubscription, listModules, setModuleEnabled, grantException, revokeException };
