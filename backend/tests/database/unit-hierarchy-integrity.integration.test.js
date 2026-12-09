// THE UNIT HIERARCHY IS A FOREST, ENFORCED BY POSTGRESQL (migration orgunit_hierarchy_acyclic). Before it, "a unit cannot be its own parent or move under a
// descendant" was kept by the application alone, under the hierarchy lock. Now a trigger refuses, for every writer, a change of "parentId" that would close a
// loop, and takes the same advisory lock as the service so that two moves at the same moment cannot do together what neither does alone. Same-Organization
// parents are the composite foreign key of Phase 1 (tests/database/organization-integrity). Writers: the INTEGRITY role (non-superuser) and the RESTRICTED
// application role. The API on top of it: tests/org-units/unit-hierarchy-rules. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const h = require("../support/db");
const { attempt, holdAndRace, meeting, summary } = require("../support/concurrency");

const id = (prefix) => `${prefix}-${crypto.randomUUID()}`;
const CYCLE = /cannot be moved under itself or under one of its descendants/;

describe("the unit hierarchy cannot contain a cycle (database)", () => {
  let integrity;
  let integrityA;
  let integrityB;
  let rt;

  before(async () => {
    await h.start({ app: false });
    [integrity, integrityA, integrityB] = [await h.integrityClient("tree"), await h.integrityClient("treeA"), await h.integrityClient("treeB")];
    rt = h.runtimeClient("tree-rt");
  });
  after(() => h.stop());
  beforeEach(() => h.exec(`TRUNCATE "AuditLog", "Attendance", "User", "OrgUnit", "Organization" CASCADE`));

  // root > child > grandchild, and a sibling of root; one Organization.
  async function tree() {
    const { organization, unit: root } = await h.createOrganization(`Org ${id("o")}`, "Root");
    const unit = (name, parentId) => h.createOrgUnit({ organizationId: organization.id, name, parentId });
    const child = await unit("Child", root.id);
    const grandchild = await unit("Grandchild", child.id);
    const sibling = await unit("Sibling", null);
    return { organization, root, child, grandchild, sibling, unit };
  }
  const move = (client, unitId, parentId) => client.$executeRawUnsafe(`UPDATE "OrgUnit" SET "parentId" = $2 WHERE "id" = $1`, unitId, parentId);
  const parentOf = async (unitId) => (await h.sql(`SELECT "parentId" FROM "OrgUnit" WHERE "id" = $1`, unitId))[0].parentId;

  describe("what is refused (23514), for the integrity role and the application role alike", () => {
    for (const [label, getClient] of [["the integrity role", () => integrity], ["the restricted application role", () => rt]]) {
      test(`${label}: a unit under itself, under its child, under its grandchild`, async () => {
        const t = await tree();
        for (const [unitId, parentId, what] of [[t.root.id, t.root.id, "itself"], [t.root.id, t.child.id, "its child"], [t.root.id, t.grandchild.id, "its grandchild"], [t.child.id, t.grandchild.id, "its own child"]]) {
          const before = await parentOf(unitId);
          const error = await h.failure(move(getClient(), unitId, parentId));
          assert.equal(error?.code, "23514", what);
          assert.equal(error.constraint ?? "OrgUnit_parent_is_acyclic", "OrgUnit_parent_is_acyclic");
          assert.match(error.message, CYCLE, what);
          assert.equal(await parentOf(unitId), before, `${what}: nothing moved`);
        }
      });
    }

    test("the check follows the CURRENT tree, including the changes of the same transaction: A under B is fine, and then B under A closes the loop", async () => {
      const t = await tree();
      const a = await t.unit("A", null);
      const b = await t.unit("B", null);
      const error = await h.failure(
        integrity.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`UPDATE "OrgUnit" SET "parentId" = $2 WHERE "id" = $1`, a.id, b.id);
          await tx.$executeRawUnsafe(`UPDATE "OrgUnit" SET "parentId" = $2 WHERE "id" = $1`, b.id, a.id);
        }),
      );
      assert.equal(error?.code, "23514");
      assert.match(error.message, CYCLE);
      assert.equal(await parentOf(a.id), null, "the whole transaction was rolled back");
    });
  });

  describe("what is allowed", () => {
    test("moving a unit under a sibling, under an unrelated unit, to the top, and a whole branch with its descendants", async () => {
      const t = await tree();
      assert.equal(await h.failure(move(integrity, t.child.id, t.sibling.id)), null, "a branch under another root: the grandchild travels with it");
      assert.equal(await parentOf(t.grandchild.id), t.child.id);
      assert.equal(await h.failure(move(integrity, t.grandchild.id, t.root.id)), null);
      assert.equal(await h.failure(move(integrity, t.child.id, null)), null, "to the top");
      assert.equal(await h.failure(move(integrity, t.root.id, t.child.id)), null, "a root under what used to be its descendant: no loop any more");
      assert.equal(await parentOf(t.root.id), t.child.id);
    });

    test("a transaction may pass through a state a later statement repairs: swap two branches in one transaction", async () => {
      const t = await tree();
      const swapped = await h.failure(
        integrity.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`UPDATE "OrgUnit" SET "parentId" = NULL WHERE "id" = $1`, t.child.id);
          await tx.$executeRawUnsafe(`UPDATE "OrgUnit" SET "parentId" = $2 WHERE "id" = $1`, t.root.id, t.child.id);
        }),
      );
      assert.equal(swapped, null);
      assert.equal(await parentOf(t.root.id), t.child.id);
    });

    test("creating a unit under any unit, and renaming one, need no check", async () => {
      const t = await tree();
      assert.equal(await h.failure(integrity.$executeRawUnsafe(`INSERT INTO "OrgUnit" ("id","name","organizationId","parentId","updatedAt") VALUES ($1,'New',$2,$3,now())`, id("u"), t.organization.id, t.grandchild.id)), null);
      assert.equal(await h.failure(integrity.$executeRawUnsafe(`UPDATE "OrgUnit" SET "name" = 'Renamed' WHERE "id" = $1`, t.root.id)), null);
    });

    test("a parent of ANOTHER Organization is still refused by the foreign key of Phase 1, not by this trigger", async () => {
      const t = await tree();
      const other = await tree();
      const error = await h.failure(move(integrity, t.sibling.id, other.root.id));
      assert.equal(error?.code, "23503");
      assert.match(error.constraint ?? error.message, /parent_same_organization_fkey/);
    });

    test("a unit that has a manager with history can still be moved: the history refers to the unit, not to its place in the tree", async () => {
      const t = await tree();
      await h.createUser("MANAGER", t.child.id, { organizationId: t.organization.id });
      assert.equal(await h.failure(move(integrity, t.child.id, t.sibling.id)), null);
    });
  });

  describe("two moves at the same moment (the race)", () => {
    test("DETERMINISTIC: A under B, and B under A: the second WAITS for the first, then is refused (the loop never exists)", async (t) => {
      const w = await tree();
      const a = await w.unit("A", null);
      const b = await w.unit("B", null);
      const result = await holdAndRace(
        { client: integrityA, work: (tx) => tx.$executeRawUnsafe(`UPDATE "OrgUnit" SET "parentId" = $2 WHERE "id" = $1`, a.id, b.id) },
        [{ client: integrityB, work: (tx) => tx.$executeRawUnsafe(`UPDATE "OrgUnit" SET "parentId" = $2 WHERE "id" = $1`, b.id, a.id) }],
      );
      t.diagnostic(`holder + challenger: ${summary([result.holder, ...result.challengers])}`);
      assert.equal(result.blocked, 1, "the second transaction was blocked by the lock of the first (without the lock it would not wait)");
      assert.equal(result.holder.ok, true);
      assert.equal(result.challengers[0].ok, false);
      assert.equal(result.challengers[0].sqlstate, "23514");
      assert.match(result.challengers[0].message, CYCLE);
      assert.equal(await parentOf(a.id), b.id);
      assert.equal(await parentOf(b.id), null);
    });

    test("DETERMINISTIC: a branch moved under its own descendant while that descendant is moved elsewhere - the outcome is always a forest", async () => {
      const w = await tree();
      const result = await holdAndRace(
        { client: integrityA, work: (tx) => tx.$executeRawUnsafe(`UPDATE "OrgUnit" SET "parentId" = $2 WHERE "id" = $1`, w.grandchild.id, w.sibling.id) },
        [{ client: integrityB, work: (tx) => tx.$executeRawUnsafe(`UPDATE "OrgUnit" SET "parentId" = $2 WHERE "id" = $1`, w.root.id, w.grandchild.id) }],
      );
      assert.equal(result.blocked, 1);
      assert.equal(result.holder.ok && result.challengers[0].ok, true, "after the first move the grandchild is no longer below root: the second is legitimate");
      assert.equal(await parentOf(w.root.id), w.grandchild.id);
      assert.equal(await parentOf(w.grandchild.id), w.sibling.id);
    });

    test("FREE-RUNNING: two units moved under each other at the same moment, repeatedly: never both, never a loop", async () => {
      for (let round = 0; round < 8; round += 1) {
        const w = await tree();
        const a = await w.unit(`A${round}`, null);
        const b = await w.unit(`B${round}`, null);
        const together = meeting(2);
        const under = (client, unitId, parentId) =>
          attempt(client, async (tx) => {
            try {
              await tx.$executeRawUnsafe(`UPDATE "OrgUnit" SET "parentId" = $2 WHERE "id" = $1`, unitId, parentId);
            } finally {
              await together.arrive();
            }
          });
        const results = await Promise.all([under(integrityA, a.id, b.id), under(integrityB, b.id, a.id)]);
        assert.equal(results.filter((r) => r.ok).length, 1, `round ${round}: exactly one commits (${summary(results)})`);
        assert.equal(results.find((r) => !r.ok).sqlstate, "23514");
        const [pa, pb] = [await parentOf(a.id), await parentOf(b.id)];
        assert.ok(!(pa === b.id && pb === a.id), "no loop");
      }
    });

    test("the whole table, after many random concurrent moves: every unit reaches a root (no cycle exists)", async () => {
      const w = await tree();
      const units = [w.root, w.child, w.grandchild, w.sibling];
      for (let n = 0; n < 6; n += 1) units.push(await w.unit(`Extra ${n}`, n % 2 ? w.sibling.id : w.root.id));
      for (let round = 0; round < 6; round += 1) {
        await Promise.all(
          Array.from({ length: 8 }, (_, n) => {
            const unit = units[(n * 3 + round) % units.length];
            const parent = n % 4 === 0 ? null : units[(n * 5 + round * 2 + 1) % units.length];
            return h.failure(move(n % 2 ? integrityA : integrityB, unit.id, parent?.id ?? null));
          }),
        );
      }
      const cyclic = await h.sql(`
        WITH RECURSIVE walk AS (
          SELECT "id" AS origin, "parentId" AS current, 1 AS depth FROM "OrgUnit" WHERE "parentId" IS NOT NULL
          UNION ALL
          SELECT w.origin, o."parentId", w.depth + 1 FROM walk w JOIN "OrgUnit" o ON o."id" = w.current WHERE o."parentId" IS NOT NULL AND w.depth < 100
        )
        SELECT count(DISTINCT origin)::int AS n FROM walk WHERE current = origin`);
      assert.equal(cyclic[0].n, 0, "no unit is its own ancestor");
    });
  });
});
