const prisma = require("../config/db");

// FOR THE SEED ONLY. The Organization of an operation is the Organization of the caller (utils/permissions.js, organizationScope), and
// a SUPER_ADMIN creates further Organizations (POST /api/organizations); the Phase 1 rule "an installation has exactly one" is gone
// from the API. What stays is the first-run seed of a legacy single-Organization installation (prisma/seed.js).
const DEFAULT_ORGANIZATION_NAME = "Default Organization";
// Every Organization must contain a unit (a database rule), so creating one always creates its first unit as well.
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
    return organization.id;
  });
}

module.exports = { DEFAULT_ORGANIZATION_NAME, DEFAULT_UNIT_NAME, ensureInstallationOrganization };
