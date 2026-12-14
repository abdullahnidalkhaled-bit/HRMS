const { Prisma } = require("@prisma/client");
const prisma = require("../../config/db");
const { orgTreeCacheSeconds } = require("../../config/env");
const AppError = require("../../utils/AppError");
const audit = require("../../utils/audit");
const { getSubtreeIds, getSubtreeRows, getVisibleUnitIds } = require("../../utils/orgTree");
const permissions = require("../../utils/permissions");
const { toPrisma, buildMeta } = require("../../utils/pagination");

const UNIT_SELECT = {
  id: true,
  name: true,
  parentId: true,
  createdAt: true,
  updatedAt: true,
};

// ---- locking (DB-2) -----------------------------------------------------------------------------
// "Is the new parent inside my own subtree?" followed by "move me" is a check-then-act: two admins moving A under B
// and B under A at the same moment would both pass the check and create a cycle. Every operation that can change
// the hierarchy therefore runs in a transaction that first takes ONE transaction-scoped advisory lock: they
// execute one after the other, and each one sees the result of the previous one. The lock is released by the commit
// or the rollback, so a failed operation can neither leave a partial change nor a stuck lock.
const HIERARCHY_LOCK = 71_540_210;

async function withHierarchyLock(operation) {
  try {
    return await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${HIERARCHY_LOCK})`;
        return operation(tx);
      },
      { timeout: 10_000, maxWait: 10_000 },
    );
  } catch (err) {
    // The unique indexes ("OrgUnit_root_name_ci", "OrgUnit_sibling_name_ci") are the final guard of name uniqueness.
    if (err.code === "P2002") {
      throw new AppError(409, "DUPLICATE_NAME", "A sibling unit with this name already exists");
    }
    throw err;
  } finally {
    invalidateTreeCache();
  }
}

// ---- the administrators' full trees are cached for a short time (PERF-1) ------------------------------
// Only a COMPLETE tree, which only an administrator receives, is cached: one per Organization (the key is the Organization the ADMIN
// belongs to - nobody names one), and it is identical for every administrator who gets it, so there is no per-user data to leak - and
// one Organization's tree can never be served for another's key. Every hierarchy change clears all of them; other application instances
// see a change after at most ORG_TREE_CACHE_SECONDS. Managers and employees are never served from this cache.
let treeCache = new Map(); // key -> { expiresAt, tree }
// Counts invalidations. A read that STARTED before a hierarchy change committed may finish after the cache was cleared;
// without this counter it would put its stale tree back into the cache for the whole TTL.
let treeGeneration = 0;

function invalidateTreeCache() {
  treeGeneration += 1;
  treeCache = new Map();
}

// A DEACTIVATED unit is gone as far as this API is concerned (DELETE /api/org-units/:id deactivates, it never deletes a row: see
// deleteUnit). So every lookup below asks for ACTIVE units: a deactivated unit is not found, cannot be a parent and does not block a name.

// Returns the parent with its Organization: a child always belongs to its parent's Organization. `scope` is the caller's
// (permissions.organizationScope): a parent of ANOTHER Organization does not exist for an ADMIN - the same 400 as for an unknown id.
async function assertParentExists(db, parentId, scope = {}) {
  const parent = await db.orgUnit.findFirst({
    where: { id: parentId, isActive: true, ...scope },
    select: { id: true, organizationId: true },
  });
  if (!parent)
    throw new AppError(400, "INVALID_PARENT", "Parent unit does not exist");
  return parent;
}

// The unique indexes cannot give a friendly answer in all cases; this check is for the message, the index is the guard.
// Names are unique among ACTIVE siblings, and root names (parentId null) per Organization: the name of a deactivated unit is free
// again (the partial unique indexes of migration orgunit_names_among_active_units say the same).
async function assertNameFree(db, organizationId, parentId, name, excludeId) {
  const duplicate = await db.orgUnit.findFirst({
    where: {
      organizationId,
      parentId,
      isActive: true,
      name: { equals: name, mode: "insensitive" },
      ...(excludeId ? { id: { not: excludeId } } : {}),
    },
    select: { id: true },
  });
  if (duplicate)
    throw new AppError(
      409,
      "DUPLICATE_NAME",
      "A sibling unit with this name already exists",
    );
}

// Units are the business of the ADMIN of ONE Organization: the unit belongs to THEIR Organization (read from the database, never named by the request), and a
// child to its parent's, which is the same (a parent of another Organization does not exist for them: 400, as for an unknown id).
//
// ONBOARDING. An Organization that is still IN SETUP (setupCompletedAt NULL) has no unit. Its ADMIN creates the first one - a ROOT unit, nothing else makes sense
// before it exists (409 ORGANIZATION_SETUP_REQUIRES_ROOT_UNIT) - and that completes the setup, in the SAME transaction: the one-way, exactly-once switch
// setupCompletedAt NULL -> now (a guarded UPDATE), audited as ORGANIZATION_SETUP_COMPLETED. PostgreSQL refuses to complete a setup without an active unit and to
// undo a completed one (triggers "Organization_setup_requires_active_unit" and "Organization_setup_is_one_way"). Of two first-unit requests at the same moment the
// hierarchy lock lets one go first; the other finds the Organization complete and is an ordinary unit creation (or the duplicate-name 409). The Organization's row is
// locked (FOR NO KEY UPDATE) only while it is pending, so the creation of units in a working Organization never waits for, or blocks, anything about the Organization.
async function createUnit(actor, { name, parentId }) {
  permissions.assertOrganizationAdmin(actor);
  const scope = permissions.organizationScope(actor);
  const parent = parentId ?? null;
  return withHierarchyLock(async (tx) => {
    const isPending = async (lock) => {
      const [row] = await tx.$queryRaw`SELECT "setupCompletedAt" FROM "Organization" WHERE "id" = ${scope.organizationId}${lock ? Prisma.sql` FOR NO KEY UPDATE` : Prisma.empty}`;
      if (!row) throw new AppError(404, "NOT_FOUND", "Organization not found");
      return row.setupCompletedAt === null;
    };
    let pending = await isPending(false);
    if (pending) pending = await isPending(true); // under the row lock: what is read now is what stays true until this transaction ends

    if (pending && parent) {
      throw new AppError(409, "ORGANIZATION_SETUP_REQUIRES_ROOT_UNIT", "The first unit of an organization must be a root unit");
    }
    const parentUnit = parent ? await assertParentExists(tx, parent, scope) : null;
    const organizationId = parentUnit ? parentUnit.organizationId : scope.organizationId;
    await assertNameFree(tx, organizationId, parent, name);
    const unit = await tx.orgUnit.create({
      data: { name, parentId: parent, organizationId },
      select: UNIT_SELECT,
    });
    await audit.record(tx, { action: "ORG_UNIT_CREATED", entity: "OrgUnit", entityId: unit.id, organizationId, after: unit });

    if (pending) {
      const [completed] = await tx.$queryRaw`
        UPDATE "Organization" SET "setupCompletedAt" = (now() AT TIME ZONE 'UTC'), "updatedAt" = (now() AT TIME ZONE 'UTC')
         WHERE "id" = ${organizationId} AND "setupCompletedAt" IS NULL
        RETURNING "setupCompletedAt"`;
      if (!completed) throw new Error("the setup of the organization was completed by someone else while its row was locked"); // cannot happen: the row is ours
      await audit.record(tx, { action: "ORGANIZATION_SETUP_COMPLETED", entity: "Organization", entityId: organizationId, organizationId, after: { setupCompletedAt: completed.setupCompletedAt } });
    }
    return unit;
  });
}

// Builds the nested tree from flat rows. A row whose parent is not among the rows is a root.
function nest(rows) {
  const nodes = new Map(rows.map((row) => [row.id, { id: row.id, name: row.name, parentId: row.parentId, children: [] }]));
  const roots = [];
  for (const node of nodes.values()) {
    const parent = node.parentId && nodes.get(node.parentId);
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}

// Each role gets its data with its own query, so nobody pays for (or receives) rows they may not see:
//   ADMIN       all the units of their own Organization (cached for a few seconds); [] while the Organization is being set up
//   MANAGER     only their own subtree (recursive CTE)
//   EMPLOYEE    only their own unit (one row)
// The platform identity (SUPER_ADMIN) has no units to see: organizationScope refuses it (403), it never gets "everybody's" tree.
async function getTree(actor) {
  const { organizationId } = permissions.organizationScope(actor);
  if (permissions.isOrganizationAdmin(actor)) {
    const cached = treeCache.get(organizationId);
    if (cached && cached.expiresAt > Date.now()) return cached.tree;
    const generation = treeGeneration;
    const tree = nest(
      await prisma.orgUnit.findMany({
        where: { isActive: true, organizationId },
        select: { id: true, name: true, parentId: true },
        orderBy: { name: "asc" },
      }),
    );
    if (orgTreeCacheSeconds > 0 && generation === treeGeneration) treeCache.set(organizationId, { expiresAt: Date.now() + orgTreeCacheSeconds * 1000, tree });
    return tree;
  }

  if (!actor.orgUnitId) return [];

  if (actor.role === "MANAGER") return nest(await getSubtreeRows(actor.orgUnitId));

  const own = await prisma.orgUnit.findFirst({
    where: { id: actor.orgUnitId, isActive: true },
    select: { id: true, name: true, parentId: true },
  });
  return own ? [{ ...own, children: [] }] : [];
}

// A unit of another Organization does not exist for anybody (404, the answer for an unknown id); a manager or an employee is refused
// (403) a unit outside their own subtree, as before.
async function getUnit(actor, id) {
  const unit = await prisma.orgUnit.findFirst({
    where: { id, isActive: true, ...permissions.organizationScope(actor) },
    select: {
      ...UNIT_SELECT,
      parent: { select: { id: true, name: true } },
      _count: { select: { children: { where: { isActive: true } }, users: true } }, // the children it HAS: deactivated ones are gone
    },
  });
  if (!unit)
    throw new AppError(404, "NOT_FOUND", "Organizational unit not found");

  const visible = await getVisibleUnitIds(actor);
  if (visible && !visible.includes(id)) {
    throw new AppError(
      403,
      "FORBIDDEN",
      "You are not allowed to view this unit",
    );
  }
  return unit;
}

// The MANAGERS of one unit - the accounts whose unit it is; there may be several (Phase 3). Whoever may read the unit may read this (an ADMIN: their
// Organization's; a MANAGER: a unit of their own subtree, so they see their fellow managers); an EMPLOYEE is refused by the route. By default the inactive
// managers are listed as well, as in GET /api/users: isActive narrows it. It is a separate resource on purpose: GET /api/org-units/:id keeps its contract.
async function listUnitManagers(actor, id, query) {
  const scope = permissions.organizationScope(actor);
  const unit = await prisma.orgUnit.findFirst({ where: { id, isActive: true, ...scope }, select: { id: true } });
  if (!unit) throw new AppError(404, "NOT_FOUND", "Organizational unit not found");
  const visible = await getVisibleUnitIds(actor);
  if (visible && !visible.includes(id)) throw new AppError(403, "FORBIDDEN", "You are not allowed to view this unit");

  // The Organization is part of this query too, not only of the unit lookup above: the query isolates the tenant on its own.
  const where = { orgUnitId: id, role: "MANAGER", ...scope, ...(query.isActive !== undefined ? { isActive: query.isActive } : {}) };
  const [data, total] = await Promise.all([
    prisma.user.findMany({ where, select: { id: true, name: true, email: true, isActive: true }, orderBy: [{ name: "asc" }, { id: "asc" }], ...toPrisma(query) }),
    prisma.user.count({ where }),
  ]);
  return { data, meta: buildMeta(query, total) };
}

async function updateUnit(actor, id, data) {
  permissions.assertOrganizationAdmin(actor);
  const scope = permissions.organizationScope(actor);
  return withHierarchyLock(async (tx) => {
    // Everything below is read AFTER the lock was taken, through `tx`, so it cannot be stale. A unit of another Organization is not found.
    const unit = await tx.orgUnit.findFirst({ where: { id, isActive: true, ...scope }, select: { ...UNIT_SELECT, organizationId: true } });
    if (!unit)
      throw new AppError(404, "NOT_FOUND", "Organizational unit not found");

    const newName = data.name ?? unit.name;
    const newParentId = "parentId" in data ? data.parentId : unit.parentId;

    if ("parentId" in data && newParentId !== null) {
      if (newParentId === id) {
        throw new AppError(
          400,
          "INVALID_HIERARCHY",
          "A unit cannot be its own parent",
        );
      }
      const newParent = await assertParentExists(tx, newParentId, scope);
      // PostgreSQL refuses it too (composite foreign key "OrgUnit_parent_same_organization_fkey"); this is the clear answer.
      if (newParent.organizationId !== unit.organizationId) {
        throw new AppError(
          400,
          "INVALID_HIERARCHY",
          "A unit cannot be moved under a unit of another organization",
        );
      }
      // Cycle guard: the new parent must not be this unit or one of its descendants.
      const subtree = await getSubtreeIds(id, tx);
      if (subtree.includes(newParentId)) {
        throw new AppError(
          400,
          "INVALID_HIERARCHY",
          "A unit cannot be moved under its own descendant",
        );
      }
    }

    await assertNameFree(tx, unit.organizationId, newParentId, newName, id);
    const updated = await tx.orgUnit.update({
      where: { id },
      data: { name: newName, parentId: newParentId },
      select: UNIT_SELECT,
    });

    const moved = updated.parentId !== unit.parentId;
    const renamed = updated.name !== unit.name;
    for (const action of [moved && "ORG_UNIT_MOVED", renamed && "ORG_UNIT_RENAMED"].filter(Boolean)) {
      await audit.record(tx, { action, entity: "OrgUnit", entityId: id, organizationId: unit.organizationId, before: unit, after: updated });
    }
    return updated;
  });
}

// DELETE /api/org-units/:id. The approved architecture says units are DEACTIVATED, never physically deleted: users, attendance
// and the audit trail keep pointing at them for ever. So this operation sets "isActive" = false and nothing else: the row, its
// parent, its name and every reference stay as they are. To every endpoint of this API a deactivated unit is simply gone (the
// tree, GET /:id, being a parent, a user's unit, a name that is taken), which is what the physical delete used to look like, so the
// answers are the same as before: 204; 404; 409 UNIT_NOT_EMPTY; 409 LAST_ORG_UNIT. The application role has no DELETE
// privilege on "OrgUnit" any more (prisma/db-roles.sql). A later phase may add listing and re-activating deactivated units; it must
// not bring physical deletion back as the normal operation.
//
// WHAT KEEPS A UNIT FROM BEING DEACTIVATED (UNIT_NOT_EMPTY) is what would have to be MOVED: its ACTIVE child units and its ACTIVE
// users. Employees are never transferred automatically - moving them is an explicit operation (an ordinary user update today, a
// proper transfer in a later phase) - so the unit stays until an administrator has done it. What is only HISTORY never blocks: a
// former (inactive) employee's link to the unit they worked in is kept as it is, and the unit can be deactivated around it. Making
// that link disappear (setting it to null, or to another unit) would rewrite history, which is the one thing a deactivation must not do.
//
// CONCURRENCY. With a physical delete the foreign key (ON DELETE RESTRICT) made "delete the unit" and "put a user into it" mutually
// exclusive; a deactivation has no such guard in PostgreSQL. So the two take PAIRED row locks on the unit (users.service.js,
// assertUnitActive): this one takes FOR NO KEY UPDATE BEFORE it counts the users, a user entering the unit takes FOR SHARE and checks
// that the unit is still active. Whichever comes first, the other waits for it to commit and then sees its result: the deactivation
// finds the new user (409), or the assignment finds the unit deactivated (400). Without the pair, both pass on a stale state and an
// active user is left in a deactivated unit (measured: 119 of 120 concurrent rounds).
async function deleteUnit(actor, id) {
  permissions.assertOrganizationAdmin(actor);
  const { organizationId: ownOrganizationId } = permissions.organizationScope(actor);
  // A unit of another Organization is not found - and not even locked: the Organization is part of the locked read.
  const inOrganization = Prisma.sql` AND "organizationId" = ${ownOrganizationId}`;
  await withHierarchyLock(async (tx) => {
    const locked = await tx.$queryRaw`SELECT "id" FROM "OrgUnit" WHERE "id" = ${id} AND "isActive"${inOrganization} FOR NO KEY UPDATE`;
    if (locked.length === 0)
      throw new AppError(404, "NOT_FOUND", "Organizational unit not found");
    const unit = await tx.orgUnit.findFirst({
      where: { id, isActive: true },
      select: {
        ...UNIT_SELECT,
        organizationId: true,
        _count: { select: { children: { where: { isActive: true } }, users: { where: { isActive: true } } } },
      },
    });
    if (!unit)
      throw new AppError(404, "NOT_FOUND", "Organizational unit not found");

    if (unit._count.children > 0 || unit._count.users > 0) {
      throw new AppError(
        409,
        "UNIT_NOT_EMPTY",
        "Unit still has child units or users",
        {
          children: unit._count.children,
          users: unit._count.users,
        },
      );
    }
    // An Organization always keeps at least one unit, and an ACTIVE Organization at least one ACTIVE unit. PostgreSQL enforces both
    // (deferred constraint triggers "OrgUnit_organization_keeps_unit" and "OrgUnit_organization_keeps_unit_active", which also
    // refuse this very UPDATE); these are the clear answers.
    const otherUnits = await tx.orgUnit.count({ where: { organizationId: unit.organizationId, id: { not: id } } });
    if (otherUnits === 0) {
      throw new AppError(409, "LAST_ORG_UNIT", "An organization must keep at least one organizational unit");
    }
    const organization = await tx.organization.findUnique({ where: { id: unit.organizationId }, select: { isActive: true } });
    if (organization.isActive) {
      const otherActiveUnits = await tx.orgUnit.count({ where: { organizationId: unit.organizationId, id: { not: id }, isActive: true } });
      if (otherActiveUnits === 0) {
        throw new AppError(409, "LAST_ORG_UNIT", "An active organization must keep at least one active organizational unit");
      }
    }
    await tx.orgUnit.update({ where: { id }, data: { isActive: false }, select: { id: true } });
    await audit.record(tx, {
      action: "ORG_UNIT_DEACTIVATED",
      entity: "OrgUnit",
      entityId: id,
      organizationId: unit.organizationId,
      before: { ...unit, isActive: true },
      after: { ...unit, isActive: false },
    });
  });
}

module.exports = { createUnit, getTree, getUnit, listUnitManagers, updateUnit, deleteUnit, invalidateTreeCache, HIERARCHY_LOCK };
