const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// PERF-2: the page and its total of every list are independent reads, started TOGETHER (Promise.all), not one after
// the other. Proven with a fake database that records when each read starts and ends - the order of the events is
// deterministic, so there is no timing threshold to flake on.
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "hr-par-"))); // never read a developer's .env
Object.assign(process.env, {
  NODE_ENV: "test",
  JWT_SECRET: "p".repeat(48),
  DATABASE_URL: "postgresql://nobody:nobody@127.0.0.1:1/none",
});
const ROOT = path.resolve(__dirname, "..", "..");

const events = [];
const delay = (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms));
const read = (name, ms, value) => async () => {
  events.push(`${name}:start`);
  const result = await delay(ms, value);
  events.push(`${name}:end`);
  return result;
};

// The service module gets this fake instead of the real Prisma client.
const fakeDb = {
  attendance: { findMany: read("findMany", 60, [{ id: "a1" }]), count: read("count", 20, 41) },
  user: { findMany: read("users.findMany", 60, [{ id: "u1" }]), count: read("users.count", 20, 41) },
  $queryRaw: read("visibleUnits", 20, [{ id: "unit-1" }]),
};
const dbPath = require.resolve(path.join(ROOT, "src/config/db"));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb };

const attendance = require(path.join(ROOT, "src/modules/attendance/attendance.service"));

const query = { page: 1, limit: 20 };

describe("lists read the page and the total in parallel", () => {
  test("attendance/me: both reads start before either finishes", async () => {
    events.length = 0;
    const result = await attendance.listMine({ id: "u1" }, query);

    assert.deepEqual(events.slice(0, 2).sort(), ["count:start", "findMany:start"], events.join(" "));
    assert.deepEqual(events.slice(2).sort(), ["count:end", "findMany:end"]);
    assert.deepEqual(result.meta, { page: 1, limit: 20, total: 41, totalPages: 3 });
    assert.deepEqual(result.data, [{ id: "a1" }]);
  });

  test("attendance (ADMIN): same, with nothing to compute first", async () => {
    events.length = 0;
    await attendance.listTeam({ id: "a", role: "ADMIN", orgUnitId: null }, query);
    assert.deepEqual(events.slice(0, 2).sort(), ["count:start", "findMany:start"], events.join(" "));
  });

  test("attendance (MANAGER): the visible units first (the filter needs them), then page and total together", async () => {
    events.length = 0;
    await attendance.listTeam({ id: "m", role: "MANAGER", orgUnitId: "unit-1" }, query);
    assert.deepEqual(events.slice(0, 2), ["visibleUnits:start", "visibleUnits:end"]);
    assert.deepEqual(events.slice(2, 4).sort(), ["count:start", "findMany:start"], events.join(" "));
  });

  test("the elapsed time is that of the slowest read, not the sum", async () => {
    const startedAt = Date.now();
    await attendance.listMine({ id: "u1" }, query);
    const took = Date.now() - startedAt;
    assert.ok(took < 60 + 20 + 15, `took ${took} ms: sequential reads would need at least 80 ms`);
  });

  test("a failing read fails the whole list (no half answer) and the other read's result is discarded", async () => {
    const original = fakeDb.attendance.count;
    fakeDb.attendance.count = async () => {
      throw new Error("count failed");
    };
    try {
      await assert.rejects(attendance.listMine({ id: "u1" }, query), /count failed/);
    } finally {
      fakeDb.attendance.count = original;
    }
  });
});

describe("the users list does the same (src/modules/users/users.service.js)", () => {
  test("page and total are started together", async () => {
    const source = fs.readFileSync(path.join(ROOT, "src/modules/users/users.service.js"), "utf8");
    assert.match(source, /Promise\.all\(\[\s*prisma\.user\.findMany/, "findMany and count are one Promise.all");
  });
});
