const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { after, before, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");

const ROOT = path.resolve(__dirname, "..", "..");
const USERS = 30_000;
const ATTENDANCE = 200_000;
const HEAVY_USER_ROWS = 20_000; // one long-serving employee with years of records

// DB-4: the indexes exist, PostgreSQL really USES them for the queries the application sends, and a before/after
// EXPLAIN (ANALYZE, BUFFERS) comparison shows what they buy. "Before" is the same database with the index dropped INSIDE a
// transaction that is rolled back, so the schema is never changed.
//
// Set DB4_REPORT_PATH=/some/file.md to write the measured numbers as a Markdown table.
describe("indexes and pg_trgm (DB-4)", () => {
  const S = () => `"${h.ctx.schema}"`;
  const report = [];
  const prisma = () => h.ctx.prisma;
  const q = (sql) => prisma().$executeRawUnsafe(sql.replaceAll("{s}", S()));

  before(async () => {
    await h.start();
    await q(`
      INSERT INTO {s}."User" ("id","name","email","passwordHash","role","isActive","createdAt","updatedAt")
      SELECT 'u' || g, 'User ' || md5(g::text), md5(g::text || 'x') || '@example.com', 'x', 'EMPLOYEE', true,
             timestamp '2024-01-01' + (g * interval '1 minute'), now()
        FROM generate_series(1, ${USERS}) g`);
    await q(`
      INSERT INTO {s}."Attendance" ("id","userId","workDate","checkInAt","checkOutAt","createdAt")
      SELECT 'a' || g, CASE WHEN g <= ${HEAVY_USER_ROWS} THEN 'u1' ELSE 'u' || (1 + (g % ${USERS})) END,
             date '2025-01-01' + ((g % 700)::int), ts, ts + interval '8 hours', now()
        FROM (SELECT g, timestamp '2025-01-01 08:00' + (g * interval '2 minutes') AS ts FROM generate_series(1, ${ATTENDANCE}) g) s`);
    // After a bulk load a GIN index still has a "pending list" that every query has to read, which makes the planner distrust the
    // index; VACUUM (what autovacuum does in production) merges it. ANALYZE refreshes the statistics.
    await q(`VACUUM (ANALYZE) {s}."User"`);
    await q(`VACUUM (ANALYZE) {s}."Attendance"`);
  });
  after(async () => {
    try {
      if (process.env.DB4_REPORT_PATH && report.length) {
        const lines = [
          "# DB-4: EXPLAIN (ANALYZE, BUFFERS) before and after",
          "",
          `Data: ${USERS.toLocaleString("en")} users, ${ATTENDANCE.toLocaleString("en")} attendance rows (one employee has ${HEAVY_USER_ROWS.toLocaleString("en")} of them). PostgreSQL ${report.version}.`,
          "Before = the index dropped inside a rolled-back transaction; after = the schema as the migrations create it. Time = best of 5 runs after a warm-up.",
          "",
          "| Query | Plan before | ms before | buffers before | Plan after | ms after | buffers after |",
          "|---|---|---|---|---|---|---|",
          ...report.map((r) => `| ${r.label} | ${r.before.summary} | ${r.before.ms} | ${r.before.buffers} | ${r.after.summary} | ${r.after.ms} | ${r.after.buffers} |`),
          "",
        ];
        fs.writeFileSync(process.env.DB4_REPORT_PATH, lines.join("\n"));
      }
    } finally {
      await h.stop();
    }
  });

  // ---- reading plans ------------------------------------------------------------------------------
  const nodes = (plan) => [plan, ...(plan.Plans ?? []).flatMap(nodes)];
  function describePlan(explain) {
    const top = explain[0];
    const all = nodes(top.Plan);
    return {
      types: all.map((n) => n["Node Type"]),
      indexes: all.map((n) => n["Index Name"]).filter(Boolean),
      ms: Number(top["Execution Time"].toFixed(2)),
      buffers: top.Plan["Shared Hit Blocks"] + top.Plan["Shared Read Blocks"],
      summary: [...new Set(all.map((n) => n["Node Type"] + (n["Index Name"] ? ` (${n["Index Name"]})` : "")))].join(" > "),
    };
  }
  async function explain(db, sql) {
    const rows = await db.$queryRawUnsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql.replaceAll("{s}", S())}`);
    return rows[0]["QUERY PLAN"];
  }
  // best of five after a warm-up (the plan is identical every time; the fastest run has the least noise)
  async function measure(db, sql) {
    await explain(db, sql);
    const runs = [];
    for (let i = 0; i < 5; i++) runs.push(describePlan(await explain(db, sql)));
    return runs.reduce((best, run) => (run.ms < best.ms ? run : best));
  }
  class Rollback extends Error {}
  async function withoutIndexes(names, sql) {
    let result;
    await prisma()
      .$transaction(async (tx) => {
        for (const name of names) await tx.$executeRawUnsafe(`DROP INDEX ${S()}."${name}"`);
        result = await measure(tx, sql);
        throw new Rollback();
      })
      .catch((err) => {
        if (!(err instanceof Rollback)) throw err;
      });
    return result;
  }

  // ---- the indexes exist ------------------------------------------------------------------------------
  describe("existence", () => {
    test("every index of DB-4 is in the schema, with the right definition", async () => {
      const rows = await prisma().$queryRaw`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = ${h.ctx.schema}`;
      const defs = Object.fromEntries(rows.map((r) => [r.indexname, r.indexdef]));
      assert.match(defs.Attendance_userId_checkInAt_idx, /\("userId", "checkInAt" DESC\)/);
      assert.match(defs.Attendance_checkInAt_idx, /\("checkInAt" DESC\)/);
      assert.match(defs.User_createdAt_idx, /\("createdAt" DESC\)/);
      assert.match(defs.User_name_trgm, /USING gin \(name public\.gin_trgm_ops\)/);
      assert.match(defs.User_email_trgm, /USING gin \(email public\.gin_trgm_ops\)/);
      assert.ok(defs.Attendance_userId_workDate_idx, "the older (userId, workDate) index is still there (date-range queries)");
      assert.ok(defs.Attendance_one_open_per_user, "and the protected partial unique index is untouched");
    });

    test("pg_trgm is installed in the public schema (not in the test schema), so the index definitions do not depend on search_path", async () => {
      const [ext] = await prisma().$queryRaw`SELECT e.extname, n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pg_trgm'`;
      assert.deepEqual({ ...ext }, { extname: "pg_trgm", nspname: "public" });
    });

    test("the seeded data has the size the measurements below assume", async () => {
      const [{ users, sessions, heavy }] = await prisma().$queryRawUnsafe(
        `SELECT (SELECT count(*) FROM ${S()}."User")::int AS users, (SELECT count(*) FROM ${S()}."Attendance")::int AS sessions, (SELECT count(*) FROM ${S()}."Attendance" WHERE "userId" = 'u1')::int AS heavy`,
      );
      assert.equal(users, USERS);
      assert.equal(sessions, ATTENDANCE);
      assert.ok(heavy >= HEAVY_USER_ROWS);
      const [{ version }] = await prisma().$queryRaw`SHOW server_version`.then((r) => [{ version: r[0].server_version }]);
      report.version = version;
    });
  });

  // ---- the plans ----------------------------------------------------------------------------------------
  // The SQL below is what Prisma sends for these requests (see src/modules/users and src/modules/attendance).
  const needle = crypto.createHash("md5").update("777").digest("hex").slice(0, 10); // the name of exactly one seeded user

  const cases = [
    {
      label: "User search: name or e-mail ILIKE '%text%' (GET /api/users?search=)",
      sql: `SELECT "id","name","email" FROM {s}."User" WHERE ("name" ILIKE '%${needle}%' OR "email" ILIKE '%${needle}%') ORDER BY "createdAt" DESC LIMIT 20`,
      drop: ["User_name_trgm", "User_email_trgm"],
      uses: ["User_name_trgm", "User_email_trgm"],
      without: /Seq Scan/,
    },
    {
      label: "User search, the matching COUNT(*)",
      sql: `SELECT count(*) FROM {s}."User" WHERE ("name" ILIKE '%${needle}%' OR "email" ILIKE '%${needle}%')`,
      drop: ["User_name_trgm", "User_email_trgm"],
      uses: ["User_name_trgm", "User_email_trgm"],
      without: /Seq Scan/,
    },
    {
      label: "User list, newest first (GET /api/users)",
      sql: `SELECT "id","name","email" FROM {s}."User" ORDER BY "createdAt" DESC LIMIT 20`,
      drop: ["User_createdAt_idx"],
      uses: ["User_createdAt_idx"],
      without: /Sort/,
    },
    {
      label: "My attendance, newest first (GET /api/attendance/me, employee with 20,000 rows)",
      sql: `SELECT "id","workDate","checkInAt","checkOutAt" FROM {s}."Attendance" WHERE "userId" = 'u1' ORDER BY "checkInAt" DESC LIMIT 20`,
      drop: ["Attendance_userId_checkInAt_idx"],
      uses: ["Attendance_userId_checkInAt_idx"],
      without: null, // without the index PostgreSQL walks the global checkInAt index and filters: slow for a user whose rows are old
    },
    {
      label: "Team attendance for ADMIN, newest first (GET /api/attendance)",
      sql: `SELECT "id","userId","checkInAt" FROM {s}."Attendance" ORDER BY "checkInAt" DESC LIMIT 20`,
      drop: ["Attendance_checkInAt_idx"],
      uses: ["Attendance_checkInAt_idx"],
      without: /Seq Scan|Sort/,
    },
  ];

  for (const c of cases) {
    test(`${c.label}: uses ${c.uses.join(" + ")}${c.without ? `; without them: ${c.without.source}` : ""}`, async () => {
      const after = await measure(prisma(), c.sql);
      const before = await withoutIndexes(c.drop, c.sql);
      report.push({ label: c.label, before, after });

      for (const index of c.uses) assert.ok(after.indexes.includes(index), `after: plan uses ${index} (plan: ${after.summary})`);
      assert.ok(!before.indexes.some((i) => c.drop.includes(i)), "before: the dropped indexes cannot be used");
      if (c.without) {
        assert.match(before.types.join(" > "), c.without, `before: ${before.summary}`);
        assert.doesNotMatch(after.types.join(" > "), c.without, `after: ${after.summary}`);
      }
      assert.ok(after.buffers < before.buffers, `reads fewer blocks with the index: ${after.buffers} < ${before.buffers}`);
    });
  }

  test("the indexes did not change the application's results (same rows with and without them)", async () => {
    const sql = `SELECT "id" FROM {s}."User" WHERE ("name" ILIKE '%${needle}%' OR "email" ILIKE '%${needle}%') ORDER BY "createdAt" DESC LIMIT 20`;
    const withIndex = await prisma().$queryRawUnsafe(sql.replaceAll("{s}", S()));
    let without;
    await prisma()
      .$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`DROP INDEX ${S()}."User_name_trgm"`);
        await tx.$executeRawUnsafe(`DROP INDEX ${S()}."User_email_trgm"`);
        without = await tx.$queryRawUnsafe(sql.replaceAll("{s}", S()));
        throw new Rollback();
      })
      .catch((err) => {
        if (!(err instanceof Rollback)) throw err;
      });
    assert.deepEqual(withIndex, without);
    assert.equal(withIndex.length, 1);
  });

  test("the rolled-back experiments left the schema as it was (all indexes still exist)", async () => {
    const names = (await prisma().$queryRaw`SELECT indexname FROM pg_indexes WHERE schemaname = ${h.ctx.schema}`).map((r) => r.indexname);
    for (const name of ["User_name_trgm", "User_email_trgm", "User_createdAt_idx", "Attendance_userId_checkInAt_idx", "Attendance_checkInAt_idx"]) {
      assert.ok(names.includes(name), name);
    }
  });

  test("through the real API: search, list and attendance return correct data on the big tables", async () => {
    const admin = await h.createUser("ADMIN");
    const search = await h.req(admin, "get", `/api/users?search=${needle}`);
    assert.equal(search.status, 200);
    assert.equal(search.body.data.length, 1);
    assert.equal(search.body.meta.total, 1);

    const list = await h.req(admin, "get", "/api/users?limit=5");
    assert.equal(list.status, 200);
    const created = list.body.data.map((u) => u.createdAt);
    assert.deepEqual([...created].sort().reverse(), created, "newest first");

    const team = await h.req(admin, "get", "/api/attendance?limit=5");
    assert.equal(team.status, 200);
    assert.equal(team.body.data.length, 5);
    const times = team.body.data.map((s) => s.checkInAt);
    assert.deepEqual([...times].sort().reverse(), times);
  });
});
