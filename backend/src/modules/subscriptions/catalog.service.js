const prisma = require("../../config/db");
const AppError = require("../../utils/AppError");
const audit = require("../../utils/audit");
const { toPrisma, buildMeta } = require("../../utils/pagination");
const {
  platformOnly,
  moduleNotFound,
  planNotFound,
  lockOrganizationsOfModule,
  lockOrganizationsOfPlan,
  lockPlan,
  lockModule,
  inTransaction,
} = require("./subscriptions.shared");

// THE MODULE CATALOG AND THE SUBSCRIPTION PLANS: the platform's own data, not an Organization's (their audit rows belong to no Organization). Only a SUPER_ADMIN reaches any of it
// (the routers say so; assertPlatformAdmin says it again for a caller that gets past them). A plan describes ENTITLEMENTS: it activates nothing and does not by itself decide
// what an Organization may use - the SQL function "organization_module_effective" does, from the subscription, the entitlements, the activation and the exceptions. Nothing is ever
// deleted: a module, a plan and an entitlement are switched on and off, and every change is audited in the transaction that makes it. A change that changes nothing writes nothing.

// ---- views --------------------------------------------------------------------------------------------------------------------------------------
const moduleView = (module) => ({
  id: module.id,
  code: module.code,
  name: module.name,
  description: module.description,
  isActive: module.isActive,
  createdAt: module.createdAt,
  updatedAt: module.updatedAt,
});
const MODULE_SELECT = { id: true, code: true, name: true, description: true, isActive: true, createdAt: true, updatedAt: true };

// moduleCodes = the ACTIVE entitlements (what the plan includes); entitlements = every one, switched on or off.
const PLAN_SELECT = {
  id: true,
  code: true,
  name: true,
  description: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
  modules: { select: { isActive: true, module: { select: { code: true } } } },
};
function planView(plan) {
  const entitlements = plan.modules.map((entry) => ({ code: entry.module.code, isActive: entry.isActive })).sort((a, b) => a.code.localeCompare(b.code));
  return {
    id: plan.id,
    code: plan.code,
    name: plan.name,
    description: plan.description,
    isActive: plan.isActive,
    moduleCodes: entitlements.filter((entry) => entry.isActive).map((entry) => entry.code),
    entitlements,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
  };
}
const planAudit = (plan) => ({ code: plan.code, name: plan.name, description: plan.description, isActive: plan.isActive });
const moduleAudit = (module) => ({ code: module.code, name: module.name, description: module.description, isActive: module.isActive });

const changed = (before, after, field) => before[field] !== after[field];

// ---- the catalog ---------------------------------------------------------------------------------------------------------------------------------
async function listCatalog(actor) {
  await platformOnly(actor, { action: "MODULE_CATALOG_READ_DENIED", entity: "Module", entityId: actor.id });
  const modules = await prisma.module.findMany({ orderBy: { code: "asc" }, select: MODULE_SELECT });
  return { data: modules.map(moduleView) };
}

async function getCatalogModule(actor, code) {
  await platformOnly(actor, { action: "MODULE_CATALOG_READ_DENIED", entity: "Module", entityId: actor.id });
  const module = await prisma.module.findUnique({ where: { code }, select: MODULE_SELECT });
  if (!module) throw moduleNotFound();
  return moduleView(module);
}

