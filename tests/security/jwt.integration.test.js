const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { claims, decode, forge, sign, b64, nowSeconds } = require("../support/jwt");

// Hand-written JWT authentication, attacked over HTTP. The invariant of every "bad token" test: the request
// is answered 401 on EVERY kind of endpoint and nothing in the database changes.
describe("JWT security", () => {
  before(h.start);
  after(h.stop);
  beforeEach(h.reset);

  const PROTECTED = [
    ["get", "/api/auth/me"],
    ["get", "/api/users"],
    ["get", "/api/org-units/tree"],
    ["post", "/api/attendance/check-in"],
  ];

  async function expectRejected(token, label) {
    const before = await h.snapshot();
    for (const [method, route] of PROTECTED) {
      const res = await h.call(token, method, route);
      assert.equal(res.status, 401, `${label}: ${method.toUpperCase()} ${route} answered ${res.status}`);
      assert.equal(res.body.error.code, "UNAUTHENTICATED");
    }
    assert.equal(await h.snapshot(), before, `${label}: nothing was changed`);
  }

  test("a valid token is accepted, and it expires after the configured time", async () => {
    const admin = await h.createUser("ADMIN", null, { password: "Passw0rd-1" });
    assert.equal((await h.call(admin.token, "get", "/api/auth/me")).status, 200);
    assert.equal((await h.call(forge(claims(admin.id, 60), { secret: h.JWT_SECRET }), "get", "/api/users")).status, 200);

    const login = await h.req(null, "post", "/api/auth/login", { email: admin.email, password: "Passw0rd-1" });
    const payload = decode(login.body.token);
    assert.equal(payload.sub, admin.id);
    assert.equal(payload.exp - payload.iat, 3600, "one hour by default (TOKEN_TTL_SECONDS)");
  });

  describe("missing or unusable Authorization headers", () => {
    test("no header, wrong scheme, no token, wrong case, token in the URL", async () => {
      const admin = await h.createUser("ADMIN");
      const good = admin.token;
      for (const header of [undefined, "", "Bearer", "Bearer ", `Basic ${good}`, `Token ${good}`, good, `bearer ${good}`, `BEARER ${good}`, `Bearer  ${good}`]) {
        let r = h.ctx.api.get("/api/users");
        if (header !== undefined) r = r.set("Authorization", header);
        assert.equal((await r).status, 401, JSON.stringify(header));
      }
      assert.equal((await h.ctx.api.get(`/api/users?token=${good}&access_token=${good}`)).status, 401, "a token in the query string is ignored");
      assert.equal((await h.ctx.api.get("/api/users").set("Cookie", `token=${good}`)).status, 401, "a token in a cookie is ignored");
    });
  });

  describe("malformed tokens", () => {
    test("garbage never grants access", async () => {
      const admin = await h.createUser("ADMIN");
      const [head, body, signature] = admin.token.split(".");
      const malformed = [
        ["empty", ""],
        ["one segment", "abc"],
        ["two segments", `${head}.${body}`],
        ["four segments", `${admin.token}.extra`],
        ["only dots", "..."],
        ["empty segments", `${head}..`],
        ["no signature", `${head}.${body}.`],
        ["not base64url", "!!!.@@@.###"],
        ["payload is not JSON", `${head}.${b64("not json")}.${sign(`${head}.${b64("not json")}`, h.JWT_SECRET)}`],
        ["payload is a JSON string", `${head}.${b64('"admin"')}.${sign(`${head}.${b64('"admin"')}`, h.JWT_SECRET)}`],
        ["payload is null", `${head}.${b64("null")}.${sign(`${head}.${b64("null")}`, h.JWT_SECRET)}`],
        ["very long junk", "a".repeat(5000)],
        ["whitespace", `${head} .${body}.${signature}`],
      ];
      for (const [label, token] of malformed) await expectRejected(token, label);
    });
  });

  describe("tampering", () => {
    test("a modified signature is rejected", async () => {
      const admin = await h.createUser("ADMIN");
      const [head, body, signature] = admin.token.split(".");
      const flipped = `${signature.slice(0, -1)}${signature.at(-1) === "A" ? "B" : "A"}`;
      await expectRejected(`${head}.${body}.${flipped}`, "last character changed");
      await expectRejected(`${head}.${body}.${signature.slice(0, -2)}`, "truncated signature");
      await expectRejected(`${head}.${body}.${signature}${signature}`, "doubled signature");
    });

    test("a token signed with another secret is rejected", async () => {
      const admin = await h.createUser("ADMIN");
      await expectRejected(forge(claims(admin.id), { secret: "x".repeat(48) }), "wrong secret");
      await expectRejected(forge(claims(admin.id), { secret: "" }), "empty secret");
    });

    test("an employee cannot become an admin by editing the payload and keeping the old signature", async () => {
      const admin = await h.createUser("ADMIN");
      const employee = await h.createUser("EMPLOYEE");
      const [head, , signature] = employee.token.split(".");
      const forgedBody = b64({ ...decode(employee.token), sub: admin.id });
      await expectRejected(`${head}.${forgedBody}.${signature}`, "payload swapped");

      const longer = b64({ ...decode(employee.token), exp: nowSeconds() + 10 ** 9 });
      await expectRejected(`${head}.${longer}.${signature}`, "expiry extended");
    });

    test("other algorithms are refused: none, HS512, extra header fields", async () => {
      const admin = await h.createUser("ADMIN");
      const payload = claims(admin.id);
      await expectRejected(`${b64({ alg: "none", typ: "JWT" })}.${b64(payload)}.`, "alg none, empty signature");
      await expectRejected(`${b64({ alg: "none", typ: "JWT" })}.${b64(payload)}.${sign("x", h.JWT_SECRET)}`, "alg none, some signature");
      await expectRejected(`${b64({ alg: "None", typ: "JWT" })}.${b64(payload)}.`, "alg None");
      await expectRejected(forge(payload, { secret: h.JWT_SECRET, header: { alg: "HS512", typ: "JWT" }, algorithm: "sha512" }), "HS512 with a correct signature");
      await expectRejected(forge(payload, { secret: h.JWT_SECRET, header: { alg: "HS256", typ: "JWT", kid: "1" } }), "extra header field");
      await expectRejected(forge(payload, { secret: h.JWT_SECRET, header: { typ: "JWT", alg: "HS256" } }), "header fields in another order");
    });
  });

  describe("claims", () => {
    test("expired tokens are rejected (also at the exact second of expiry)", async () => {
      const admin = await h.createUser("ADMIN");
      await expectRejected(forge(claims(admin.id, -10), { secret: h.JWT_SECRET }), "expired 10 s ago");
      await expectRejected(forge(claims(admin.id, -86400), { secret: h.JWT_SECRET }), "expired a day ago");
      await expectRejected(forge(claims(admin.id, 0), { secret: h.JWT_SECRET }), "exp == now");
    });

    test("a correctly signed token with an invalid or unknown subject is rejected", async () => {
      const ghost = "3f8d9c1e-5b7a-4e2f-9a6b-1c2d3e4f5a6b";
      for (const [label, sub] of [
        ["missing", undefined],
        ["null", null],
        ["a number", 12345],
        ["an array", ["x"]],
        ["an object", { id: ghost }],
        ["empty", ""],
        ["an unknown user id", ghost],
        ["SQL in the id", "' OR '1'='1"],
        ["a very long id", "x".repeat(10_000)],
      ]) {
        // every other claim is correct, so the subject is the only reason to refuse the token
        await expectRejected(forge(claims(ghost, 600, { sub }), { secret: h.JWT_SECRET }), `sub ${label}`);
      }
    });

    // SEC-2 (the gaps that used to be listed here as TODO are closed; the full matrix is tests/security/token-claims.*)
    test("a signed token WITHOUT a numeric expiry is refused", async () => {
      const admin = await h.createUser("ADMIN");
      await expectRejected(forge(claims(admin.id, 600, { exp: undefined }), { secret: h.JWT_SECRET }), "no exp");
      await expectRejected(forge(claims(admin.id, 600, { exp: "never" }), { secret: h.JWT_SECRET }), "exp is text");
    });

    test("old tokens stop working after a password change, and a new login works", async () => {
      const user = await h.createUser("EMPLOYEE", null, { password: "Passw0rd-1" });
      const patch = await h.req(user, "patch", `/api/users/${user.id}`, { password: "Another-pass-1", currentPassword: "Passw0rd-1" });
      assert.equal(patch.status, 200);
      assert.equal((await h.call(user.token, "get", "/api/auth/me")).status, 401);

      const login = await h.req(null, "post", "/api/auth/login", { email: user.email, password: "Another-pass-1" });
      assert.equal(login.status, 200);
      assert.equal((await h.call(login.body.token, "get", "/api/auth/me")).status, 200);
    });
  });

  describe("the user behind the token", () => {
    test("a deactivated user's token stops working at once, on every endpoint", async () => {
      const user = await h.createUser("MANAGER", null, { isActive: false });
      await expectRejected(user.token, "inactive from the start");
    });

    test("deactivating a user through the API revokes their existing token immediately", async () => {
      const admin = await h.createUser("ADMIN");
      const user = await h.createUser("EMPLOYEE");
      assert.equal((await h.call(user.token, "get", "/api/auth/me")).status, 200);

      assert.equal((await h.req(admin, "delete", `/api/users/${user.id}`)).status, 200);
      await expectRejected(user.token, "deactivated through DELETE /api/users/:id");

      // reactivating the account does NOT resurrect the old token (the token version moved on): a new token is needed
      assert.equal((await h.req(admin, "patch", `/api/users/${user.id}`, { isActive: true })).status, 200);
      await expectRejected(user.token, "the token issued before the deactivation");
      assert.equal((await h.call(await h.freshToken(user), "get", "/api/auth/me")).status, 200);
    });

    test("a token of a user that no longer exists is rejected", async () => {
      const user = await h.createUser("EMPLOYEE");
      await h.ctx.prisma.user.delete({ where: { id: user.id } });
      await expectRejected(user.token, "user row deleted");
    });
  });
});
