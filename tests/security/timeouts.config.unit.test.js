const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { loadConfig } = require("../support/process");

const NAMES = ["HEADER_TIMEOUT", "REQUEST_TIMEOUT"];

describe("HEADER_TIMEOUT / REQUEST_TIMEOUT parsing (src/config/env.js)", () => {
  test("underscore separated values become real numbers", () => {
    const { ok, config } = loadConfig({ HEADER_TIMEOUT: "30_000", REQUEST_TIMEOUT: "20_000" });
    assert.ok(ok);
    assert.strictEqual(config.HEADER_TIMEOUT, 30000);
    assert.strictEqual(config.REQUEST_TIMEOUT, 20000);
  });

  test("plain digits, several underscore groups and the upper bound are accepted", () => {
    for (const [raw, expected] of [
      ["1000", 1000],
      ["1_000_000", 1000000],
      ["2147483647", 2147483647],
    ]) {
      const { ok, config } = loadConfig({ HEADER_TIMEOUT: raw, REQUEST_TIMEOUT: raw });
      assert.ok(ok, `${raw} should be accepted`);
      assert.strictEqual(config.HEADER_TIMEOUT, expected);
      assert.strictEqual(config.REQUEST_TIMEOUT, expected);
    }
  });

  test("missing variables use the defaults", () => {
    const { ok, config } = loadConfig({});
    assert.ok(ok);
    assert.strictEqual(config.HEADER_TIMEOUT, 20000);
    assert.strictEqual(config.REQUEST_TIMEOUT, 30000);
  });

  test("empty variables use the defaults", () => {
    const { ok, config } = loadConfig({ HEADER_TIMEOUT: "", REQUEST_TIMEOUT: "" });
    assert.ok(ok);
    assert.strictEqual(config.HEADER_TIMEOUT, 20000);
    assert.strictEqual(config.REQUEST_TIMEOUT, 30000);
  });

  test("the parsed values are numbers, never strings", () => {
    const { config } = loadConfig({ HEADER_TIMEOUT: "20_000", REQUEST_TIMEOUT: "30_000" });
    assert.strictEqual(typeof config.HEADER_TIMEOUT, "number");
    assert.strictEqual(typeof config.REQUEST_TIMEOUT, "number");
  });

  // Each of these used to be passed straight to Node, which then silently disabled the timeout.
  const INVALID = [
    "abc",
    "0",
    "-1000",
    "1.5",
    "1e3",
    "0x10",
    "_1000",
    "1000_",
    "1__000",
    " ",
    "Infinity",
    "2147483648", // Node truncates to 32 bits: 2**32 + 1000 would silently become 1000
    "99999999999",
  ];

  for (const name of NAMES) {
    for (const raw of INVALID) {
      test(`${name}=${JSON.stringify(raw)} is rejected at startup`, () => {
        const { ok, stderr } = loadConfig({ [name]: raw });
        assert.strictEqual(ok, false, "the process must not start");
        assert.match(stderr, new RegExp(`${name} must be a positive integer \\(ms\\)`));
      });
    }
  }
});
