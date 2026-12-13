const prisma = require("../config/db");
const requestContext = require("./requestContext");
const permissions = require("./permissions");

// Returns the unit id plus the ids of all its descendants (recursive CTE).
// UNION (not UNION ALL) also guarantees termination if bad data ever had a cycle.
// `db` is the Prisma client or a transaction client, so the read can be part of a locked transaction.
async function getSubtreeIds(rootId, db = prisma) {
  const rows = await db.$queryRaw`
    WITH RECURSIVE tree AS (
      SELECT "id" FROM "OrgUnit" WHERE "id" = ${rootId}
      UNION
      SELECT o."id" FROM "OrgUnit" o JOIN tree t ON o."parentId" = t."id"
    )
    SELECT "id" FROM tree`;
  return rows.map((row) => row.id);
}

// The unit and everything below it, with the fields the tree needs, sorted by name. Same UNION guarantee. Only ACTIVE units: a
// deactivated unit (DELETE /api/org-units/:id) is gone from the tree, with whatever hangs below it. (getSubtreeIds above is about
// STRUCTURE - the cycle guard must see every row - and keeps all units.)
async function getSubtreeRows(rootId, db = prisma) {
  return db.$queryRaw`
    WITH RECURSIVE tree AS (
      SELECT "id", "name", "parentId" FROM "OrgUnit" WHERE "id" = ${rootId} AND "isActive"
      UNION
      SELECT o."id", o."name", o."parentId" FROM "OrgUnit" o JOIN tree t ON o."parentId" = t."id" WHERE o."isActive"
    )
    SELECT "id", "name", "parentId" FROM tree ORDER BY "name" ASC`;
}

// Which org units the actor may see:
//   SUPER_ADMIN -> none: a platform identity has no units (organizationScope refuses it: 403). It never gets null.
//   ADMIN    -> null (no restriction BY UNIT). NOT "everything": an ADMIN is confined to their own Organization by
//               utils/permissions.js (organizationScope), which every query that uses this answer applies as well.
//   MANAGER  -> own unit and all descendants
//   EMPLOYEE -> own unit only
async function computeVisibleUnitIds(actor) {
  permissions.organizationScope(actor); // throws for the platform identity (and for anybody without an Organization)
  if (actor.role === "ADMIN") return null;
  if (!actor.orgUnitId) return [];
  if (actor.role === "MANAGER") return getSubtreeIds(actor.orgUnitId);
  return [actor.orgUnitId];
}

// One request often asks the same question several times (authorization, the list, the count...). The answer is
// remembered for the rest of THIS request only: the memo lives in the request's own store (requestContext), so it
// is gone when the request ends and can never be seen by another request or another user. Outside a request (jobs,
// scripts) nothing is remembered.
function getVisibleUnitIds(actor) {
  const store = requestContext.store();
  if (!store) return computeVisibleUnitIds(actor);

  store.visibleUnits ??= new Map();
  const key = `${actor.id}|${actor.role}|${actor.orgUnitId ?? ""}`;
  if (!store.visibleUnits.has(key)) {
    const pending = computeVisibleUnitIds(actor).catch((err) => {
      store.visibleUnits.delete(key); // never remember a failure
      throw err;
    });
    store.visibleUnits.set(key, pending);
  }
  return store.visibleUnits.get(key);
}

module.exports = { getSubtreeIds, getSubtreeRows, getVisibleUnitIds };
