const prisma = require("../../config/db");
const AppError = require("../../utils/AppError");
const audit = require("../../utils/audit");
const { hashPassword } = require("../../utils/password");
const { toPrisma, buildMeta } = require("../../utils/pagination");
const { invalidateTreeCache } = require("../org-units/org-units.service");

// The Organizations are managed by a SUPER_ADMIN, and by nobody else (the router says so; these functions are never reached otherwise).
// Organizations are deactivated, never deleted. What a deactivation DOES: the people of the Organization can no longer authenticate (their
// tokens stop working at once and every session ends - middlewares/authenticate.js, auth.service.js), and nothing of theirs is touched:
// users, units, attendance and audit rows stay exactly as they are. Re-activating brings the people back (they log in again).
const ORGANIZATION_SELECT = { id: true, name: true, isActive: true, createdAt: true, updatedAt: true };
const ADMIN_SELECT = { id: true, name: true, email: true, role: true, isActive: true, orgUnitId: true, mustChangePassword: true, createdAt: true, updatedAt: true };

// One transaction: the Organization, its first unit, its first ADMIN, and their audit rows. The database refuses an Organization without a
// unit at commit, and this is what keeps it from ever being without an administrator either (the ADMIN password is temporary).
async function createOrganization(actor, { name, unitName, admin }) {
  const passwordHash = await hashPassword(admin.password); // slow: before the transaction

  const created = await prisma.$transaction(async (tx) => {
    const organization = await tx.organization.create({ data: { name }, select: ORGANIZATION_SELECT });
    const unit = await tx.orgUnit.create({ data: { name: unitName, organizationId: organization.id }, select: { id: true, name: true } });
    // duplicate e-mail -> Prisma P2002 -> 409 in errorHandler; nothing of the above survives it
    const account = await tx.user.create({
      data: { name: admin.name, email: admin.email, passwordHash, role: "ADMIN", organizationId: organization.id, mustChangePassword: true },
      select: ADMIN_SELECT,
    });
    await audit.record(tx, { action: "ORGANIZATION_CREATED", entity: "Organization", entityId: organization.id, organizationId: organization.id, after: organization });
    await audit.record(tx, { action: "ORG_UNIT_CREATED", entity: "OrgUnit", entityId: unit.id, organizationId: organization.id, after: unit });
    await audit.record(tx, { action: "USER_CREATED", entity: "User", entityId: account.id, organizationId: organization.id, subjectUserId: account.id, after: account });
    return { ...organization, unit, admin: account };
  });
  invalidateTreeCache(); // a SUPER_ADMIN's tree of "all Organizations" must show it
  return created;
}

async function listOrganizations(query) {
  const where = {
    ...(query.isActive !== undefined ? { isActive: query.isActive } : {}),
    ...(query.search ? { name: { contains: query.search, mode: "insensitive" } } : {}),
  };
  const [data, total] = await Promise.all([
    prisma.organization.findMany({ where, select: ORGANIZATION_SELECT, orderBy: { createdAt: "desc" }, ...toPrisma(query) }),
    prisma.organization.count({ where }),
  ]);
  return { data, meta: buildMeta(query, total) };
}

async function getOrganization(id) {
  const organization = await prisma.organization.findUnique({ where: { id }, select: ORGANIZATION_SELECT });
  if (!organization) throw new AppError(404, "NOT_FOUND", "Organization not found");
  return organization;
}

// Rename, deactivate, re-activate. Re-activation needs an ACTIVE unit: PostgreSQL refuses it otherwise (deferred constraint trigger
// "Organization_requires_unit_active", also under concurrency); this is the clear answer.
async function updateOrganization(actor, id, data) {
  return prisma.$transaction(async (tx) => {
    // One change of an Organization at a time: the row is locked BEFORE it is read, so of several identical requests at the same moment only the first changes
    // anything (and is audited, and revokes the tokens once) - the others read the committed result and are the no-op "deactivating twice" always was.
    await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id" = ${id} FOR NO KEY UPDATE`;
    const before = await tx.organization.findUnique({ where: { id }, select: ORGANIZATION_SELECT });
    if (!before) throw new AppError(404, "NOT_FOUND", "Organization not found");

    const renames = data.name !== undefined && data.name !== before.name;
    const activates = data.isActive === true && !before.isActive;
    const deactivates = data.isActive === false && before.isActive;
    if (!renames && !activates && !deactivates) return before; // nothing to change: nothing written, nothing audited

    if (activates && (await tx.orgUnit.count({ where: { organizationId: id, isActive: true } })) === 0) {
      throw new AppError(409, "ORGANIZATION_HAS_NO_ACTIVE_UNIT", "An organization can only be re-activated while it has an active organizational unit");
    }

    const after = await tx.organization.update({
      where: { id },
      data: { ...(renames ? { name: data.name } : {}), ...(activates || deactivates ? { isActive: data.isActive } : {}) },
      select: ORGANIZATION_SELECT,
    });
    // Every session of the Organization ends with its deactivation: the version of each token is raised (one statement).
    if (deactivates) await tx.user.updateMany({ where: { organizationId: id }, data: { tokenVersion: { increment: 1 } } });

    const base = { entity: "Organization", entityId: id, organizationId: id, before };
    if (renames) await audit.record(tx, { ...base, action: "ORGANIZATION_RENAMED", after });
    if (activates) await audit.record(tx, { ...base, action: "ORGANIZATION_ACTIVATED", after });
    if (deactivates) await audit.record(tx, { ...base, action: "ORGANIZATION_DEACTIVATED", after: { ...after, sessionsRevoked: true } });
    return after;
  });
}

// "Delete" = deactivate, as for users and units. The Organization is never removed.
function deactivateOrganization(actor, id) {
  return updateOrganization(actor, id, { isActive: false });
}

module.exports = { createOrganization, listOrganizations, getOrganization, updateOrganization, deactivateOrganization };
