const prisma = require("../config/db");

// FOR THE SEED ONLY. The Organization of an operation is the Organization of the caller (utils/permissions.js, organizationScope), and
// a SUPER_ADMIN creates further Organizations (POST /api/organizations, which are born IN SETUP and without a unit: their ADMIN creates the
// first one); the Phase 1 rule "an installation has exactly one" is gone from the API. What stays is the first-run seed of a legacy
// single-Organization installation (prisma/seed.js), which is born OPERATIONAL, with its unit.
const DEFAULT_ORGANIZATION_NAME = "Default Organization";
// An OPERATIONAL Organization (setupCompletedAt, which the database sets to "now" when a writer does not mention it) must contain a unit (a database rule),
// so the seed creates the first unit together with it.
const DEFAULT_UNIT_NAME = "Main Unit";

// For the seed: the installation's Organization, created together with its first unit (one transaction, as the database
// requires) when there is none yet. Several Organizations are refused: the seed must not pick one.
async function ensureInstallationOrganization(client = prisma) {
  const existing = await client.organization.findMany({ select: { id: true }, take: 2 });
  if (existing.length === 1) return existing[0].id;
  if (existing.length > 1) throw new Error("several Organizations exist: the seed cannot choose one");

  return client.$transaction(async (tx) => {
    const organization = await tx.organization.create({ data: { name: DEFAULT_ORGANIZATION_NAME }, select: { id: true } });
    await tx.orgUnit.create({ data: { name: DEFAULT_UNIT_NAME, organizationId: organization.id } });
    // Like every Organization that existed before subscriptions: the plan LEGACY_FULL, with its optional modules ACTIVATED (a SUPER_ADMIN decides this for the
    // Organizations created through the API; the seed is the first-run installation, which has to work out of the box).
    const plan = await tx.subscriptionPlan.findUnique({ where: { code: "LEGACY_FULL" }, select: { id: true } });
    if (plan) {
      await tx.organizationSubscription.create({ data: { organizationId: organization.id, planId: plan.id } });
      // Only what the plan ENTITLES the Organization to (the database refuses the activation of anything else: trigger OrganizationModule_activation_requires_entitlement, so
      // a catalog that gains another module must not break the first-run install).
      const entitledModules = await tx.module.findMany({
        where: { isActive: true, planModules: { some: { planId: plan.id, isActive: true } } },
        select: { id: true },
      });
      for (const module of entitledModules) {
        await tx.organizationModule.create({ data: { organizationId: organization.id, moduleId: module.id, isEnabled: true, activatedAt: new Date() } });
      }
    }
    return organization.id;
  });
}

module.exports = { DEFAULT_ORGANIZATION_NAME, DEFAULT_UNIT_NAME, ensureInstallationOrganization };
