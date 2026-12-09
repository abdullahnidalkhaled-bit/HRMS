// THE FIRST SUPER_ADMIN (Phase 2): created by an operator (prisma/bootstrap-super-admin.js, `npm run bootstrap:super-admin`), never through the API. It
// works once: a second run - and any of several at the same moment - changes nothing. The credential is checked against a stricter policy, the account
// must change its password at the first login, and neither the password nor its hash is ever printed, logged, returned or written to the audit trail.
// The service function and the real script (in a child process, against the test schema) are both tested. Needs TEST_DATABASE_URL.
const { describe, test, before, after, beforeEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");
const h = require("../support/db");
const { seedWorld } = require("../support/world");

const SCRIPT = path.resolve(__dirname, "..", "..", "prisma", "bootstrap-super-admin.js");
const SECRET = "Bootstrap-pass-9"; // 16 characters, a letter and a digit
const EMAIL = "root@hr.test";

describe("SUPER_ADMIN bootstrap", () => {
  let bootstrapSuperAdmin;

  before(async () => {
    await h.start();
    ({ bootstrapSuperAdmin } = require("../../src/modules/auth/bootstrap.service"));
  });
  after(h.stop);
  beforeEach(h.reset);

  const supers = () => h.ctx.prisma.user.findMany({ where: { role: "SUPER_ADMIN" } });
  const login = (email, password) => h.req(null, "post", "/api/auth/login", { email, password });

  // Everything the function writes through console or the application's logger while `work` runs: nothing, in every outcome. (The script's real
  // stdout and stderr are checked in the "script" tests below, in a child process.)
  async function captured(work) {
    const { logger } = require("../../src/config/logger");
    const spies = [...["log", "info", "warn", "error", "debug"].map((m) => mock.method(console, m, () => {})), ...["info", "warn", "error", "debug", "fatal", "trace"].map((m) => mock.method(logger, m, () => {}))];
    try {
      const result = await work().then((value) => ({ value }), (error) => ({ error }));
      const output = spies.flatMap((spy) => spy.mock.calls.map((call) => JSON.stringify(call.arguments))).join("\n");
      return { result, output, calls: spies.reduce((n, spy) => n + spy.mock.calls.length, 0) };
    } finally {
      mock.restoreAll();
    }
  }

  function runScript(vars = {}, { dropDefaults = false } = {}) {
    const res = spawnSync(process.execPath, [SCRIPT], {
      cwd: os.tmpdir(), // no .env in it: the script reads only what this test gives it
      env: { ...process.env, ...(dropDefaults ? {} : { BOOTSTRAP_SUPER_ADMIN_EMAIL: EMAIL, BOOTSTRAP_SUPER_ADMIN_PASSWORD: SECRET }), ...vars },
      encoding: "utf8",
      timeout: 60_000,
    });
    return { status: res.status, stdout: res.stdout, stderr: res.stderr, output: `${res.stdout}\n${res.stderr}` };
  }

  describe("the initial bootstrap", () => {
    test("creates ONE SUPER_ADMIN: no Organization, no unit, active, a versioned scrypt hash, and a password that must be replaced", async () => {
      const created = await bootstrapSuperAdmin({ email: EMAIL, password: SECRET });
      assert.deepEqual(Object.keys(created).sort(), ["email", "id", "isActive", "mustChangePassword", "name", "role"]);
      const [row, ...others] = await supers();
      assert.equal(others.length, 0);
      assert.deepEqual([row.role, row.email, row.organizationId, row.orgUnitId, row.isActive, row.mustChangePassword, row.tokenVersion], ["SUPER_ADMIN", EMAIL, null, null, true, true, 0]);
      assert.equal(row.name, "Super Administrator");
      assert.match(row.passwordHash, /^scrypt\$4096\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
      assert.ok(!row.passwordHash.includes(SECRET));
    });

    test("the e-mail address is normalized, and a chosen name is kept", async () => {
      const created = await bootstrapSuperAdmin({ name: "  Chief Operator ", email: `  ${EMAIL.toUpperCase()} `, password: SECRET });
      assert.equal(created.email, EMAIL);
      assert.equal(created.name, "Chief Operator");
    });

    test("the first login works with the bootstrap credential and says the password must change; nothing else works until it does", async () => {
      await bootstrapSuperAdmin({ email: EMAIL, password: SECRET });
      const session = await login(EMAIL, SECRET);
      assert.equal(session.status, 200);
      assert.equal(session.body.user.role, "SUPER_ADMIN");
      assert.equal(session.body.user.mustChangePassword, true);
      const token = session.body.token;
      for (const path of ["/api/organizations", "/api/users", "/api/org-units/tree"]) {
        const res = await h.call(token, "get", path);
        assert.equal(res.status, 403, path);
        assert.equal(res.body.error.code, "PASSWORD_CHANGE_REQUIRED");
      }
      const id = (await h.call(token, "get", "/api/auth/me")).body.user.id;
      const changed = await h.call(token, "patch", `/api/users/${id}`, { password: "Chosen-by-owner-1", currentPassword: SECRET });
      assert.equal(changed.status, 200, JSON.stringify(changed.body));
      assert.equal(changed.body.mustChangePassword, false);
      assert.equal((await login(EMAIL, SECRET)).status, 401, "the bootstrap credential no longer works");
      const fresh = (await login(EMAIL, "Chosen-by-owner-1")).body.token;
      assert.equal((await h.call(fresh, "get", "/api/organizations")).status, 200, "and the SUPER_ADMIN is in business");
    });

    test("it is audited once: SUPER_ADMIN_BOOTSTRAPPED, by the system (no actor), in no Organization - and the row holds no credential", async () => {
      const created = await bootstrapSuperAdmin({ email: EMAIL, password: SECRET });
      const rows = await h.ctx.prisma.auditLog.findMany();
      assert.equal(rows.length, 1);
      assert.deepEqual([rows[0].action, rows[0].entity, rows[0].entityId, rows[0].actorId, rows[0].subjectUserId, rows[0].organizationId], ["SUPER_ADMIN_BOOTSTRAPPED", "User", created.id, null, created.id, null]);
      assert.equal(rows[0].after.role, "SUPER_ADMIN");
      const text = JSON.stringify(rows);
      assert.ok(!text.includes(SECRET) && !text.includes("scrypt$") && !/passwordHash/i.test(text));
    });
  });

  describe("a repeated bootstrap is rejected, safely", () => {
    test("a second run - even with another e-mail address and password - is 409 ALREADY_BOOTSTRAPPED and changes nothing", async () => {
      await bootstrapSuperAdmin({ email: EMAIL, password: SECRET });
      const before = JSON.stringify(await supers());
      for (const input of [{ email: EMAIL, password: SECRET }, { email: "second@hr.test", password: "Another-secret-7" }]) {
        const error = await bootstrapSuperAdmin(input).then(() => null, (e) => e);
        assert.equal(error.status, 409);
        assert.equal(error.code, "ALREADY_BOOTSTRAPPED");
      }
      assert.equal(JSON.stringify(await supers()), before, "the first account is exactly as it was");
      assert.equal(await h.ctx.prisma.user.count(), 1);
      assert.equal(await h.ctx.prisma.auditLog.count(), 1, "and nothing was audited");
    });

    test("ANY SUPER_ADMIN blocks it, even an inactive one: a bootstrap cannot be used to add or replace one later", async () => {
      await h.createUser("SUPER_ADMIN", null, { isActive: false });
      const error = await bootstrapSuperAdmin({ email: EMAIL, password: SECRET }).then(() => null, (e) => e);
      assert.equal(error.code, "ALREADY_BOOTSTRAPPED");
      assert.equal((await supers()).length, 1);
    });

    test("an installation that has Organizations and ADMIN accounts but no SUPER_ADMIN (every installation before Phase 2) can be bootstrapped once, and nothing of it changes", async () => {
      const admin = await h.createUser("ADMIN");
      const employee = await h.createUser("EMPLOYEE");
      const before = JSON.stringify(await h.ctx.prisma.user.findMany({ orderBy: { id: "asc" } }));
      const created = await bootstrapSuperAdmin({ email: EMAIL, password: SECRET });
      assert.equal(created.role, "SUPER_ADMIN");
      const after = await h.ctx.prisma.user.findMany({ where: { id: { not: created.id } }, orderBy: { id: "asc" } });
      assert.equal(JSON.stringify(after), before, "the existing accounts are exactly as they were");
      assert.deepEqual(after.map((u) => u.id).sort(), [admin.id, employee.id].sort());
      assert.equal((await supers()).length, 1);
    });

    test("an e-mail address that belongs to another account is 409 EMAIL_IN_USE, without repeating the address, and creates nothing", async () => {
      const employee = await h.createUser("EMPLOYEE");
      const error = await bootstrapSuperAdmin({ email: employee.email, password: SECRET }).then(() => null, (e) => e);
      assert.equal(error.status, 409);
      assert.equal(error.code, "EMAIL_IN_USE");
      assert.ok(!error.message.includes(employee.email) && !error.message.includes(SECRET));
      assert.equal((await supers()).length, 0);
    });
  });

  describe("concurrent bootstrap attempts cannot create more than one", () => {
    test("eight attempts at the same moment, on eight connections of the restricted role, with different e-mail addresses: exactly one SUPER_ADMIN", async () => {
      for (let round = 0; round < 4; round += 1) {
        await h.reset();
        const clients = Array.from({ length: 8 }, (_, n) => h.runtimeClient(`bootstrap${n}`));
        const outcomes = await Promise.all(clients.map((client, n) => bootstrapSuperAdmin({ email: `root${n}@hr.test`, password: SECRET }, client).then(() => "created", (e) => e.code ?? e.message)));
        const created = outcomes.filter((o) => o === "created").length;
        assert.equal(created, 1, `round ${round}: ${JSON.stringify(outcomes)}`);
        assert.ok(outcomes.filter((o) => o !== "created").every((o) => o === "ALREADY_BOOTSTRAPPED"), JSON.stringify(outcomes));
        assert.equal((await supers()).length, 1, `round ${round}: exactly one SUPER_ADMIN exists`);
        assert.equal(await h.ctx.prisma.auditLog.count({ where: { action: "SUPER_ADMIN_BOOTSTRAPPED" } }), 1);
      }
    });

    test("the same e-mail address from all of them: still exactly one, and the losers are told ALREADY_BOOTSTRAPPED or EMAIL_IN_USE, never a 500", async () => {
      const clients = Array.from({ length: 6 }, (_, n) => h.runtimeClient(`same${n}`));
      const outcomes = await Promise.all(clients.map((client) => bootstrapSuperAdmin({ email: EMAIL, password: SECRET }, client).then(() => "created", (e) => e.code ?? e.message)));
      assert.equal(outcomes.filter((o) => o === "created").length, 1, JSON.stringify(outcomes));
      assert.ok(outcomes.filter((o) => o !== "created").every((o) => ["ALREADY_BOOTSTRAPPED", "EMAIL_IN_USE"].includes(o)), JSON.stringify(outcomes));
      assert.equal((await supers()).length, 1);
    });

    test("the real script, started twice at the same moment in two processes: one creates, one is refused (exit 2)", async () => {
      const spawnOne = () =>
        new Promise((resolve) => {
          const { spawn } = require("node:child_process");
          const child = spawn(process.execPath, [SCRIPT], { cwd: os.tmpdir(), env: { ...process.env, BOOTSTRAP_SUPER_ADMIN_EMAIL: EMAIL, BOOTSTRAP_SUPER_ADMIN_PASSWORD: SECRET } });
          let output = "";
          child.stdout.on("data", (d) => (output += d));
          child.stderr.on("data", (d) => (output += d));
          child.on("close", (status) => resolve({ status, output }));
        });
      const results = await Promise.all([spawnOne(), spawnOne()]);
      assert.deepEqual(results.map((r) => r.status).sort(), [0, 2], `one process creates (0), the other is told a SUPER_ADMIN exists (2): ${JSON.stringify(results.map((r) => r.status))}`);
      assert.equal((await supers()).length, 1);
      for (const r of results) assert.ok(!r.output.includes(SECRET));
    });
  });

  describe("the credential is validated, and never echoed", () => {
    test("a weak bootstrap password is refused before anything is written: too short, no digit, no letter, 11 characters", async () => {
      for (const password of ["Short-1", "NoDigitsInThisOne", "123456789012345", "Elevenchar1", ""]) {
        const error = await bootstrapSuperAdmin({ email: EMAIL, password }).then(() => null, (e) => e);
        assert.equal(error.status, 400, password);
        assert.equal(error.code, "VALIDATION_ERROR");
        if (password) assert.ok(!error.message.includes(password), "the rejected password is not echoed");
      }
      assert.equal(await h.ctx.prisma.user.count(), 0);
    });

    test("a missing or malformed e-mail, an unusable name and a password that is not text are refused", async () => {
      for (const input of [{ email: "not-an-email", password: SECRET }, { email: undefined, password: SECRET }, { email: EMAIL, password: SECRET, name: "x" }, { email: EMAIL, password: 12345678901234 }, { email: EMAIL }]) {
        const error = await bootstrapSuperAdmin(input).then(() => null, (e) => e);
        assert.equal(error.status, 400, JSON.stringify(Object.keys(input)));
      }
      assert.equal(await h.ctx.prisma.user.count(), 0);
    });

    test("the function logs nothing - no console line, no logger call - on success, on a repeat and on a rejected credential, and returns and throws no secret", async () => {
      const ok = await captured(() => bootstrapSuperAdmin({ email: EMAIL, password: SECRET }));
      const refused = await captured(() => bootstrapSuperAdmin({ email: EMAIL, password: SECRET }));
      const weak = await captured(() => bootstrapSuperAdmin({ email: EMAIL, password: "weak" }));
      assert.equal(ok.result.error, undefined, "the first run succeeded");
      assert.equal(refused.result.error.code, "ALREADY_BOOTSTRAPPED");
      assert.equal(weak.result.error.code, "VALIDATION_ERROR");
      for (const run of [ok, refused, weak]) {
        assert.equal(run.calls, 0, `nothing was logged: ${run.output}`);
        assert.ok(!run.output.includes(SECRET) && !run.output.includes("scrypt$"));
        assert.ok(!JSON.stringify(run.result.value ?? {}).includes(SECRET));
        assert.ok(!String(run.result.error?.message ?? "").includes(SECRET));
      }
    });
  });

  describe("the script", () => {
    test("creates the SUPER_ADMIN, says who and what to do next, and prints neither the password nor its hash", async () => {
      const res = runScript({ BOOTSTRAP_SUPER_ADMIN_NAME: "Chief Operator" });
      assert.equal(res.status, 0, res.output);
      assert.match(res.stdout, /SUPER_ADMIN created: root@hr\.test/);
      assert.match(res.stdout, /must change its password at the first login/);
      assert.ok(!res.output.includes(SECRET) && !res.output.includes("scrypt$"));
      const [row] = await supers();
      assert.deepEqual([row.email, row.name, row.mustChangePassword], [EMAIL, "Chief Operator", true]);
      assert.equal((await login(EMAIL, SECRET)).status, 200);
    });

    test("run again: exit code 2, 'nothing was changed', the account untouched, and no secret in the output", async () => {
      assert.equal(runScript().status, 0);
      const before = JSON.stringify(await supers());
      const again = runScript({ BOOTSTRAP_SUPER_ADMIN_EMAIL: "other@hr.test", BOOTSTRAP_SUPER_ADMIN_PASSWORD: "Different-secret-3" });
      assert.equal(again.status, 2, again.output);
      assert.match(again.stderr, /A SUPER_ADMIN already exists: nothing was changed/);
      assert.ok(!again.output.includes("Different-secret-3") && !again.output.includes("other@hr.test") && !again.output.includes(SECRET));
      assert.equal(JSON.stringify(await supers()), before);
    });

    test("a missing credential stops it (exit 1): it never invents a default account or password", async () => {
      for (const vars of [{ BOOTSTRAP_SUPER_ADMIN_PASSWORD: "" }, { BOOTSTRAP_SUPER_ADMIN_EMAIL: "" }]) {
        const res = runScript(vars);
        assert.equal(res.status, 1, res.output);
        assert.match(res.stderr, /Set BOOTSTRAP_SUPER_ADMIN_EMAIL and BOOTSTRAP_SUPER_ADMIN_PASSWORD/);
      }
      assert.equal((await supers()).length, 0);
    });

    test("a weak password stops it (exit 1) with the rules - not the password - and creates nothing", async () => {
      const res = runScript({ BOOTSTRAP_SUPER_ADMIN_PASSWORD: "weakpass" });
      assert.equal(res.status, 1, res.output);
      assert.match(res.stderr, /does not meet the password policy/);
      assert.ok(!res.output.includes("weakpass"));
      assert.equal((await supers()).length, 0);
    });

    test("an unreachable database fails with exit 1 and an explanation that holds no credential, no address and no connection string", async () => {
      const res = runScript({ DATABASE_URL: "postgresql://nobody:hunter2-secret@127.0.0.1:1/none_test?connect_timeout=2" });
      assert.equal(res.status, 1, res.output);
      assert.ok(!res.output.includes(SECRET) && !res.output.includes("hunter2-secret") && !res.output.includes(EMAIL) && !res.output.includes("scrypt$"));
      assert.match(res.stderr, /Bootstrap failed:/);
    });
  });

  describe("there is no way in through the API", () => {
    test("no registration or bootstrap route exists, and anonymous account creation is refused", async () => {
      for (const [method, route] of [["post", "/api/auth/register"], ["post", "/api/auth/bootstrap"], ["post", "/api/bootstrap"], ["post", "/api/bootstrap/super-admin"], ["get", "/api/bootstrap"], ["post", "/api/setup"]]) {
        const res = await h.req(null, method, route, method === "get" ? undefined : { email: EMAIL, password: SECRET });
        assert.equal(res.status, 404, `${method} ${route}`);
        assert.equal(res.body.error.code, "NOT_FOUND");
      }
      const anonymous = await h.req(null, "post", "/api/users", { name: "Root Person", email: EMAIL, password: SECRET, role: "SUPER_ADMIN" });
      assert.equal(anonymous.status, 401);
      assert.equal((await supers()).length, 0);
    });

    test("even an ADMIN or a SUPER_ADMIN cannot create a SUPER_ADMIN through POST /api/users", async () => {
      const w = await seedWorld();
      for (const actor of [w.admin, w.superAdmin]) {
        const res = await h.req(actor, "post", "/api/users", { name: "Root Person", email: "root.person@hr.test", password: SECRET, role: "SUPER_ADMIN" });
        assert.equal(res.status, 403);
      }
      assert.equal((await supers()).length, 1, "only the world's own");
    });
  });
});
