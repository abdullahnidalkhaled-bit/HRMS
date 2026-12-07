const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const h = require("../support/db");

const ROOT = path.resolve(__dirname, "..", "..");

// A failing mail provider must end in a classified, safe outcome: the client always gets the same 202 (nothing reveals whether the
// account exists or that the mail failed), and the failure is logged as type / code / frames, never as the provider's message
// (which can hold a host, a user name, a password: "SMTP 535 authentication failed for user:password@smtp.internal").
describe("password reset mail: provider failures", () => {
  const SECRET = "s3cret-smtp-password";
  const MESSAGE = `SMTP 535 authentication failed for mailer:${SECRET}@smtp.internal.example.com:587`;
  let mailer;
  let logger;
  let originalError;
  let captured;

  before(async () => {
    await h.start({ env: { PASSWORD_RESET_URL: "https://hr.example.com/reset", PASSWORD_RESET_MIN_RESPONSE_MS: "0", PASSWORD_RESET_LIMIT: "1000" } });
    mailer = require(path.join(ROOT, "src/utils/mailer"));
    ({ logger } = require(path.join(ROOT, "src/config/logger")));
    originalError = logger.error;
  });
  after(async () => {
    logger.error = originalError;
    mailer?.resetTransport();
    await h.stop();
  });
  beforeEach(async () => {
    await h.reset();
    captured = [];
    logger.error = (fields, message) => captured.push({ fields, message }); // the logger the service writes to
  });

  const forgot = (email) => h.req(null, "post", "/api/auth/forgot-password", { email });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 80)); // the mail is sent without being awaited

  const failures = [
    ["an Error whose message names the SMTP host and holds a password", () => Object.assign(new Error(MESSAGE), { code: "EAUTH" })],
    ["a rejection with a plain string", () => MESSAGE],
    ["a rejection with an object", () => ({ message: MESSAGE, response: MESSAGE })],
  ];

  for (const [label, make] of failures) {
    test(`${label}: still 202, one log line without the message`, async () => {
      const user = await h.createUser("EMPLOYEE", null, { password: "Passw0rd-1" });
      mailer.setTransport(async () => {
        throw make();
      });

      const res = await forgot(user.email);
      assert.equal(res.status, 202);
      assert.deepEqual(Object.keys(res.body), ["message"], "no hint that anything failed");
      await settle();

      const entries = captured.filter((entry) => entry.message === "password reset mail could not be sent");
      assert.equal(entries.length, 1, "logged once");
      assert.equal(typeof entries[0].fields.err.type, "string", "the type of what failed");
      assert.ok(!JSON.stringify(captured).includes(SECRET), "the provider's message (and the password in it) is not logged");
      assert.ok(!JSON.stringify(captured).includes("smtp.internal"), "nor its host");
      assert.ok(!JSON.stringify(res.body).includes("smtp"));
    });
  }

  test("a transport that throws synchronously (not even a promise) is handled the same way", async () => {
    const user = await h.createUser("EMPLOYEE", null, { password: "Passw0rd-1" });
    mailer.setTransport(() => {
      throw new Error(MESSAGE);
    });
    assert.equal((await forgot(user.email)).status, 202);
    await settle();
    assert.equal(captured.filter((entry) => entry.message === "password reset mail could not be sent").length, 1);
    assert.ok(!JSON.stringify(captured).includes(SECRET));
  });

  test("the answer is the same as for an e-mail that does not exist (a failing provider reveals nothing)", async () => {
    const user = await h.createUser("EMPLOYEE", null, { password: "Passw0rd-1" });
    mailer.setTransport(async () => {
      throw new Error(MESSAGE);
    });
    const existing = await forgot(user.email);
    const unknown = await forgot("nobody-at-all@hr.test");
    assert.equal(existing.status, unknown.status);
    assert.deepEqual(existing.body, unknown.body);
    await settle();
  });

  test("a failing provider does not leave the reset in a state the user cannot recover from: the token exists and a later mail works", async () => {
    const user = await h.createUser("EMPLOYEE", null, { password: "Passw0rd-1" });
    mailer.setTransport(async () => {
      throw new Error(MESSAGE);
    });
    await forgot(user.email);
    await settle();
    assert.equal((await h.ctx.prisma.passwordResetToken.count({ where: { userId: user.id } })), 1);

    const sent = [];
    mailer.setTransport(async (mail) => sent.push(mail));
    assert.equal((await forgot(user.email)).status, 202);
    await settle();
    assert.equal(sent.length, 1, "the next request is mailed normally");
  });

  test("an invalid request is rejected by validation before any mail is attempted (the standard 400)", async () => {
    mailer.setTransport(async () => {
      throw new Error("must not be called");
    });
    const res = await forgot("not-an-email");
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, "VALIDATION_ERROR");
    assert.equal(typeof res.body.error.requestId, "string", "the standard body carries the request id");
    await settle();
    assert.equal(captured.length, 0);
  });
});
