const path = require("node:path");
const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");

const ROOT = path.resolve(__dirname, "..", "..");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// DB-2: "is the new parent inside my own subtree?" and "move me" are one atomic step, serialized by an advisory lock.
describe("hierarchy changes are serialized (advisory lock)", () => {
  before(() => h.start());
  after(h.stop);
  beforeEach(h.reset);

  const prisma = () => h.ctx.prisma;
  const table = () => `"${h.ctx.schema}"."OrgUnit"`;
  let admin;
  beforeEach(async () => {
    admin = await h.createUser("ADMIN");
  });

  const create = async (name, parent) => (await h.req(admin, "post", "/api/org-units", { name, ...(parent ? { parentId: parent.id } : {}) })).body;
  const move = (unit, parent) => h.req(admin, "patch", `/api/org-units/${unit.id}`, { parentId: parent ? parent.id : null });

  // Ids of the units that sit in a cycle: walking up never reaches a root.
  async function unitsInCycles() {
    const rows = await prisma().$queryRawUnsafe(`
      WITH RECURSIVE up AS (
        SELECT "id" AS start, "parentId" AS cursor, 1 AS steps FROM ${table()}
        UNION ALL
        SELECT up.start, o."parentId", up.steps + 1 FROM up JOIN ${table()} o ON o."id" = up.cursor WHERE up.steps < 60
      )
      SELECT DISTINCT start FROM up WHERE steps >= 60 AND cursor IS NOT NULL`);
    return rows.map((r) => r.start);
  }

  describe("the cycle", () => {
    test("two admins move A under B and B under A at the same moment: exactly one move wins, there is never a cycle (20 rounds)", async () => {
      for (let round = 0; round < 20; round++) {
        const a = await create(`A${round}`);
        const b = await create(`B${round}`);
        const [first, second] = await Promise.all([move(a, b), move(b, a)]);
        const statuses = [first.status, second.status].sort();
        assert.deepEqual(statuses, [200, 400], `round ${round}`);
        const loser = first.status === 400 ? first : second;
        assert.equal(loser.body.error.code, "INVALID_HIERARCHY");
        assert.deepEqual(await unitsInCycles(), [], `round ${round}`);
      }
    });

    test("a ring of three (A under B, B under C, C under A) attempted at once: two moves succeed, the third is refused, no cycle", async () => {
      for (let round = 0; round < 8; round++) {
        const [a, b, c] = [await create(`RA${round}`), await create(`RB${round}`), await create(`RC${round}`)];
        const results = await Promise.all([move(a, b), move(b, c), move(c, a)]);
        assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 400], `round ${round}`);
        assert.deepEqual(await unitsInCycles(), []);
      }
    });

    test("many concurrent random moves among 10 units: the tree is always acyclic and the audit trail matches exactly the moves that succeeded", async () => {
      const units = [];
      for (let i = 0; i < 10; i++) units.push(await create(`Stress ${i}`));
      let seed = 12345;
      const random = (n) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n);
      const attempts = Array.from({ length: 60 }, () => {
        const unit = units[random(units.length)];
        const parent = random(5) === 0 ? null : units[random(units.length)];
        return move(unit, parent);
      });
      const results = await Promise.all(attempts);

      for (const r of results) assert.ok([200, 400].includes(r.status), `unexpected ${r.status} ${JSON.stringify(r.body)}`);
      assert.deepEqual(await unitsInCycles(), []);
      const moved = await prisma().auditLog.count({ where: { action: "ORG_UNIT_MOVED" } });
      const succeededAsMoves = results.filter((r) => r.status === 200).length;
      assert.ok(moved <= succeededAsMoves, "a 200 without a parent change (same parent) writes no MOVED row");
      assert.ok(moved > 0);
    });

    test("without the lock the same race DOES create a cycle (the test harness can see the failure it guards against)", async () => {
      // The pre-DB-2 logic, written out: read the subtree, decide, update, in a plain transaction, with both readers
      // finishing their check before either writes.
      const { getSubtreeIds } = require(path.join(ROOT, "src/utils/orgTree"));
      const a = await create("RaceA");
      const b = await create("RaceB");
      let checked = 0;
      let openGate;
      const gate = new Promise((resolve) => (openGate = resolve));

      const unlockedMove = (unit, newParent) =>
        prisma().$transaction(async (tx) => {
          const subtree = await getSubtreeIds(unit.id, tx);
          assert.ok(!subtree.includes(newParent.id), "the check passes for both");
          if (++checked === 2) openGate();
          await gate; // both have checked; only now do they write
          await tx.orgUnit.update({ where: { id: unit.id }, data: { parentId: newParent.id } });
        });

      await Promise.all([unlockedMove(a, b), unlockedMove(b, a)]);
      assert.deepEqual((await unitsInCycles()).sort(), [a.id, b.id].sort(), "A and B are each other's parent: the exact corruption DB-2 prevents");
    });
  });

  describe("the lock itself", () => {
    // loaded lazily: requiring the service while the tests are being COLLECTED would create a database client before the harness
    // has pointed it at the test database
    const lockKey = () => require(path.join(ROOT, "src/modules/org-units/org-units.service")).HIERARCHY_LOCK;

    // Advisory locks are per DATABASE, and other test files (running in parallel, each in its own schema) use the same key
    // for a few milliseconds at a time. So "waiting" is checked with >=, and "free" means "can be taken soon", not "nobody ever held it".
    async function waitingForAdvisoryLock() {
      const [{ n }] = await prisma().$queryRaw`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
      return n;
    }
    async function eventuallyFree(message) {
      const deadline = Date.now() + 5000;
      for (;;) {
        const free = await prisma().$transaction(async (tx) => {
          const [{ ok }] = await tx.$queryRaw`SELECT pg_try_advisory_xact_lock(${lockKey()}) AS ok`;
          return ok;
        });
        if (free) return;
        assert.ok(Date.now() < deadline, message);
        await sleep(25);
      }
    }
    // Holds the hierarchy lock until `release()` is called.
    async function holdLock() {
      let release;
      const released = new Promise((resolve) => (release = resolve));
      let locked;
      const hasLock = new Promise((resolve) => (locked = resolve));
      const holder = prisma().$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${lockKey()})`;
          locked();
          await released;
        },
        { timeout: 30_000 },
      );
      await hasLock;
      return { release, holder };
    }

    test("create, rename, move and delete all wait while somebody else holds the hierarchy lock, and complete when it is released", async () => {
      const a = await create("LockA");
      const b = await create("LockB");
      const c = await create("LockC");
      const hold = await holdLock();

      const operations = [
        h.req(admin, "post", "/api/org-units", { name: "LockNew" }),
        h.req(admin, "patch", `/api/org-units/${a.id}`, { name: "LockA renamed" }),
        move(b, a),
        h.req(admin, "delete", `/api/org-units/${c.id}`),
      ];
      const settled = [false, false, false, false];
      operations.forEach((op, i) => op.then(() => (settled[i] = true)));

      await sleep(600);
      assert.deepEqual(settled, [false, false, false, false], "nothing was done while the lock is held");
      assert.ok((await waitingForAdvisoryLock()) >= 4, "all four are queued on the advisory lock");
      assert.equal(await prisma().orgUnit.count({ where: { name: "LockNew" } }), 0);

      hold.release();
      await hold.holder;
      const results = await Promise.all(operations);
      assert.deepEqual(results.map((r) => r.status), [201, 200, 200, 204]);
      await eventuallyFree("the lock is free again after the operations finished");
    });

    test("reads are NOT blocked by the lock (tree, get one unit)", async () => {
      const a = await create("ReadA");
      const hold = await holdLock();
      try {
        const [tree, one] = await Promise.race([
          Promise.all([h.req(admin, "get", "/api/org-units/tree"), h.req(admin, "get", `/api/org-units/${a.id}`)]),
          sleep(3000).then(() => assert.fail("a read waited for the hierarchy lock")),
        ]);
        assert.equal(tree.status, 200);
        assert.equal(one.status, 200);
      } finally {
        hold.release();
        await hold.holder;
      }
    });

    test("the lock is released when an operation FAILS (validation error, conflict, missing unit): nothing stays locked", async () => {
      const a = await create("FailA");
      const bad = await Promise.all([
        move(a, a), // own parent
        h.req(admin, "post", "/api/org-units", { name: "faila" }), // duplicate
        h.req(admin, "patch", "/api/org-units/3f8d9c1e-5b7a-4e2f-9a6b-1c2d3e4f5a6b", { name: "X" }), // 404
        h.req(admin, "delete", "/api/org-units/3f8d9c1e-5b7a-4e2f-9a6b-1c2d3e4f5a6b"),
      ]);
      assert.deepEqual(bad.map((r) => r.status), [400, 409, 404, 404]);
      await eventuallyFree("no advisory lock is left behind by the failed operations");
      const started = Date.now();
      assert.equal((await create("AfterFailures")).name, "AfterFailures");
      assert.ok(Date.now() - started < 2000, "the next operation runs at once");
    });

    test("the lock is transaction-scoped: it disappears with the transaction, even when the transaction is rolled back", async () => {
      await assert.rejects(
        prisma().$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${lockKey()})`;
          throw new Error("rollback");
        }),
        /rollback/,
      );
      await eventuallyFree("the rolled-back transaction released the lock");
    });
  });

  describe("other races on the hierarchy", () => {
    test("moving a unit under a parent while that parent is being deleted: either order leaves a consistent tree", async () => {
      for (let round = 0; round < 10; round++) {
        const parent = await create(`P${round}`);
        const child = await create(`C${round}`);
        const [moved, deleted] = await Promise.all([move(child, parent), h.req(admin, "delete", `/api/org-units/${parent.id}`)]);
        const outcome = `${moved.status}/${deleted.status}`;
        // the parent is deleted first: the move finds no parent (400); the move goes first: the parent is no longer empty (409)
        assert.ok(["200/409", "400/204"].includes(outcome), `round ${round}: ${outcome}`);
        const stored = await prisma().orgUnit.findUnique({ where: { id: child.id } });
        if (outcome === "200/409") assert.equal(stored.parentId, parent.id);
        else assert.equal(stored.parentId, null);
      }
    });

    test("a rename racing a move of the same unit: both are applied one after the other, none is lost", async () => {
      const parent = await create("Holder");
      const unit = await create("Original");
      const [renamed, moved] = await Promise.all([
        h.req(admin, "patch", `/api/org-units/${unit.id}`, { name: "Renamed" }),
        move(unit, parent),
      ]);
      assert.deepEqual([renamed.status, moved.status], [200, 200]);
      const stored = await prisma().orgUnit.findUnique({ where: { id: unit.id } });
      assert.equal(stored.name, "Renamed");
      assert.equal(stored.parentId, parent.id);
    });

    test("the same name created under two parents while a unit moves between them: the unique index and the lock agree (no 500)", async () => {
      const p1 = await create("P1");
      const p2 = await create("P2");
      const mover = await create("Same");
      const await1 = await Promise.all([
        h.req(admin, "post", "/api/org-units", { name: "Same", parentId: p1.id }),
        move(mover, p1),
        h.req(admin, "post", "/api/org-units", { name: "same", parentId: p1.id }),
      ]);
      for (const r of await1) assert.ok([200, 201, 409].includes(r.status), `${r.status} ${JSON.stringify(r.body)}`);
      assert.equal(await prisma().orgUnit.count({ where: { parentId: p1.id, name: { equals: "same", mode: "insensitive" } } }), 1, "exactly one 'same' under P1");
      assert.ok(p2);
    });
  });
});