// Rename, describe, offer or withdraw ONE module. Offering or withdrawing it changes what Organizations may use, so it locks - first, in ascending id order - the Organizations that
// have an activation, an exception or a plan for it (an operation of theirs that is in flight finishes first), and then the module row. A module that is withdrawn is available to
// nobody at once; their activations are KEPT and work again when it is offered again.
async function updateCatalogModule(actor, code, data) {
  await platformOnly(actor, { action: "MODULE_CATALOG_UPDATE_DENIED", entity: "Module", entityId: actor.id });
  return inTransaction(prisma, async (tx) => {
    const found = await tx.module.findUnique({ where: { code }, select: { id: true } });
    if (!found) throw moduleNotFound();
    if (data.isActive !== undefined) await lockOrganizationsOfModule(tx, found.id);
    await lockModule(tx, code); // re-read below, after the lock
    const before = await tx.module.findUnique({ where: { id: found.id }, select: MODULE_SELECT });

    const update = {};
    if (data.name !== undefined && data.name !== before.name) update.name = data.name;
    if (data.description !== undefined && data.description !== before.description) update.description = data.description;
    if (data.isActive !== undefined && data.isActive !== before.isActive) update.isActive = data.isActive;
    if (Object.keys(update).length === 0) return moduleView(before); // nothing changes: nothing is written, nothing is audited

    const after = await tx.module.update({ where: { id: before.id }, data: update, select: MODULE_SELECT });
    const base = { entity: "Module", entityId: after.id, organizationId: null, before: moduleAudit(before), after: moduleAudit(after) };
    if (update.name !== undefined || update.description !== undefined) await audit.record(tx, { ...base, action: "MODULE_UPDATED" });
    if (update.isActive !== undefined) await audit.record(tx, { ...base, action: update.isActive ? "MODULE_CATALOG_ACTIVATED" : "MODULE_CATALOG_DEACTIVATED" });
    return moduleView(after);
  });
}

// ---- plans ---------------------------------------------------------------------------------------------------------------------------------------
async function listPlans(actor, query = { page: 1, limit: 20 }) {
  await platformOnly(actor, { action: "SUBSCRIPTION_PLAN_LIST_DENIED", entity: "SubscriptionPlan", entityId: actor.id });
  const where = query.isActive === undefined ? {} : { isActive: query.isActive };
  const [plans, total] = await Promise.all([
    prisma.subscriptionPlan.findMany({ where, orderBy: { code: "asc" }, select: PLAN_SELECT, ...toPrisma(query) }),
    prisma.subscriptionPlan.count({ where }),
  ]);
  return { data: plans.map(planView), meta: buildMeta(query, total) };
}

async function getPlan(actor, id) {
  await platformOnly(actor, { action: "SUBSCRIPTION_PLAN_READ_DENIED", entity: "SubscriptionPlan", entityId: actor.id });
  const plan = await prisma.subscriptionPlan.findUnique({ where: { id }, select: PLAN_SELECT });
  if (!plan) throw planNotFound();
  return planView(plan);
}

// A plan and the modules it includes, in ONE transaction. The modules must exist (400 INVALID_MODULE) and be offered (409 MODULE_INACTIVE); they are held FOR SHARE while the plan
// is written, so a module cannot be withdrawn in between.
async function createPlan(actor, { code, name, description, moduleCodes }) {
  await platformOnly(actor, { action: "SUBSCRIPTION_PLAN_CREATE_DENIED", entity: "SubscriptionPlan", entityId: actor.id });
  const wanted = [...new Set(moduleCodes)].sort();
  try {
    return await inTransaction(prisma, async (tx) => {
      const modules = [];
      for (const moduleCode of wanted) {
        const [row] = await tx.$queryRaw`SELECT "id", "code", "isActive" FROM "Module" WHERE "code" = ${moduleCode} FOR SHARE`;
        if (row) modules.push(row);
      }
      if (modules.length !== wanted.length) {
        const known = new Set(modules.map((module) => module.code));
        throw new AppError(400, "INVALID_MODULE", "A module of the plan does not exist", { unknown: wanted.filter((moduleCode) => !known.has(moduleCode)) });
      }
      const inactive = modules.filter((module) => !module.isActive);
      if (inactive.length > 0) {
        throw new AppError(409, "MODULE_INACTIVE", "A module of the plan is not offered", { inactive: inactive.map((module) => module.code) });
      }
      const created = await tx.subscriptionPlan.create({
        data: { code, name, description: description ?? null, modules: { create: modules.map((module) => ({ moduleId: module.id })) } },
        select: PLAN_SELECT,
      });
      const view = planView(created);
      await audit.record(tx, {
        action: "SUBSCRIPTION_PLAN_CREATED",
        entity: "SubscriptionPlan",
        entityId: created.id,
        organizationId: null, // a plan belongs to no Organization
        after: { ...planAudit(created), moduleCodes: view.moduleCodes },
      });
      return view;
    });
  } catch (err) {
    if (err?.code === "P2002") throw new AppError(409, "PLAN_CODE_EXISTS", "A subscription plan with this code already exists");
    throw err;
  }
}

