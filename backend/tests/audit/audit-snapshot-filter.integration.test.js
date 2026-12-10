// The SECOND layer of what may enter an audit row (utils/audit.js): the deny pattern. The first layer - an allow-list per entity - holds today no field whose name looks like a secret
// (except two yes/no flags), so the second layer never fires for the real entities and no behaviour of the application could show it. This file proves it on its own: an entity whose
// allow-list WRONGLY names credentials still never gets them into an audit row (Phase 7: a mutation that removed this layer was not caught by any test). Needs TEST_DATABASE_URL.
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");

describe("the deny pattern of the audit snapshot", () => {
  let audit;
  before(async () => {
    await h.start();
    audit = require("../../src/utils/audit");
  });
  after(h.stop);

  test("a field whose NAME looks like a secret is dropped even when an allow-list names it; the other fields are kept", () => {
    audit.ALLOWED_FIELDS.Probe = ["name", "passwordHash", "password", "apiToken", "resetToken", "clientSecret", "authorization", "cookie", "credentials", "role"];
    try {
      const row = { name: "Ada", passwordHash: "scrypt$x", password: "Passw0rd-1", apiToken: "t", resetToken: "r", clientSecret: "s", authorization: "Bearer x", cookie: "c", credentials: "u:p", role: "ADMIN" };
      assert.deepEqual(audit.snapshot("Probe", row), { name: "Ada", role: "ADMIN" });
    } finally {
      delete audit.ALLOWED_FIELDS.Probe;
    }
  });

  test("the two yes/no flags that have 'password' in their name are kept ONLY while they are really booleans", () => {
    assert.deepEqual(audit.snapshot("User", { passwordChanged: true, mustChangePassword: false, name: "Ada" }), { name: "Ada", passwordChanged: true, mustChangePassword: false });
    assert.deepEqual(audit.snapshot("User", { passwordChanged: "Passw0rd-1", mustChangePassword: "scrypt$x", name: "Ada" }), { name: "Ada" }, "a string in a flag's place is a credential, not a flag");
  });

  test("a field that is not in the allow-list never appears, and an entity without a list is an error rather than a free-for-all", () => {
    assert.deepEqual(audit.snapshot("User", { name: "Ada", email: "ada@example.com", passwordHash: "scrypt$x", tokenVersion: 3, anything: "else" }), { name: "Ada", email: "ada@example.com" });
    assert.throws(() => audit.snapshot("NoSuchEntity", { name: "x" }), /no field allowlist/);
    assert.equal(audit.snapshot("User", undefined), undefined);
  });
});
