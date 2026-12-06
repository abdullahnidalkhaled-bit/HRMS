const path = require("node:path");
const { describe, test } = require("node:test");
const assert = require("node:assert/strict");

// PERF-1, the part of the admin cache that needs exact timing: it is tested against a FAKE database module, so a read can be
// held back at a chosen moment. (Everything else about the cache runs on real PostgreSQL: tree.integration.test.js.)
const ROOT = path.resolve(__dirname, "..", "..");
Object.assign(process.env, {
  NODE_ENV: "test",
  JWT_SECRET: "u".repeat(48),
  DATABASE_URL: "postgresql://nobody:nobody@127.0.0.1:1/none_test",
  MIGRATE_DATABASE_URL: "postgresql://nobody:nobody@127.0.0.1:1/none_test",
  ORG_TREE_CACHE_SECONDS: "30",
});

// A tiny in-memory stand-in for the parts of Prisma the org-unit service uses.
function installFakeDatabase() {
  const units = [{ id: "u1", name: "HQ", parentId: null }];
  const reads = [];
  const gates = []; // each findMany call can be held back: gates[i] resolves the i-th read

  const delegate = (rows) => ({
    findMany: async () => {
      const snapshot = rows().map((r) => ({ ...r })); // the data AS OF THE START of the query
      reads.push(snapshot);
      const gate = gates[reads.length - 1];
      if (gate) await gate.promise;
      return snapshot;
    },
    findUnique: async ({ where }) => rows().find((r) => r.id === where.id) ?? null,
    findFirst: async () => null,
    create: async ({ data }) => {
      const row = { id: `u${units.length + 1}`, ...data, createdAt: new Date(), updatedAt: new Date() };
      units.push(row);
      return row;
    },
  });
  const tx = { $executeRaw: async () => 1, orgUnit: delegate(() => units), auditLog: { create: async () => ({}) } };
  const fake = { orgUnit: delegate(() => units), $transaction: async (fn) => fn(tx) };

  const dbPath = require.resolve(path.join(ROOT, "src/config/db"));
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fake, children: [], paths: [] };
  delete require.cache[require.resolve(path.join(ROOT, "src/modules/org-units/org-units.service"))];
  delete require.cache[require.resolve(path.join(ROOT, "src/utils/orgTree"))];
  const service = require(path.join(ROOT, "src/modules/org-units/org-units.service"));

  const hold = (n) => {
    let release;
    const promise = new Promise((resolve) => (release = resolve));
    gates[n] = { promise, release };
    return gates[n];
  };
  return { service, units, reads, hold };
}

const admin = { id: "admin", role: "ADMIN", orgUnitId: null };
const names = (tree) => tree.map((n) => n.name);

describe("admin tree cache: a stale in-flight read cannot refill the cache", () => {
  test("baseline: a second read is a cache hit", async () => {
    const { service, reads } = installFakeDatabase();
    await service.getTree(admin);
    await service.getTree(admin);
    assert.equal(reads.length, 1);
  });

  test("a read that started BEFORE a hierarchy change committed finishes AFTER the cache was cleared: its tree is returned to its caller but NOT cached", async () => {
    const { service, reads, hold } = installFakeDatabase();
    const gate = hold(0); // the first read takes its snapshot at once, then waits

    const slow = service.getTree(admin);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(reads.length, 1, "the slow read has taken its snapshot (only HQ exists)");

    await service.createUnit({ name: "Created meanwhile" }); // commits, then clears the cache (finally block)
    gate.release();
    assert.deepEqual(names(await slow), ["HQ"], "the caller of the slow read gets the world as it was when its read began");

    const fresh = await service.getTree(admin);
    assert.equal(reads.length, 2, "the stale tree was not cached: the next request reads again");
    assert.deepEqual(names(fresh).sort(), ["Created meanwhile", "HQ"]);
  });

  test("without a concurrent change the slow read IS cached (the guard only blocks stale results)", async () => {
    const { service, reads, hold } = installFakeDatabase();
    const gate = hold(0);
    const slow = service.getTree(admin);
    await new Promise((resolve) => setImmediate(resolve));
    gate.release();
    await slow;
    await service.getTree(admin);
    assert.equal(reads.length, 1);
  });

  test("a change that fails still clears the cache (so a half-visible state is impossible), and the next read repopulates it", async () => {
    const { service, reads } = installFakeDatabase();
    await service.getTree(admin);
    await assert.rejects(service.updateUnit("does-not-exist", { name: "X" }), (err) => err.status === 404);
    await service.getTree(admin);
    assert.equal(reads.length, 2);
    await service.getTree(admin);
    assert.equal(reads.length, 2, "cached again");
  });
});
