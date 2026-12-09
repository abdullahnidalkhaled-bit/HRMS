const prisma = require("../../config/db");
const { orgTreeCacheSeconds } = require("../../config/env");
const AppError = require("../../utils/AppError");
const audit = require("../../utils/audit");
const { getSubtreeIds, getSubtreeRows, getVisibleUnitIds } = require("../../utils/orgTree");
const { getInstallationOrganizationId } = require("../../utils/organization");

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

// ---- the admin's full tree is cached for a short time (PERF-1) -------------------------------------
// Only the complete tree, which only an ADMIN receives, is cached: it is identical for every admin, so there is no
// per-user data to leak. Every hierarchy change clears it; other application instances see a change after at most
// ORG_TREE_CACHE_SECONDS. Managers and employees are never served from this cache.
let treeCache = { expiresAt: 0, tree: null };
// Counts invalidations. A read that STARTED before a hierarchy change committed may finish after the cache was cleared;
// without this counter it would put its stale tree back into the cache for the whole TTL.
let treeGeneration = 0;

function invalidateTreeCache() {
  treeGeneration += 1;
  treeCache = { expiresAt: 0, tree: null };
}

// Returns the parent with its Organization: a child always belongs to its parent's Organization.
async function assertParentExists(db, parentId) {
  const parent = await db.orgUnit.findUnique({
    where: { id: parentId },
    select: { id: true, organizationId: true },
  });
  if (!parent)
    throw new AppError(400, "INVALID_PARENT", "Parent unit does not exist");
  return parent;
}

// The unique indexes cannot give a friendly answer in all cases; this check is for the message, the index is the guard.
// Names are unique among siblings, and root names (parentId null) per Organization.
async function assertNameFree(db, organizationId, parentId, name, excludeId) {
  const duplicate = await db.orgUnit.findFirst({
    where: {
      organizationId,
      parentId,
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

async function createUnit({ name, parentId }) {
  const parent = parentId ?? null;
  return withHierarchyLock(async (tx) => {
    const parentUnit = parent ? await assertParentExists(tx, parent) : null;
    // A child belongs to its parent's Organization; a root unit to the installation's (Phase 1: exactly one, see utils/organization.js).
    const organizationId = parentUnit ? parentUnit.organizationId : await getInstallationOrganizationId(tx);
    await assertNameFree(tx, organizationId, parent, name);
    const unit = await tx.orgUnit.create({
      data: { name, parentId: parent, organizationId },
      select: UNIT_SELECT,
    });
    await audit.record(tx, { action: "ORG_UNIT_CREATED", entity: "OrgUnit", entityId: unit.id, after: unit });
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
//   ADMIN    the whole table (cached for a few seconds)
//   MANAGER  only their own subtree (recursive CTE)
//   EMPLOYEE only their own unit (one row)
async function getTree(actor) {
  if (actor.role === "ADMIN") {
    if (treeCache.tree && treeCache.expiresAt > Date.now()) return treeCache.tree;
    const generation = treeGeneration;
    const tree = nest(
      await prisma.orgUnit.findMany({
        select: { id: true, name: true, parentId: true },
        orderBy: { name: "asc" },
      }),
    );
    if (orgTreeCacheSeconds > 0 && generation === treeGeneration) treeCache = { expiresAt: Date.now() + orgTreeCacheSeconds * 1000, tree };
    return tree;
  }

  if (!actor.orgUnitId) return [];

  if (actor.role === "MANAGER") return nest(await getSubtreeRows(actor.orgUnitId));

  const own = await prisma.orgUnit.findUnique({
    where: { id: actor.orgUnitId },
    select: { id: true, name: true, parentId: true },
  });
  return own ? [{ ...own, children: [] }] : [];
}

async function getUnit(actor, id) {
  const unit = await prisma.orgUnit.findUnique({
    where: { id },
    select: {
      ...UNIT_SELECT,
      parent: { select: { id: true, name: true } },
      _count: { select: { children: true, users: true } },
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

async function updateUnit(id, data) {
  return withHierarchyLock(async (tx) => {
    // Everything below is read AFTER the lock was taken, through `tx`, so it cannot be stale.
    const unit = await tx.orgUnit.findUnique({ where: { id }, select: { ...UNIT_SELECT, organizationId: true } });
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
      const newParent = await assertParentExists(tx, newParentId);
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
      await audit.record(tx, { action, entity: "OrgUnit", entityId: id, before: unit, after: updated });
    }
    return updated;
  });
}

async function deleteUnit(id) {
  await withHierarchyLock(async (tx) => {
    const unit = await tx.orgUnit.findUnique({
      where: { id },
      select: { ...UNIT_SELECT, organizationId: true, _count: { select: { children: true, users: true } } },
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
    // An Organization always keeps at least one unit. PostgreSQL enforces it too (deferred constraint trigger
    // "OrgUnit_organization_keeps_unit"); this is the clear answer. (Phase 3 replaces deletion by deactivation.)
    const otherUnits = await tx.orgUnit.count({ where: { organizationId: unit.organizationId, id: { not: id } } });
    if (otherUnits === 0) {
      throw new AppError(409, "LAST_ORG_UNIT", "An organization must keep at least one organizational unit");
    }
    // An ACTIVE Organization also keeps at least one ACTIVE unit (trigger "OrgUnit_organization_keeps_unit_active"). Its own
    // query: `unit` above is what the audit trail records, and its shape must not change.
    const state = await tx.orgUnit.findUnique({ where: { id }, select: { isActive: true, organization: { select: { isActive: true } } } });
    if (state.isActive && state.organization.isActive) {
      const otherActiveUnits = await tx.orgUnit.count({ where: { organizationId: unit.organizationId, id: { not: id }, isActive: true } });
      if (otherActiveUnits === 0) {
        throw new AppError(409, "LAST_ORG_UNIT", "An active organization must keep at least one active organizational unit");
      }
    }
    await tx.orgUnit.delete({ where: { id } }); // FK Restrict is the last line of defense
    await audit.record(tx, { action: "ORG_UNIT_DELETED", entity: "OrgUnit", entityId: id, before: unit });
  });
}

module.exports = { createUnit, getTree, getUnit, updateUnit, deleteUnit, invalidateTreeCache, HIERARCHY_LOCK };
