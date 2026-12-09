const prisma = require("../config/db");

// PHASE 1 TRANSITIONAL RULE. The database model has Organizations since Phase 1, but nothing in the API can create a second one
// before Phase 2: an installation has exactly ONE Organization (the default one that the migration or the seed creates). Code that
// has to give a new row an Organization, and cannot take it from a parent unit or a unit the row already belongs to, takes that
// one. Phase 2 replaces this with the Organization of the acting user; delete this file's resolver then.
const DEFAULT_ORGANIZATION_NAME = "Default Organization";
// Every Organization must contain a unit (a database rule), so creating one always creates its first unit as well.
const DEFAULT_UNIT_NAME = "Main Unit";

// `db` is the Prisma client or a transaction client, so the lookup can be part of a transaction.
async function getInstallationOrganizationId(db = prisma) {
  const organizations = await db.organization.findMany({ select: { id: true }, take: 2 });
  if (organizations.length !== 1) {
    // Not a client error: the installation is in a state this phase does not support. Logged as an unexpected error (500).
    throw new Error(`expected exactly one Organization in this installation, found ${organizations.length === 0 ? "none" : "several"}`);
  }
  return organizations[0].id;
}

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

module.exports = { DEFAULT_ORGANIZATION_NAME, DEFAULT_UNIT_NAME, getInstallationOrganizationId, ensureInstallationOrganization };
