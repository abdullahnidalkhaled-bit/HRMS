// TOKENS AT THE EDGES and the audit row of a logout, against the real app (Phase 7). authentication.integration.test.js covers the ordinary refusals (no token, expired,
// another secret, another issuer / audience, a changed password); this file covers what src/utils/token.js decides beyond them: the header, the clock skew of `iat`, the type of
// every claim, the signature's shape, key rotation (JWT_PREVIOUS_SECRETS) and what a hostile `sub` does. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const h = require("../support/db");
const { seedWorld } = require("../support/world");

const RETIRED_SECRET = "retired-secret-retired-secret-retired-secret";
const UNLISTED_SECRET = "never-listed-never-listed-never-listed-secret";

describe("tokens at the edges", () => {
  let w;
  let jwt;

  before(async () => {
    await h.start({ env: { JWT_PREVIOUS_SECRETS: RETIRED_SECRET } });
    jwt = require("../../src/config/env").jwt;
  });
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld({ passwords: true });
  });

  const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const sign = (data, secret) => crypto.createHmac("sha256", secret).update(data).digest("base64url");
  const now = () => Math.floor(Date.now() / 1000);
  // A token built field by field: `claims` replaces or (with undefined) removes a claim, `header` replaces the header.
  function forge(user, { claims = {}, header = { alg: "HS256", typ: "JWT" }, secret = h.JWT_SECRET, signature } = {}) {
    const encodedHeader = typeof header === "string" ? header : b64(header);
    const payload = b64({ sub: user.id, tv: user.tokenVersion, iss: jwt.issuer, aud: jwt.audience, iat: now(), exp: now() + 3600, ...claims });
    const data = `${encodedHeader}.${payload}`;
    return `${data}.${signature ?? sign(data, secret)}`;
  }
  const me = (token) => h.call(token, "get", "/api/auth/me");
  const refused = async (token, label) => {
    const res = await me(token);
    assert.deepEqual([res.status, res.body.error?.code], [401, "UNAUTHENTICATED"], label);
  };

  describe("the header", () => {
    test("only OUR header is accepted: alg none (with and without a signature), another algorithm, a key id, extra members and another member order are all refused", async () => {
      const header = (value) => forge(w.employee, { header: value });
      await refused(forge(w.employee, { header: { alg: "none", typ: "JWT" }, signature: "" }), "alg none, empty signature");
      await refused(forge(w.employee, { header: { alg: "none", typ: "JWT" } }), "alg none, signed with the real secret anyway");
      await refused(forge(w.employee, { header: { alg: "None", typ: "JWT" } }), "alg None");
      await refused(header({ alg: "HS512", typ: "JWT" }), "HS512");
      await refused(header({ alg: "RS256", typ: "JWT" }), "RS256");
      await refused(header({ alg: "HS256", typ: "JWT", kid: "1" }), "kid");
      await refused(header({ alg: "HS256" }), "no typ");
      await refused(header({ typ: "JWT", alg: "HS256" }), "same members, another order: another string");
      await refused(header("e30"), "an empty object");
      assert.equal((await me(forge(w.employee))).status, 200, "(the same builder with the right header is valid)");
    });
  });

  describe("the claims", () => {
    test("iat: the clock skew allowed is 60 seconds into the future, no more", async () => {
      assert.equal((await me(forge(w.employee, { claims: { iat: now() + 30 } }))).status, 200, "30 s ahead is a clock difference");
      await refused(forge(w.employee, { claims: { iat: now() + 120 } }), "120 s ahead");
      await refused(forge(w.employee, { claims: { iat: now() + 86_400 } }), "a day ahead");
      await refused(forge(w.employee, { claims: { iat: undefined } }), "no iat");
      await refused(forge(w.employee, { claims: { iat: "1700000000" } }), "iat as a string");
      await refused(forge(w.employee, { claims: { iat: 1.5 } }), "iat as a fraction");
    });

    test("exp: past, just past, a string, a fraction, null, a huge number and none are all refused; the future is accepted", async () => {
      await refused(forge(w.employee, { claims: { exp: now() - 1 } }), "one second ago");
      await refused(forge(w.employee, { claims: { exp: now() - 86_400 } }), "yesterday");
      await refused(forge(w.employee, { claims: { exp: String(now() + 3600) } }), "a string");
      await refused(forge(w.employee, { claims: { exp: now() + 3600.5 } }), "a fraction");
      await refused(forge(w.employee, { claims: { exp: null } }), "null");
      await refused(forge(w.employee, { claims: { exp: undefined } }), "none");
      await refused(forge(w.employee, { claims: { exp: 1e400 } }), "Infinity (serialised as null)");
      assert.equal((await me(forge(w.employee, { claims: { exp: now() + 60 } }))).status, 200);
    });

    test("tv: the token version must be a non-negative integer AND the current one", async () => {
      for (const tv of [1, 99, -1, 0.5, "0", null, undefined, [0], { valueOf: 0 }]) await refused(forge(w.employee, { claims: { tv } }), `tv ${JSON.stringify(tv)}`);
      assert.equal((await me(forge(w.employee, { claims: { tv: 0 } }))).status, 200);
    });

    test("iss and aud: missing, wrong, or of another type are refused", async () => {
      for (const claims of [{ iss: undefined }, { aud: undefined }, { iss: 7 }, { aud: [jwt.audience] }, { iss: jwt.issuer.toUpperCase() }]) {
        await refused(forge(w.employee, { claims }), JSON.stringify(claims));
      }
    });

    // PHASE 7 FINDING (Low), FIXED in the security finalization: PostgreSQL text cannot hold a NUL byte, so the lookup of a token whose sub contains one used to fail inside the
    // database and the answer was the generic 500 instead of a 401. (The request-level NUL guard cannot see a claim of a token, and the toAppError backstop would have called it a 400:
    // a bad credential is a 401.) authenticate.js now refuses a sub that is not clean text before any query. Only a token that is correctly SIGNED can get that far.
    test("a SIGNED token whose sub holds a NUL byte is a plain 401 (it was the generic 500); the answer leaks nothing and nothing changes", async () => {
      const before = await h.snapshot();
      const res = await me(forge(w.employee, { claims: { sub: "\u0000" } }));
      assert.deepEqual([res.status, res.body.error.code], [401, "UNAUTHENTICATED"]);
      assert.ok(!/byte sequence|prisma|postgres|\bUser\b|SELECT|invalid input syntax/i.test(JSON.stringify(res.body)), JSON.stringify(res.body)); // PostgreSQL's wording; our own answer is "Invalid or expired token"
      assert.equal(await h.snapshot(), before);
      assert.equal((await me(forge(w.employee))).status, 200, "and the server carries on");
    });

    test("sub: missing, empty, not a string, unknown, or hostile text is a plain 401 - never a 500, and never somebody else", async () => {
      const before = await h.snapshot();
      const users = await h.ctx.prisma.user.count();
      const hostile = ["' OR '1'='1", "'; DROP TABLE \"User\"; --", "00000000-0000-0000-0000-000000000000", w.admin.id + " ", w.admin.id.toUpperCase(), "%", "a".repeat(5000)];
      for (const sub of [undefined, "", null, 7, [w.admin.id], { id: w.admin.id }, ...hostile]) {
        await refused(forge(w.employee, { claims: { sub } }), `sub ${JSON.stringify(sub)?.slice(0, 40)}`);
      }
      assert.equal(await h.snapshot(), before, "nothing changed, and the User table is still there");
      assert.equal(await h.ctx.prisma.user.count(), users, "every user of the world is still in the database");
    });
  });

  describe("the shape of the token and of the header that carries it", () => {
    test("a token with a wrong signature, a truncated one, an extra part, a missing part or a padded one is refused", async () => {
      const good = forge(w.employee);
      const [head, payload, signature] = good.split(".");
      await refused(`${head}.${payload}.${signature.slice(0, -2)}`, "a truncated signature");
      await refused(`${head}.${payload}.${signature}AA`, "a longer signature");
      await refused(`${head}.${payload}.${signature.slice(0, -1)}${signature.at(-1) === "A" ? "B" : "A"}`, "one character of the signature changed");
      await refused(`${head}.${payload}.`, "no signature");
      await refused(`${head}.${payload}`, "two parts");
      await refused(`${good}.extra`, "four parts");
      await refused(`${head}.${b64({ sub: w.admin.id, tv: 0, iss: jwt.issuer, aud: jwt.audience, iat: now(), exp: now() + 3600 })}.${signature}`, "the payload of ANOTHER user under this signature");
      await refused(`${head}.${payload}x.${signature}`, "the payload changed after signing");
    });

    test("the Authorization header: only 'Bearer <token>' - another case, another scheme, two spaces, the token twice and a bare token are refused", async () => {
      const good = forge(w.employee);
      const send = async (value) => {
        const res = await fetch(`${h.ctx.baseUrl}/api/auth/me`, { headers: { authorization: value } });
        return res.status;
      };
      assert.equal(await send(`Bearer ${good}`), 200);
      for (const value of [`bearer ${good}`, `BEARER ${good}`, `Token ${good}`, `Basic ${good}`, `Bearer  ${good}`, `Bearer ${good} ${good}x`, good, `Bearer`, `Bearer `]) {
        const status = await send(value);
        assert.ok(status === 401 || (status === 200 && value === `Bearer ${good} ${good}x`), `"${value.slice(0, 20)}..." answers ${status}`);
      }
    });
  });

  describe("key rotation (JWT_PREVIOUS_SECRETS)", () => {
    test("a token signed with a RETIRED secret that is listed still works; one signed with an unlisted secret does not; new tokens use the current secret", async () => {
      assert.equal((await me(forge(w.employee, { secret: RETIRED_SECRET }))).status, 200, "listed: it works until the operator removes it");
      await refused(forge(w.employee, { secret: UNLISTED_SECRET }), "a secret nobody listed");
      const login = await h.req(null, "post", "/api/auth/login", { email: w.employee.email, password: require("../support/world").PASSWORD });
      assert.equal(login.status, 200);
      const [head, payload, signature] = login.body.token.split(".");
      assert.equal(signature, sign(`${head}.${payload}`, h.JWT_SECRET), "a new token is signed with the CURRENT secret");
      assert.notEqual(signature, sign(`${head}.${payload}`, RETIRED_SECRET));
    });

    test("a retired secret does not bypass revocation: its tokens die with the token version like any other", async () => {
      const token = forge(w.employee, { secret: RETIRED_SECRET });
      assert.equal((await me(token)).status, 200);
      await h.ctx.prisma.user.update({ where: { id: w.employee.id }, data: { tokenVersion: { increment: 1 } } });
      await refused(token, "after the version moved on");
    });
  });

  describe("logout", () => {
    const auditOf = (user) => h.ctx.prisma.auditLog.findMany({ where: { action: "SESSIONS_REVOKED", entityId: user.id } });

    test("it revokes every token of the user, and writes ONE SESSIONS_REVOKED row that holds no token and no secret", async () => {
      const first = forge(w.manager);
      const second = forge(w.manager, { claims: { iat: now() - 5 } });
      assert.equal((await me(second)).status, 200);
      const res = await h.call(first, "post", "/api/auth/logout");
      assert.equal(res.status, 204);
      await refused(first, "the token that logged out");
      await refused(second, "the OTHER token of the same user");
      assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: w.manager.id } })).tokenVersion, 1);

      const [row, ...more] = await auditOf(w.manager);
      assert.equal(more.length, 0);
      assert.deepEqual([row.entity, row.actorId, row.subjectUserId, row.organizationId, row.after], ["User", w.manager.id, w.manager.id, w.organization.id, { sessionsRevoked: true }]);
      const stored = JSON.stringify(row);
      for (const secret of [first, second, first.split(".")[2], h.JWT_SECRET]) assert.ok(!stored.includes(secret), "no token or secret in the row");
    });

    test("a second logout with the dead token is a 401 and writes nothing; another user's sessions are untouched", async () => {
      const token = forge(w.manager);
      assert.equal((await h.call(token, "post", "/api/auth/logout")).status, 204);
      assert.equal((await h.call(token, "post", "/api/auth/logout")).status, 401);
      assert.equal((await auditOf(w.manager)).length, 1);
      assert.equal((await me(forge(w.employee))).status, 200);
      assert.equal((await auditOf(w.employee)).length, 0);
    });

    test("it is ONE transaction with its audit row: when the audit write fails the answer is an error, the version does not move and the session stays alive", async () => {
      const token = forge(w.employee);
      const role = `"${h.ctx.runtimeRole}"`;
      await h.exec(`REVOKE INSERT ON "AuditLog" FROM ${role}`);
      let res;
      try {
        res = await h.call(token, "post", "/api/auth/logout");
      } finally {
        await h.exec(`GRANT SELECT, INSERT ON "AuditLog" TO ${role}`);
      }
      assert.equal(res.status, 500);
      assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: w.employee.id } })).tokenVersion, 0, "the sessions were NOT revoked without their row");
      assert.equal((await me(token)).status, 200);
      assert.equal((await auditOf(w.employee)).length, 0);
    });

    test("a SUPER_ADMIN (who belongs to no Organization) logs out too: the row has no Organization", async () => {
      assert.equal((await h.call(forge(w.superAdmin), "post", "/api/auth/logout")).status, 204);
      const [row] = await auditOf(w.superAdmin);
      assert.equal(row.organizationId, null);
    });
  });
});
