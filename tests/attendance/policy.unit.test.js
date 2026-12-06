const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { describe, test } = require("node:test");
const assert = require("node:assert/strict");

// src/config/env.js reads .env from the cwd and needs a JWT secret: run from an empty directory.
const ROOT = path.resolve(__dirname, "..", "..");
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "hr-policy-")));
delete process.env.ATTENDANCE_STALE_AFTER_HOURS;
delete process.env.ATTENDANCE_AUTO_CLOSE_AFTER_HOURS;
process.env.JWT_SECRET = "t".repeat(48);
process.env.DATABASE_URL = "postgresql://nobody:nobody@127.0.0.1:1/none_test";
process.env.RATE_LIMIT_STORE = "memory";
process.env.NODE_ENV = "test";

const { isStale, staleBefore, autoCheckOutAt } = require(path.join(ROOT, "src/modules/attendance/attendance.policy"));
const { attendance } = require(path.join(ROOT, "src/config/env"));

const HOUR = 60 * 60 * 1000;
const policy = { staleAfterMs: 16 * HOUR, autoCloseAfterMs: 8 * HOUR };
const at = (iso) => new Date(iso);

describe("attendance policy (the rules for a forgotten session)", () => {
  test("the defaults are the audit's example: stale after 16 h, closed at check-in + 8 h", () => {
    assert.deepEqual(attendance, { staleAfterMs: 16 * HOUR, autoCloseAfterMs: 8 * HOUR });
  });

  test("a session is stale from the configured age on, not before", () => {
    const checkIn = at("2026-12-03T08:00:00.000Z");
    assert.equal(isStale(checkIn, at("2026-12-03T23:59:59.999Z"), policy), false, "15 h 59 m 59.999 s");
    assert.equal(isStale(checkIn, at("2026-12-04T00:00:00.000Z"), policy), true, "exactly 16 h");
    assert.equal(isStale(checkIn, at("2026-12-06T08:00:00.000Z"), policy), true, "three days later");
    assert.equal(isStale(checkIn, at("2026-12-03T08:00:00.000Z"), policy), false, "the same instant");
  });

  test("staleBefore is the oldest check-in that is still a normal open session", () => {
    const now = at("2026-12-06T12:00:00.000Z");
    assert.equal(staleBefore(now, policy).toISOString(), "2026-12-05T20:00:00.000Z");
    const edge = staleBefore(now, policy);
    assert.equal(isStale(edge, now, policy), true, "a session exactly at the cutoff is stale (the job uses <=)");
    assert.equal(isStale(new Date(edge.getTime() + 1), now, policy), false);
  });

  describe("automatic check-out", () => {
    const checkIn = at("2026-12-03T08:00:00.000Z");

    test("is check-in + the configured working time", () => {
      assert.equal(autoCheckOutAt(checkIn, at("2026-12-06T08:00:00.000Z"), policy).toISOString(), "2026-12-03T16:00:00.000Z");
    });

    test("is never after the moment the system closes the session", () => {
      const closedAt = at("2026-12-03T11:00:00.000Z"); // only 3 h later (possible with unusual settings)
      assert.equal(autoCheckOutAt(checkIn, closedAt, policy).toISOString(), closedAt.toISOString());
    });

    test("is never before the check-in, whatever the clocks say", () => {
      const skewed = at("2026-12-03T07:59:00.000Z"); // a clock behind the check-in
      assert.equal(autoCheckOutAt(checkIn, skewed, policy).toISOString(), checkIn.toISOString());
    });

    test("does not mutate its inputs", () => {
      const a = new Date(checkIn);
      const b = at("2026-12-06T08:00:00.000Z");
      autoCheckOutAt(a, b, policy);
      assert.equal(a.getTime(), checkIn.getTime());
      assert.equal(b.toISOString(), "2026-12-06T08:00:00.000Z");
    });
  });
});
