const path = require("node:path");
const { describe, test } = require("node:test");
const assert = require("node:assert/strict");

const ROOT = path.resolve(__dirname, "..", "..");
const audit = require(path.join(ROOT, "src/utils/audit"));
const requestContext = require(path.join(ROOT, "src/utils/requestContext"));

// SEC-5: what may end up in the audit trail is decided by code that has no database, so it is tested without one.
describe("audit snapshot: allowlist and redaction", () => {
  const user = {
    id: "u1",
    name: "Ada",
    email: "ada@example.com",
    role: "EMPLOYEE",
    isActive: true,
    orgUnitId: null,
    passwordHash: "scrypt$65536$8$1$aa$bb",
    tokenVersion: 3,
    mustChangePassword: false,
    createdAt: new Date("2026-01-01T00:00:00Z"),
  };

  test("only the allowed fields of an entity are copied", () => {
    assert.deepEqual(audit.snapshot("User", user), {
      name: "Ada",
      email: "ada@example.com",
      role: "EMPLOYEE",
      isActive: true,
      orgUnitId: null,
      mustChangePassword: false,
    });
  });

  test("secrets are dropped even when a caller passes them (hash, password, tokens, reset tokens, cookies)", () => {
    const hostile = {
      ...user,
      password: "Passw0rd-1",
      currentPassword: "Passw0rd-0",
      passwordHash: "x",
      resetToken: "t",
      tokenHash: "h",
      token: "jwt",
      authorization: "Bearer abc",
      cookie: "sid=1",
      secret: "s",
    };
    const text = JSON.stringify(audit.snapshot("User", hostile));
    for (const word of ["Passw0rd", "scrypt", "resetToken", "tokenHash", "Bearer", "sid=1", '"secret"', "jwt"]) {
      assert.ok(!text.includes(word), `${word} must not be in the snapshot: ${text}`);
    }
  });

  test("the allowlist itself never names a secret-looking field (a future edit cannot add one by accident)", () => {
    // passwordChanged and mustChangePassword are the deliberate exceptions: booleans that say THAT something happened
    for (const [entity, fields] of Object.entries(audit.ALLOWED_FIELDS)) {
      for (const field of fields) {
        if (field === "passwordChanged" || field === "mustChangePassword") continue;
        assert.ok(!/pass|token|secret|hash|authorization|cookie|credential/i.test(field), `${entity}.${field}`);
      }
    }
  });

  test("passwordChanged is kept (it is a boolean flag), a field called passwordHash is not, whatever the allowlist says", () => {
    const original = [...audit.ALLOWED_FIELDS.User];
    try {
      audit.ALLOWED_FIELDS.User.push("passwordHash", "resetToken", "tokenVersionSecret");
      const out = audit.snapshot("User", { name: "A", passwordChanged: true, passwordHash: "h", resetToken: "r", tokenVersionSecret: "s" });
      assert.deepEqual(out, { name: "A", passwordChanged: true });
    } finally {
      audit.ALLOWED_FIELDS.User.length = 0;
      audit.ALLOWED_FIELDS.User.push(...original);
    }
  });

  test("the two password FLAGS are kept only while they really are booleans (a password cannot be smuggled into one)", () => {
    assert.deepEqual(audit.snapshot("User", { passwordChanged: true, mustChangePassword: true }), { passwordChanged: true, mustChangePassword: true });
    assert.deepEqual(audit.snapshot("User", { passwordChanged: "Passw0rd-1", mustChangePassword: "scrypt$1$2" }), {});
  });

  test("dates become ISO strings, undefined fields are skipped, null is kept", () => {
    assert.deepEqual(audit.snapshot("Attendance", { checkInAt: new Date("2026-03-04T05:06:07.000Z"), checkOutAt: null, autoClosed: false, correctedAt: undefined, extra: 1 }), {
      checkInAt: "2026-03-04T05:06:07.000Z",
      checkOutAt: null,
      autoClosed: false,
    });
  });

  test("no row means no snapshot; an entity without an allowlist is a programming error, not an empty snapshot", () => {
    assert.equal(audit.snapshot("User", undefined), undefined);
    assert.equal(audit.snapshot("User", null), undefined);
    assert.throws(() => audit.snapshot("Invoice", { total: 1 }), /no field allowlist for entity "Invoice"/);
  });
});

describe("audit.record", () => {
  function fakeTx() {
    const calls = [];
    return { calls, auditLog: { create: async (args) => (calls.push(args), { id: "a1", ...args.data }) } };
  }

  test("it writes through the transaction client it was given, with the request id and actor of the current request", async () => {
    const tx = fakeTx();
    await requestContext.run({ requestId: "req-12345678", actorId: "admin-1" }, () =>
      audit.record(tx, { action: "ORG_UNIT_CREATED", entity: "OrgUnit", entityId: "o1", after: { name: "HQ", parentId: null, createdAt: new Date() } }),
    );
    assert.equal(tx.calls.length, 1);
    const data = tx.calls[0].data;
    assert.equal(data.requestId, "req-12345678");
    assert.equal(data.actorId, "admin-1");
    assert.deepEqual(data.after, { name: "HQ", parentId: null });
    assert.equal(data.before, undefined);
    assert.equal(data.subjectUserId, null);
    assert.equal(data.reason, null);
    assert.ok(data.createdAt instanceof Date);
  });

  test("outside a request (a job, a script) the actor and the request id are null, never undefined or stale", async () => {
    const tx = fakeTx();
    await audit.record(tx, { action: "X", entity: "User", entityId: "u1" });
    assert.equal(tx.calls[0].data.actorId, null);
    assert.equal(tx.calls[0].data.requestId, null);
  });

  test("an explicit actorId (even null = the system) wins over the request's actor", async () => {
    const tx = fakeTx();
    await requestContext.run({ requestId: "req-12345678", actorId: "admin-1" }, () =>
      audit.record(tx, { action: "X", entity: "User", entityId: "u1", actorId: null }),
    );
    assert.equal(tx.calls[0].data.actorId, null);
  });

  test("two requests running at the same time never see each other's request id or actor", async () => {
    const tx = fakeTx();
    const gap = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    await Promise.all(
      ["a", "b", "c", "d"].map((tag, i) =>
        requestContext.run({ requestId: `req-${tag}-0000`, actorId: `actor-${tag}` }, async () => {
          await gap(8 - i * 2);
          await audit.record(tx, { action: "X", entity: "User", entityId: tag });
        }),
      ),
    );
    for (const { data } of tx.calls) {
      assert.equal(data.requestId, `req-${data.entityId}-0000`);
      assert.equal(data.actorId, `actor-${data.entityId}`);
    }
  });

  test("a failure of the insert is NOT swallowed: the caller's transaction must fail with it", async () => {
    const tx = { auditLog: { create: async () => Promise.reject(new Error("insert failed")) } };
    await assert.rejects(audit.record(tx, { action: "X", entity: "User", entityId: "u1" }), /insert failed/);
  });
});
