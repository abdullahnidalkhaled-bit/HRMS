const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");

// PATCH /api/attendance/:id : ADMIN corrects a session, always with a reason, always with an audit record.
describe("attendance correction by an ADMIN", () => {
  before(h.start);
  after(h.stop);
  beforeEach(h.reset);


  const REASON = "Forgot to check out, confirmed by the team lead";
  const patch = (user, id, body) => h.call(user.token, "PATCH", `/api/attendance/${id}`, body);
  const auditRows = () => h.ctx.prisma.auditLog.findMany({ orderBy: { createdAt: "asc" } });
  const reload = (id) => h.ctx.prisma.attendance.findUnique({ where: { id } });
  const plus = (session, hours) => new Date(session.checkInAt.getTime() + hours * h.HOUR).toISOString();

  async function setup() {
    const admin = await h.createUser("ADMIN");
    const employee = await h.createUser("EMPLOYEE");
    const forgotten = await h.seedSession(employee, { checkedInHoursAgo: 30 }); // still open
    return { admin, employee, forgotten };
  }

  describe("what an ADMIN can do", () => {
    test("10. closes a session that was left open", async () => {
      const { admin, forgotten } = await setup();
      const res = await patch(admin, forgotten.id, { checkOutAt: plus(forgotten, 9), reason: REASON });

      assert.equal(res.status, 200);
      assert.equal(res.body.id, forgotten.id);
      assert.equal(res.body.checkOutAt, plus(forgotten, 9));
      assert.equal(res.body.autoClosed, false);
      assert.ok(res.body.correctedAt, "marked as corrected by an admin");

      const row = await reload(forgotten.id);
      assert.equal(row.checkOutAt.toISOString(), plus(forgotten, 9));
      assert.equal(row.checkInAt.getTime(), forgotten.checkInAt.getTime(), "check-in untouched");
      assert.ok(row.correctedAt);
    });

    test("corrects an automatic closure: it stops being flagged as automatic and shows who verified it", async () => {
      const admin = await h.createUser("ADMIN");
      const employee = await h.createUser("EMPLOYEE");
      const auto = await h.seedSession(employee, { checkedInHoursAgo: 60, workedHours: 8, autoClosed: true });

      const res = await patch(admin, auto.id, { checkOutAt: plus(auto, 10), reason: REASON });
      assert.equal(res.status, 200);
      const row = await reload(auto.id);
      assert.equal(row.autoClosed, false, "an admin correction is distinguishable from an automatic closure");
      assert.ok(row.correctedAt);

      // confirming the automatic value as it is counts as a correction too
      const second = await h.seedSession(employee, { checkedInHoursAgo: 20, workedHours: 8, autoClosed: true });
      const confirm = await patch(admin, second.id, { checkOutAt: plus(second, 8), reason: "Checked with the employee" });
      assert.equal(confirm.status, 200);
      assert.equal((await reload(second.id)).autoClosed, false);
    });

    test("rejects a change that changes nothing", async () => {
      const admin = await h.createUser("ADMIN");
      const employee = await h.createUser("EMPLOYEE");
      const normal = await h.seedSession(employee, { checkedInHoursAgo: 20, workedHours: 8 });
      const res = await patch(admin, normal.id, { checkOutAt: plus(normal, 8), reason: REASON });
      assert.equal(res.status, 400);
      assert.equal(res.body.error.message, "Nothing to update");
      assert.equal((await auditRows()).length, 0);
    });
  });

  describe("validation", () => {
    test("11. a reason is required (missing, blank, or too short)", async () => {
      const { admin, forgotten } = await setup();
      for (const body of [
        { checkOutAt: plus(forgotten, 9) },
        { checkOutAt: plus(forgotten, 9), reason: "" },
        { checkOutAt: plus(forgotten, 9), reason: "      " },
        { checkOutAt: plus(forgotten, 9), reason: "ok" },
      ]) {
        const res = await patch(admin, forgotten.id, body);
        assert.equal(res.status, 400, JSON.stringify(body));
        assert.equal(res.body.error.code, "VALIDATION_ERROR");
        assert.ok(res.body.error.details.some((d) => d.field === "reason"));
      }
      assert.equal((await reload(forgotten.id)).checkOutAt, null, "nothing changed");
      assert.equal((await auditRows()).length, 0, "nothing logged");
    });

    test("unknown fields, a missing checkOutAt and a malformed id are rejected", async () => {
      const { admin, employee, forgotten } = await setup();
      const base = { checkOutAt: plus(forgotten, 9), reason: REASON };
      for (const body of [{ ...base, userId: employee.id }, { ...base, checkInAt: plus(forgotten, 1) }, { reason: REASON }, {}]) {
        assert.equal((await patch(admin, forgotten.id, body)).status, 400, JSON.stringify(body));
      }
      assert.equal((await patch(admin, "not-a-uuid", base)).status, 400);
    });

    test("15. invalid timestamps are rejected and change nothing", async () => {
      const { admin, forgotten } = await setup();
      const future = new Date(Date.now() + h.HOUR).toISOString();
      const beforeCheckIn = new Date(forgotten.checkInAt.getTime() - 1000).toISOString();

      for (const checkOutAt of ["yesterday", "2026-12-06T10:00:00", "2026-13-40T10:00:00Z", 12345, null]) {
        const res = await patch(admin, forgotten.id, { checkOutAt, reason: REASON });
        assert.equal(res.status, 400, String(checkOutAt));
        assert.equal(res.body.error.code, "VALIDATION_ERROR");
      }

      const early = await patch(admin, forgotten.id, { checkOutAt: beforeCheckIn, reason: REASON });
      assert.equal(early.status, 400);
      assert.equal(early.body.error.code, "INVALID_ATTENDANCE_INTERVAL");

      const late = await patch(admin, forgotten.id, { checkOutAt: future, reason: REASON });
      assert.equal(late.status, 400);
      assert.equal(late.body.error.code, "INVALID_ATTENDANCE_INTERVAL");

      assert.equal((await reload(forgotten.id)).checkOutAt, null);
      assert.equal((await auditRows()).length, 0);
    });

    test("a correction cannot overlap the employee's next session", async () => {
      const admin = await h.createUser("ADMIN");
      const employee = await h.createUser("EMPLOYEE");
      const first = await h.seedSession(employee, { checkedInHoursAgo: 50, workedHours: 6 });
      const next = await h.seedSession(employee, { checkedInHoursAgo: 30, workedHours: 6 });

      const overlapping = await patch(admin, first.id, { checkOutAt: plus(first, 21), reason: REASON }); // 29 h ago: after the next check-in
      assert.equal(overlapping.status, 400);
      assert.equal(overlapping.body.error.code, "INVALID_ATTENDANCE_INTERVAL");
      assert.equal(overlapping.body.error.details.nextCheckInAt, next.checkInAt.toISOString());

      const touching = await patch(admin, first.id, { checkOutAt: next.checkInAt.toISOString(), reason: REASON });
      assert.equal(touching.status, 200, "ending exactly when the next one starts is fine");
    });
  });

  describe("who may do it", () => {
    test("12-13. an EMPLOYEE (even for their own record) and a MANAGER get 403; anonymous gets 401", async () => {
      const { employee, forgotten } = await setup();
      const unit = await h.ctx.prisma.orgUnit.create({ data: { name: "Ops" } });
      const manager = await h.createUser("MANAGER", unit.id);
      await h.ctx.prisma.user.update({ where: { id: employee.id }, data: { orgUnitId: unit.id } });
      const body = { checkOutAt: plus(forgotten, 9), reason: REASON };

      for (const user of [employee, manager]) {
        const res = await patch(user, forgotten.id, body);
        assert.equal(res.status, 403, user.role);
        assert.equal(res.body.error.code, "FORBIDDEN");
      }
      assert.equal((await h.call(null, "PATCH", `/api/attendance/${forgotten.id}`, body)).status, 401);

      assert.equal((await reload(forgotten.id)).checkOutAt, null, "nothing changed");
      assert.equal((await auditRows()).length, 0);
    });

    test("an unknown attendance id is a 404", async () => {
      const { admin, forgotten } = await setup();
      const res = await patch(admin, "3f8d9c1e-5b7a-4e2f-9a6b-1c2d3e4f5a6b", { checkOutAt: plus(forgotten, 9), reason: REASON });
      assert.equal(res.status, 404);
      assert.equal(res.body.error.code, "NOT_FOUND");
    });
  });

  describe("audit trail", () => {
    test("16-17. every correction is logged with who, whom, what changed (before/after), why and when", async () => {
      const { admin, employee, forgotten } = await setup();
      const startedAt = Date.now();
      const res = await patch(admin, forgotten.id, { checkOutAt: plus(forgotten, 9), reason: `  ${REASON}  ` });
      assert.equal(res.status, 200);

      const [entry, ...others] = await auditRows();
      assert.equal(others.length, 0, "exactly one entry");
      assert.equal(entry.actorId, admin.id, "who");
      assert.equal(entry.subjectUserId, employee.id, "whose attendance");
      assert.equal(entry.entity, "Attendance");
      assert.equal(entry.entityId, forgotten.id);
      assert.equal(entry.action, "ATTENDANCE_CORRECTED");
      assert.equal(entry.reason, REASON, "the reason, trimmed");
      assert.ok(entry.createdAt.getTime() >= startedAt - 1000 && entry.createdAt.getTime() <= Date.now() + 1000, "when");

      const checkIn = forgotten.checkInAt.toISOString();
      assert.deepEqual(entry.before, { checkInAt: checkIn, checkOutAt: null, autoClosed: false, correctedAt: null });
      assert.equal(entry.after.checkInAt, checkIn);
      assert.equal(entry.after.checkOutAt, plus(forgotten, 9));
      assert.equal(entry.after.autoClosed, false);
      assert.ok(entry.after.correctedAt);

      // a second correction starts from the first one's result
      const again = await patch(admin, forgotten.id, { checkOutAt: plus(forgotten, 7), reason: "Employee says they left at 7" });
      assert.equal(again.status, 200);
      const [, second] = await auditRows();
      assert.deepEqual(second.before, entry.after);
      assert.equal(second.after.checkOutAt, plus(forgotten, 7));
    });

    test("18. the update and its audit record are atomic: if the log cannot be written, the correction is undone", async () => {
      const { admin, forgotten } = await setup();
      await h.ctx.prisma.$executeRawUnsafe(
        `CREATE FUNCTION test_block_audit() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'audit insert blocked by test'; END $$ LANGUAGE plpgsql`,
      );
      await h.ctx.prisma.$executeRawUnsafe(
        `CREATE TRIGGER test_block_audit BEFORE INSERT ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION test_block_audit()`,
      );
      try {
        const res = await patch(admin, forgotten.id, { checkOutAt: plus(forgotten, 9), reason: REASON });
        assert.equal(res.status, 500);
        assert.equal(res.body.error.code, "INTERNAL_ERROR");
      } finally {
        await h.ctx.prisma.$executeRawUnsafe(`DROP TRIGGER test_block_audit ON "AuditLog"`);
        await h.ctx.prisma.$executeRawUnsafe(`DROP FUNCTION test_block_audit()`);
      }
      const row = await reload(forgotten.id);
      assert.equal(row.checkOutAt, null, "the attendance change was rolled back");
      assert.equal(row.correctedAt, null);
      assert.equal((await auditRows()).length, 0, "no partial audit entry");
    });

    test("18b. ... and the other way round: if the transaction fails at COMMIT, the audit entry disappears too", async () => {
      const { admin, forgotten } = await setup();
      const { prisma } = h.ctx;
      // a deferred constraint trigger raises only when the transaction commits, i.e. AFTER the audit row was inserted
      await prisma.$executeRawUnsafe(
        `CREATE FUNCTION test_fail_at_commit() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'commit rejected by test'; END $$ LANGUAGE plpgsql`,
      );
      await prisma.$executeRawUnsafe(
        `CREATE CONSTRAINT TRIGGER test_fail_at_commit AFTER UPDATE ON "Attendance" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION test_fail_at_commit()`,
      );
      try {
        const res = await patch(admin, forgotten.id, { checkOutAt: plus(forgotten, 9), reason: REASON });
        assert.equal(res.status, 500);
      } finally {
        await prisma.$executeRawUnsafe(`DROP TRIGGER test_fail_at_commit ON "Attendance"`);
        await prisma.$executeRawUnsafe(`DROP FUNCTION test_fail_at_commit()`);
      }
      assert.equal((await reload(forgotten.id)).checkOutAt, null, "the attendance change was not kept");
      assert.equal((await auditRows()).length, 0, "and no audit entry claims a change that did not happen");
    });
  });

  describe("concurrency", () => {
    test("two admins correcting the same record: no lost update, and the audit trail is a consistent chain", async () => {
      const { admin, forgotten } = await setup();
      const admin2 = await h.createUser("ADMIN");

      const results = await Promise.all([
        patch(admin, forgotten.id, { checkOutAt: plus(forgotten, 9), reason: "First admin" }),
        patch(admin2, forgotten.id, { checkOutAt: plus(forgotten, 10), reason: "Second admin" }),
      ]);
      const ok = results.filter((r) => r.status === 200);
      const conflicts = results.filter((r) => r.status === 409);
      assert.ok(ok.length >= 1, "at least one correction goes through");
      assert.equal(ok.length + conflicts.length, 2, "the other one either also applied afterwards or was told to reload");
      for (const c of conflicts) assert.equal(c.body.error.code, "CONFLICT");

      const trail = await auditRows();
      assert.equal(trail.length, ok.length, "one audit entry per successful correction, none for the refused one");
      // follow the before -> after links instead of trusting timestamps: the first entry started from the open session
      const chain = [trail.find((entry) => entry.before.checkOutAt === null)];
      assert.ok(chain[0], "one entry starts from the original state");
      if (trail.length === 2) {
        chain.push(trail.find((entry) => entry !== chain[0]));
        assert.deepEqual(chain[1].before, chain[0].after, "the second started from the first's result");
        assert.ok(chain[1].createdAt >= chain[0].createdAt, "and it was logged after it");
      }
      assert.equal((await reload(forgotten.id)).checkOutAt.toISOString(), chain.at(-1).after.checkOutAt, "the row holds the last audited value");
    });

    test("two admins who both read the same state: exactly one wins, the other is told to reload (no lost update)", async () => {
      const { admin, forgotten } = await setup();
      const admin2 = await h.createUser("ADMIN");
      const { prisma } = h.ctx;
      // Make every UPDATE of an attendance row slow, so the second admin has certainly READ the old state
      // before the first one has written. That makes the interleaving deterministic instead of lucky.
      await prisma.$executeRawUnsafe(
        `CREATE FUNCTION test_slow_update() RETURNS trigger AS $$ BEGIN PERFORM pg_sleep(0.5); RETURN NEW; END $$ LANGUAGE plpgsql`,
      );
      await prisma.$executeRawUnsafe(
        `CREATE TRIGGER test_slow_update BEFORE UPDATE ON "Attendance" FOR EACH ROW EXECUTE FUNCTION test_slow_update()`,
      );
      let first;
      let second;
      try {
        first = patch(admin, forgotten.id, { checkOutAt: plus(forgotten, 9), reason: "First admin" });
        await new Promise((resolve) => setTimeout(resolve, 150));
        second = await patch(admin2, forgotten.id, { checkOutAt: plus(forgotten, 10), reason: "Second admin" });
        first = await first;
      } finally {
        await prisma.$executeRawUnsafe(`DROP TRIGGER test_slow_update ON "Attendance"`);
        await prisma.$executeRawUnsafe(`DROP FUNCTION test_slow_update()`);
      }

      assert.equal(first.status, 200, "the first admin's correction is applied");
      assert.equal(second.status, 409, "the second one acted on a state that no longer exists");
      assert.equal(second.body.error.code, "CONFLICT");
      assert.equal((await reload(forgotten.id)).checkOutAt.toISOString(), plus(forgotten, 9), "the first value survived");
      const trail = await auditRows();
      assert.equal(trail.length, 1, "no audit entry for the refused correction");
      assert.equal(trail[0].actorId, admin.id);
    });

    test("an admin correction racing the employee's own check-out never corrupts the record", async () => {
      const admin = await h.createUser("ADMIN");
      const employee = await h.createUser("EMPLOYEE");
      const open = await h.seedSession(employee, { checkedInHoursAgo: 3 });
      const adminValue = plus(open, 2);

      const [correction, checkout] = await Promise.all([
        patch(admin, open.id, { checkOutAt: adminValue, reason: REASON }),
        h.call(employee.token, "POST", "/api/attendance/check-out"),
      ]);

      const row = await reload(open.id);
      assert.ok(row.checkOutAt, "closed exactly once");
      assert.ok(row.checkOutAt >= row.checkInAt);
      const trail = await auditRows();
      assert.equal(trail.length, correction.status === 200 ? 1 : 0, "an audit entry exists only for an applied correction");
      if (correction.status === 200) {
        assert.equal(row.checkOutAt.toISOString(), adminValue, "the admin's value is final");
        assert.ok(checkout.status === 200 || checkout.status === 409);
      } else {
        assert.equal(correction.status, 409);
        assert.equal(checkout.status, 200);
        assert.equal(row.correctedAt, null);
      }
    });
  });
});
