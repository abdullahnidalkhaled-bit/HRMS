const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { loadConfig } = require("../support/process");

const HOUR = 60 * 60 * 1000;

describe("attendance policy configuration (src/config/env.js)", () => {
  test("defaults: forgotten after 16 h, closed at check-in + 8 h", () => {
    const { ok, config } = loadConfig({});
    assert.ok(ok);
    assert.deepEqual(config.attendance, { staleAfterMs: 16 * HOUR, autoCloseAfterMs: 8 * HOUR });
  });

  test("both values are configurable (underscores allowed) and are converted to milliseconds", () => {
    const { ok, config } = loadConfig({ ATTENDANCE_STALE_AFTER_HOURS: "1_2", ATTENDANCE_AUTO_CLOSE_AFTER_HOURS: "9" });
    assert.ok(ok);
    assert.deepEqual(config.attendance, { staleAfterMs: 12 * HOUR, autoCloseAfterMs: 9 * HOUR });
  });

  test("the automatic check-out may equal the stale threshold but not exceed it", () => {
    assert.ok(loadConfig({ ATTENDANCE_STALE_AFTER_HOURS: "10", ATTENDANCE_AUTO_CLOSE_AFTER_HOURS: "10" }).ok);

    const { ok, stderr } = loadConfig({ ATTENDANCE_STALE_AFTER_HOURS: "6", ATTENDANCE_AUTO_CLOSE_AFTER_HOURS: "8" });
    assert.equal(ok, false);
    assert.match(stderr, /ATTENDANCE_AUTO_CLOSE_AFTER_HOURS must not be larger than ATTENDANCE_STALE_AFTER_HOURS/);
  });

  for (const name of ["ATTENDANCE_STALE_AFTER_HOURS", "ATTENDANCE_AUTO_CLOSE_AFTER_HOURS"]) {
    for (const raw of ["abc", "0", "-8", "1.5", "8h", "721", "99999999"]) {
      test(`${name}=${JSON.stringify(raw)} is refused at startup`, () => {
        const { ok, stderr } = loadConfig({ [name]: raw });
        assert.equal(ok, false);
        assert.ok(
          stderr.includes(`${name} must be a positive integer (hours) up to 720`),
          `unexpected error output: ${stderr}`,
        );
      });
    }
  }
});