// Rename, describe, offer or withdraw a plan. A plan that is not active cannot be assigned any more (trigger "OrganizationSubscription_plan_must_be_active"); the organizations
// already on it keep what it entitles them to until they are moved, so this changes nothing an Organization may use: it locks the plan row only.
async function updatePlan(actor, id, data) {
  await platformOnly(actor, { action: "SUBSCRIPTION_PLAN_UPDATE_DENIED", entity: "SubscriptionPlan", entityId: actor.id });
  return inTransaction(prisma, async (tx) => {
    await lockPlan(tx, id);
    const before = await tx.subscriptionPlan.findUnique({ where: { id }, select: PLAN_SELECT });
    const update = {};
    if (data.name !== undefined && data.name !== before.name) update.name = data.name;
    if (data.description !== undefined && data.description !== before.description) update.description = data.description;
    if (data.isActive !== undefined && data.isActive !== before.isActive) update.isActive = data.isActive;
    if (Object.keys(update).length === 0) return planView(before);

    const after = await tx.subscriptionPlan.update({ where: { id }, data: update, select: PLAN_SELECT });
    const base = { entity: "SubscriptionPlan", entityId: id, organizationId: null, before: planAudit(before), after: planAudit(after) };
    if (changed(before, after, "name") || changed(before, after, "description")) await audit.record(tx, { ...base, action: "SUBSCRIPTION_PLAN_UPDATED" });
    if (changed(before, after, "isActive")) await audit.record(tx, { ...base, action: after.isActive ? "SUBSCRIPTION_PLAN_ACTIVATED" : "SUBSCRIPTION_PLAN_DEACTIVATED" });
    return planView(after);
  });
}

// Include a module in a plan, or take it out: ONE entitlement, switched on or off (the row is never deleted, so the pair stays unique and the history is the audit trail). It takes
// effect at once for EVERY organization on the plan, so the Organizations on it are locked first (ascending id), then the plan, then the module. Taking an entitlement away
// leaves the activations of those Organizations as they are; they are simply not available any more.
async function setPlanModule(actor, planId, code, { isIncluded }) {
  await platformOnly(actor, { action: "SUBSCRIPTION_PLAN_MODULE_CHANGE_DENIED", entity: "SubscriptionPlan", entityId: actor.id });
  return inTransaction(prisma, async (tx) => {
    const found = await tx.subscriptionPlan.findUnique({ where: { id: planId }, select: { id: true } });
    if (!found) throw planNotFound();
    await lockOrganizationsOfPlan(tx, planId);
    const plan = await lockPlan(tx, planId);
    const module = await lockModule(tx, code, { share: true });
    await tx.$queryRaw`SELECT "planId" FROM "PlanModule" WHERE "planId" = ${planId} AND "moduleId" = ${module.id} FOR NO KEY UPDATE`;
    const entry = await tx.planModule.findUnique({ where: { planId_moduleId: { planId, moduleId: module.id } }, select: { isActive: true } });

    if ((entry?.isActive ?? false) !== isIncluded) {
      if (isIncluded && !module.isActive) throw new AppError(409, "MODULE_INACTIVE", "This module is not offered, so a plan cannot include it");
      if (entry) await tx.planModule.update({ where: { planId_moduleId: { planId, moduleId: module.id } }, data: { isActive: isIncluded } });
      else await tx.planModule.create({ data: { planId, moduleId: module.id, isActive: true } });
      await audit.record(tx, {
        action: isIncluded ? "SUBSCRIPTION_PLAN_MODULE_ADDED" : "SUBSCRIPTION_PLAN_MODULE_REMOVED",
        entity: "SubscriptionPlan",
        entityId: planId,
        organizationId: null,
        before: { code: plan.code, moduleCode: module.code, isIncluded: entry?.isActive ?? false },
        after: { code: plan.code, moduleCode: module.code, isIncluded },
      });
    }
    return planView(await tx.subscriptionPlan.findUnique({ where: { id: planId }, select: PLAN_SELECT }));
  });
}

module.exports = { listCatalog, getCatalogModule, updateCatalogModule, listPlans, getPlan, createPlan, updatePlan, setPlanModule, PLAN_SELECT, planView };
