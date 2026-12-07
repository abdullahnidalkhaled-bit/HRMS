const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const h = require("../support/db");
const { withoutRequestId } = require("../support/errors");
const { decode } = require("../support/jwt");

// SEC-6: the password reset flow (POST /api/auth/forgot-password and /reset-password), end to end on PostgreSQL.
// Mail is captured in memory through the mailer's transport hook: no reset token is ever returned by the API.
const ROOT = path.resolve(__dirname, "..", "..");
const RESET_URL = "https://app.example.com/reset-password";
const OLD_PASSWORD = "Old-password-1";
const NEW_PASSWORD = "Brand-new-pass-2";

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe("password reset (SEC-6)", () => {
  let mailer;
  let outbox;

  before(async () => {
    await h.start({
      env: {
        PASSWORD_RESET_URL: RESET_URL,
        PASSWORD_RESET_MIN_RESPONSE_MS: "100",
        PASSWORD_RESET_LIMIT: "1000", // the limits have their own file (password-reset-rate-limit.*)
        LOGIN_FAILURE_LIMIT: "1000",
      },
    });
    mailer = require(path.join(ROOT, "src/utils/mailer"));
  });
  after(async () => {
    mailer?.resetTransport();
    await h.stop();
  });
  beforeEach(async () => {
    await h.reset();
    outbox = [];
    mailer.setTransport(async (mail) => {
      outbox.push(mail);
    });
  });

  const forgot = (email) => h.req(null, "post", "/api/auth/forgot-password", { email });
  const reset = (token, password) => h.req(null, "post", "/api/auth/reset-password", { token, password });
  const login = (email, password) => h.req(null, "post", "/api/auth/login", { email, password });
  const tokenOf = (mail) => new URL(mail.text.match(/https:\/\/\S+/)[0]).searchParams.get("token");
  const stored = (id) => h.ctx.prisma.user.findUnique({ where: { id } });
  const tokenRows = (userId) => h.ctx.prisma.passwordResetToken.findMany({ where: { userId }, orderBy: { createdAt: "asc" } });
  const newUser = (options = {}) => h.createUser("EMPLOYEE", null, { password: OLD_PASSWORD, ...options });

  // asks for a reset and returns the token the e-mail carried
  async function requestToken(user) {
    const before = outbox.length;
    assert.equal((await forgot(user.email)).status, 202);
    assert.equal(outbox.length, before + 1, "one mail was sent");
    return tokenOf(outbox.at(-1));
  }

  describe("asking for a reset link", () => {
    test("answers 202 with a fixed message and mails ONE link to the account's address", async () => {
      const user = await newUser();
      const res = await forgot(user.email);

      assert.equal(res.status, 202);
      assert.deepEqual(Object.keys(res.body), ["message"]);
      assert.equal(res.body.message, "If the e-mail address belongs to an account, a reset link has been sent.");

      assert.equal(outbox.length, 1);
      const [mail] = outbox;
      assert.equal(mail.to, user.email);
      assert.match(mail.text, new RegExp(`^Hello ${user.name},`));
      assert.match(mail.text, /valid for 30 minutes and can be used once/);
      assert.ok(mail.text.includes(`${RESET_URL}?token=`), "the link points at PASSWORD_RESET_URL");
      assert.match(tokenOf(mail), /^[A-Za-z0-9_-]{43}$/, "256 random bits, base64url");
    });

    test("the e-mail address is normalized (case and spaces) like at login", async () => {
      const user = await newUser();
      assert.equal((await forgot(`  ${user.email.toUpperCase()}  `)).status, 202);
      assert.equal(outbox.length, 1);
      assert.equal(outbox[0].to, user.email);
    });

    test("only the HASH of the token is stored (never the token), it expires in 30 minutes and is unused", async () => {
      const user = await newUser();
      const startedAt = Date.now();
      const token = await requestToken(user);

      const [row, ...others] = await tokenRows(user.id);
      assert.equal(others.length, 0);
      assert.equal(row.tokenHash, sha256(token), "SHA-256 of the token");
      assert.notEqual(row.tokenHash, token);
      assert.equal(row.usedAt, null);
      const ttl = row.expiresAt.getTime() - startedAt;
      assert.ok(ttl > 29.9 * 60_000 && ttl < 30.1 * 60_000, `expires in ${ttl / 60_000} minutes`);

      const everything = JSON.stringify([
        await h.ctx.prisma.passwordResetToken.findMany(),
        await h.ctx.prisma.user.findMany(),
        await h.ctx.prisma.auditLog.findMany(),
      ]);
      assert.ok(!everything.includes(token), "the token appears nowhere in the database");
    });

    test("the request is audited without any secret, as made by nobody (anonymous)", async () => {
      const user = await newUser();
      const token = await requestToken(user);
      const rows = await h.ctx.prisma.auditLog.findMany({ where: { action: "PASSWORD_RESET_REQUESTED" } });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].actorId, null);
      assert.equal(rows[0].subjectUserId, user.id);
      assert.equal(rows[0].entityId, user.id);
      assert.ok(!JSON.stringify(rows[0]).includes(token));
    });

    test("the token is never in the API response", async () => {
      const user = await newUser();
      const res = await forgot(user.email);
      const token = tokenOf(outbox[0]);
      assert.ok(!JSON.stringify(res.body).includes(token));
      assert.ok(!JSON.stringify(res.headers).includes(token));
      assert.ok(!res.text.includes("token"));
    });

    test("a new request cancels the older link (one live link per user)", async () => {
      const user = await newUser();
      const first = await requestToken(user);
      const second = await requestToken(user);
      assert.notEqual(first, second);
      assert.equal((await tokenRows(user.id)).length, 1, "only the newest token is kept");

      assert.equal((await reset(first, NEW_PASSWORD)).status, 400, "the older link no longer works");
      assert.equal((await reset(second, NEW_PASSWORD)).status, 200, "the newest one does");
    });

    test("two users asking at the same time do not affect each other", async () => {
      const [a, b] = await Promise.all([newUser(), newUser()]);
      await Promise.all([forgot(a.email), forgot(b.email)]);
      assert.equal(outbox.length, 2);
      assert.equal((await tokenRows(a.id)).length, 1);
      assert.equal((await tokenRows(b.id)).length, 1);
      const tokenA = tokenOf(outbox.find((m) => m.to === a.email));
      assert.equal((await reset(tokenA, NEW_PASSWORD)).status, 200);
      assert.equal((await tokenRows(b.id)).length, 1, "b's link is untouched by a's reset");
    });

    test("bad input is a 400 and sends nothing: not an e-mail, empty body, extra fields", async () => {
      await newUser();
      for (const body of [{ email: "not-an-email" }, {}, { email: "" }, { email: 42 }, { email: ["a@b.co"] }, { email: "a@b.co", extra: 1 }, { email: "a".repeat(300) + "@b.co" }]) {
        const res = await h.req(null, "post", "/api/auth/forgot-password", body);
        assert.equal(res.status, 400, JSON.stringify(body).slice(0, 60));
        assert.equal(res.body.error.code, "VALIDATION_ERROR");
      }
      assert.equal(outbox.length, 0);
      assert.equal(await h.ctx.prisma.passwordResetToken.count(), 0);
    });
  });

  describe("no account enumeration", () => {
    // everything a client can observe, except values that are different by design (request id, date)
    const observable = (res) => ({
      status: res.status,
      body: res.body,
      length: res.headers["content-length"],
      type: res.headers["content-type"],
      headerNames: Object.keys(res.headers).filter((name) => !["x-request-id", "date", "x-ratelimit-reset"].includes(name)).sort(),
    });

    test("an existing, an unknown, an inactive and a differently-written address get the IDENTICAL answer", async () => {
      const existing = await newUser();
      const inactive = await newUser({ isActive: false });

      const answers = {
        existing: observable(await forgot(existing.email)),
        shouting: observable(await forgot(existing.email.toUpperCase())),
        unknown: observable(await forgot("nobody-here@hr.test")),
        inactive: observable(await forgot(inactive.email)),
      };
      for (const [label, answer] of Object.entries(answers)) {
        assert.deepEqual(answer, answers.existing, `${label} must look exactly like an existing account`);
      }
      assert.equal(answers.existing.status, 202);
    });

    test("an unknown or inactive address gets no mail and no token", async () => {
      const inactive = await newUser({ isActive: false });
      await forgot("nobody-here@hr.test");
      await forgot(inactive.email);
      assert.equal(outbox.length, 0);
      assert.equal(await h.ctx.prisma.passwordResetToken.count(), 0);
      assert.equal(await h.ctx.prisma.auditLog.count({ where: { action: "PASSWORD_RESET_REQUESTED" } }), 0);
    });

    test("a failing mail provider is invisible to the client (still 202) and the process survives", async () => {
      const user = await newUser();
      mailer.setTransport(async () => {
        throw new Error("smtp is down");
      });
      assert.equal((await forgot(user.email)).status, 202);
      mailer.setTransport(() => {
        throw new Error("synchronous failure"); // not even a promise
      });
      assert.equal((await forgot(user.email)).status, 202);
      await sleep(50); // an unhandled rejection would fail the test run here
      assert.equal((await tokenRows(user.id)).length, 1);
    });

    test("a SLOW mail provider does not make an existing account answer slower than an unknown one (timing)", async () => {
      const user = await newUser();
      const inactive = await newUser({ isActive: false });
      let finishedAt = null;
      let providerDone;
      const providerFinished = new Promise((resolve) => (providerDone = resolve));
      mailer.setTransport(async (mail) => {
        outbox.push(mail); // the transport receives the mail synchronously, before the response is sent
        await sleep(1500);
        finishedAt = Date.now();
        providerDone();
      });

      const timed = async (email) => {
        const startedAt = Date.now();
        const res = await forgot(email);
        return { status: res.status, ms: Date.now() - startedAt };
      };
      const existing = await timed(user.email);
      assert.equal(outbox.length, 1, "the mail was handed to the transport before the response");
      assert.equal(finishedAt, null, "the response did not wait for the provider to finish");
      const unknown = await timed("nobody-here@hr.test");
      const unknownInactive = await timed(inactive.email);

      assert.deepEqual([existing.status, unknown.status, unknownInactive.status], [202, 202, 202]);
      assert.ok(existing.ms < 1000, `an existing account answered in ${existing.ms} ms (the provider needs 1500 ms)`);
      assert.ok(Math.abs(existing.ms - unknown.ms) < 600, `existing ${existing.ms} ms vs unknown ${unknown.ms} ms`);
      assert.ok(Math.abs(existing.ms - unknownInactive.ms) < 600, `existing ${existing.ms} ms vs inactive ${unknownInactive.ms} ms`);
      await providerFinished; // let the background send finish before the next test
    });
  });

  describe("using the link", () => {
    test("sets the new password, ends every session, and the old password stops working", async () => {
      const user = await newUser();
      const second = await login(user.email, OLD_PASSWORD); // two live sessions
      assert.equal((await h.call(user.token, "get", "/api/auth/me")).status, 200);
      const versionBefore = (await stored(user.id)).tokenVersion;
      const token = await requestToken(user);

      const res = await reset(token, NEW_PASSWORD);
      assert.equal(res.status, 200);
      assert.deepEqual(Object.keys(res.body), ["message"]);
      assert.ok(!JSON.stringify(res.body).includes(token), "the response does not echo the token");
      assert.ok(!JSON.stringify(res.body).includes(NEW_PASSWORD));

      const after = await stored(user.id);
      assert.equal(after.tokenVersion, versionBefore + 1, "tokenVersion moved: all earlier tokens are revoked");
      assert.notEqual(after.passwordHash, user.passwordHash);
      assert.match(after.passwordHash, /^scrypt\$/);
      assert.equal(after.mustChangePassword, false);

      assert.equal((await h.call(user.token, "get", "/api/auth/me")).status, 401, "the token from before the reset");
      assert.equal((await h.call(second.body.token, "get", "/api/auth/me")).status, 401, "a second session too");
      assert.equal((await login(user.email, OLD_PASSWORD)).status, 401, "old password");
      const fresh = await login(user.email, NEW_PASSWORD);
      assert.equal(fresh.status, 200, "new password");
      assert.equal(decode(fresh.body.token).tv, after.tokenVersion);
      assert.equal((await h.call(fresh.body.token, "get", "/api/auth/me")).status, 200);
    });

    test("other users' sessions and passwords are untouched", async () => {
      const [user, bystander] = await Promise.all([newUser(), newUser()]);
      const before = await stored(bystander.id);
      await reset(await requestToken(user), NEW_PASSWORD);
      assert.deepEqual(await stored(bystander.id), before);
      assert.equal((await h.call(bystander.token, "get", "/api/auth/me")).status, 200);
    });

    test("the token is marked used and the completion is audited without secrets", async () => {
      const user = await newUser();
      const token = await requestToken(user);
      await reset(token, NEW_PASSWORD);

      const [row] = await tokenRows(user.id);
      assert.ok(row.usedAt instanceof Date, "used");
      const audit = await h.ctx.prisma.auditLog.findMany({ where: { action: "PASSWORD_RESET_COMPLETED" } });
      assert.equal(audit.length, 1);
      assert.equal(audit[0].actorId, user.id);
      assert.equal(audit[0].subjectUserId, user.id);
      assert.deepEqual(audit[0].after, { passwordChanged: true, sessionsRevoked: true, mustChangePassword: false });
      const everything = JSON.stringify(await h.ctx.prisma.auditLog.findMany());
      for (const secret of [token, NEW_PASSWORD, OLD_PASSWORD, (await stored(user.id)).passwordHash]) {
        assert.ok(!everything.includes(secret), "no secret in the audit trail");
      }
    });

    test("a link works ONCE: the second use is refused and changes nothing", async () => {
      const user = await newUser();
      const token = await requestToken(user);
      assert.equal((await reset(token, NEW_PASSWORD)).status, 200);
      const after = await stored(user.id);

      const again = await reset(token, "Another-pass-3");
      assert.equal(again.status, 400);
      assert.equal(again.body.error.code, "INVALID_RESET_TOKEN");
      assert.deepEqual(await stored(user.id), after, "the second attempt changed nothing");
      assert.equal((await login(user.email, "Another-pass-3")).status, 401);
      assert.equal((await login(user.email, NEW_PASSWORD)).status, 200);
    });

    test("two simultaneous uses of the same link: exactly one wins (repeated, 6-way)", async () => {
      for (let round = 0; round < 4; round += 1) {
        const user = await newUser();
        const token = await requestToken(user);
        const versionBefore = (await stored(user.id)).tokenVersion;
        const passwords = Array.from({ length: 6 }, (_, i) => `Racer-pass-${round}${i}`);

        const results = await Promise.all(passwords.map((password) => reset(token, password)));
        const winners = results.map((res, i) => ({ res, password: passwords[i] })).filter(({ res }) => res.status === 200);
        assert.equal(winners.length, 1, `round ${round}: statuses ${results.map((r) => r.status)}`);
        for (const res of results.filter((r) => r.status !== 200)) {
          assert.equal(res.status, 400);
          assert.equal(res.body.error.code, "INVALID_RESET_TOKEN");
        }

        const after = await stored(user.id);
        assert.equal(after.tokenVersion, versionBefore + 1, "the password changed exactly once");
        assert.equal((await login(user.email, winners[0].password)).status, 200, "the winner's password is the one in force");
        for (const { password } of passwords.filter((p) => p !== winners[0].password).map((password) => ({ password }))) {
          assert.equal((await login(user.email, password)).status, 401, "the losers' passwords were never set");
        }
        assert.equal((await h.ctx.prisma.auditLog.count({ where: { action: "PASSWORD_RESET_COMPLETED", subjectUserId: user.id } })), 1);
      }
    });

    test("an expired link is refused (expiry is checked against the stored expiresAt)", async () => {
      const user = await newUser();
      const token = await requestToken(user);
      await h.ctx.prisma.passwordResetToken.updateMany({ where: { userId: user.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      const before = await stored(user.id);

      const res = await reset(token, NEW_PASSWORD);
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, "INVALID_RESET_TOKEN");
      assert.deepEqual(await stored(user.id), before);
      assert.equal((await tokenRows(user.id))[0].usedAt, null, "an expired token is not consumed");
    });

    test("a link that has not expired yet still works (a few seconds left)", async () => {
      const user = await newUser();
      const token = await requestToken(user);
      await h.ctx.prisma.passwordResetToken.updateMany({ where: { userId: user.id }, data: { expiresAt: new Date(Date.now() + 20_000) } });
      assert.equal((await reset(token, NEW_PASSWORD)).status, 200);
    });

    test("every kind of bad link gets the SAME answer: unknown, used, expired, cancelled, owner deactivated", async () => {
      const used = await newUser();
      const expired = await newUser();
      const cancelled = await newUser();
      const deactivated = await newUser();

      const usedToken = await requestToken(used);
      await reset(usedToken, NEW_PASSWORD);
      const expiredToken = await requestToken(expired);
      await h.ctx.prisma.passwordResetToken.updateMany({ where: { userId: expired.id }, data: { expiresAt: new Date(Date.now() - 60_000) } });
      const cancelledToken = await requestToken(cancelled);
      await requestToken(cancelled);
      const deactivatedToken = await requestToken(deactivated);
      await h.ctx.prisma.user.update({ where: { id: deactivated.id }, data: { isActive: false } });

      const bad = {
        "never existed": crypto.randomBytes(32).toString("base64url"),
        "already used": usedToken,
        expired: expiredToken,
        "replaced by a newer request": cancelledToken,
        "owner deactivated": deactivatedToken,
        "the stored hash itself (not the token)": sha256(usedToken),
        "uppercase of a real token": usedToken.toUpperCase().padEnd(43, "A"),
      };
      const answers = {};
      for (const [label, token] of Object.entries(bad)) {
        const res = await reset(token, "Whatever-pass-9");
        answers[label] = { status: res.status, body: res.body };
      }
      for (const [label, answer] of Object.entries(answers)) {
        assert.equal(answer.status, 400, label);
        assert.deepEqual(withoutRequestId(answer.body), withoutRequestId(answers["never existed"].body), `${label}: same body as a token that never existed`);
      }
      assert.equal(answers["never existed"].body.error.code, "INVALID_RESET_TOKEN");
      assert.equal((await login(deactivated.email, "Whatever-pass-9")).status, 401);
    });

    test("the new password must meet the password policy; a refused attempt does not burn the link", async () => {
      const user = await newUser();
      const token = await requestToken(user);
      const before = await stored(user.id);

      const weak = ["short1", "alllettersnodigit", "12345678", "", "a".repeat(129) + "1", " ".repeat(10), "Passw0rd".slice(0, 7)];
      for (const password of weak) {
        const res = await reset(token, password);
        assert.equal(res.status, 400, JSON.stringify(password.slice(0, 20)));
        assert.equal(res.body.error.code, "VALIDATION_ERROR");
      }
      assert.deepEqual(await stored(user.id), before, "nothing changed");
      assert.equal((await tokenRows(user.id))[0].usedAt, null, "the link is still usable");

      assert.equal((await reset(token, NEW_PASSWORD)).status, 200, "a good password still works with the same link");
    });

    test("the request body is validated: token type and length, missing fields, unknown fields", async () => {
      const good = { token: "x".repeat(43), password: NEW_PASSWORD };
      const bodies = [
        {},
        { password: NEW_PASSWORD },
        { token: good.token },
        { ...good, token: "short" },
        { ...good, token: "x".repeat(19) },
        { ...good, token: "x".repeat(201) },
        { ...good, token: 12345678901234567890 },
        { ...good, token: ["x".repeat(43)] },
        { ...good, token: { $ne: null } },
        { ...good, extra: "field" },
        { ...good, email: "a@b.co" },
      ];
      for (const body of bodies) {
        const res = await h.req(null, "post", "/api/auth/reset-password", body);
        assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
        assert.equal(res.body.error.code, "VALIDATION_ERROR");
      }
    });

    test("a token sent in the URL or a header instead of the body is not accepted", async () => {
      const user = await newUser();
      const token = await requestToken(user);
      const viaQuery = await h.ctx.api.post(`/api/auth/reset-password?token=${token}`).send({ password: NEW_PASSWORD });
      assert.equal(viaQuery.status, 400);
      const viaHeader = await h.ctx.api.post("/api/auth/reset-password").set("x-reset-token", token).send({ password: NEW_PASSWORD });
      assert.equal(viaHeader.status, 400);
      assert.equal((await stored(user.id)).tokenVersion, 0);
    });

    test("a reset ends the must-change-password state of an account an administrator had set", async () => {
      const user = await newUser();
      await h.ctx.prisma.user.update({ where: { id: user.id }, data: { mustChangePassword: true } });
      await reset(await requestToken(user), NEW_PASSWORD);
      assert.equal((await stored(user.id)).mustChangePassword, false);
      const session = await login(user.email, NEW_PASSWORD);
      assert.equal(session.body.user.mustChangePassword, false);
      assert.equal((await h.call(session.body.token, "get", "/api/users/" + user.id)).status, 200, "no password-change gate");
    });

    test("a stale password hash is replaced by the reset even when it was malformed or legacy", async () => {
      const user = await newUser();
      await h.ctx.prisma.user.update({ where: { id: user.id }, data: { passwordHash: "garbage" } });
      await reset(await requestToken(user), NEW_PASSWORD);
      assert.match((await stored(user.id)).passwordHash, /^scrypt\$/);
      assert.equal((await login(user.email, NEW_PASSWORD)).status, 200);
    });
  });
});
