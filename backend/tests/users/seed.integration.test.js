const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");
const h = require("../support/db");

// The seed script (prisma/seed.js) creates the first administrator with the SAME rules as the API: the e-mail address is
// normalized, the password must meet the policy, and neither the password nor its hash is ever printed. Since Phase 1 the
// administrator belongs to an Organization (and to no unit): the seed uses the installation's one, or creates it - together with
// its first unit, because an Organization always has one - on a new database.
const SEED = path.resolve(__dirname, "..", "..", "prisma", "seed.js");
const STRONG = "Seed-admin-pass-9";

describe("prisma/seed.js", () => {
  before(() => h.start());
  after(h.stop);
  beforeEach(h.reset);

  // The real script, in a child process, against the test schema; cwd is empty so no .env file is read.
  function seed(vars = {}) {
    const res = spawnSync(process.execPath, [SEED], {
      cwd: os.tmpdir(),
      env: { ...process.env, SEED_ADMIN_EMAIL: "admin@hr.test", SEED_ADMIN_PASSWORD: STRONG, ...vars },
      encoding: "utf8",
      timeout: 60_000,
    });
    return { status: res.status, stdout: res.stdout, stderr: res.stderr, output: `${res.stdout}\n${res.stderr}` };
  }
  const users = () => h.ctx.prisma.user.findMany({ orderBy: { createdAt: "asc" } });
  const login = (email, password) => h.req(null, "post", "/api/auth/login", { email, password });

  test("creates an active ADMIN with a versioned scrypt hash, and that administrator can log in", async () => {
    const res = seed();
    assert.equal(res.status, 0, res.output);
    assert.match(res.stdout, /Admin ready: admin@hr\.test/);

    const [admin, ...others] = await users();
    assert.equal(others.length, 0);
    assert.equal(admin.email, "admin@hr.test");
    assert.equal(admin.role, "ADMIN");
    assert.equal(admin.isActive, true);
    assert.equal(admin.mustChangePassword, false);
    assert.equal(admin.tokenVersion, 0);
    assert.match(admin.passwordHash, /^scrypt\$4096\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/);

    const session = await login("admin@hr.test", STRONG);
    assert.equal(session.status, 200);
    assert.equal(session.body.user.role, "ADMIN");
    assert.equal((await h.call(session.body.token, "get", "/api/users")).status, 200);
  });

  describe("the Organization of the administrator", () => {
    test("on a NEW database the seed creates the Organization together with its first unit, and the ADMIN belongs to it, without a unit", async () => {
      assert.equal(await h.ctx.prisma.organization.count(), 0, "a freshly migrated database has no Organization");
      assert.equal(seed().status, 0);

      const organizations = await h.ctx.prisma.organization.findMany({ include: { orgUnits: true } });
      assert.equal(organizations.length, 1);
      assert.equal(organizations[0].name, "Default Organization");
      assert.equal(organizations[0].isActive, true);
      assert.equal(organizations[0].orgUnits.length, 1, "an Organization always has a unit");
      assert.equal(organizations[0].orgUnits[0].isActive, true);

      const [admin] = await users();
      assert.equal(admin.organizationId, organizations[0].id);
      assert.equal(admin.orgUnitId, null, "an ADMIN has no unit");
    });

    test("it reuses the installation's existing Organization (the one the migration created) instead of making another", async () => {
      const existing = await h.useDefaultOrganization();
      assert.equal(seed().status, 0);
      assert.equal(await h.ctx.prisma.organization.count(), 1);
      assert.equal(await h.ctx.prisma.orgUnit.count(), 1, "no extra unit either");
      assert.equal((await users())[0].organizationId, existing.id);
    });

    test("running it again does not create a second Organization, unit or administrator", async () => {
      assert.equal(seed().status, 0);
      assert.equal(seed().status, 0);
      assert.equal(await h.ctx.prisma.organization.count(), 1);
      assert.equal(await h.ctx.prisma.orgUnit.count(), 1);
      assert.equal(await h.ctx.prisma.user.count(), 1);
    });

    test("with SEVERAL Organizations the seed refuses to choose one, and creates nothing", async () => {
      await h.createOrganization("First organization", "Unit");
      await h.createOrganization("Second organization", "Unit");
      const res = seed();
      assert.equal(res.status, 1, res.output);
      assert.match(res.stderr, /several Organizations exist: the seed cannot choose one/);
      assert.equal(await h.ctx.prisma.user.count(), 0);
    });
  });

  test("never prints the password or its hash (stdout and stderr, success and failure)", async () => {
    const ok = seed();
    const hash = (await users())[0].passwordHash;
    assert.ok(!ok.output.includes(STRONG));
    assert.ok(!ok.output.includes(hash));
    assert.ok(!ok.output.includes(hash.split("$").at(-1)));

    const weak = seed({ SEED_ADMIN_EMAIL: "other@hr.test", SEED_ADMIN_PASSWORD: "weakpassword" });
    assert.notEqual(weak.status, 0);
    assert.ok(!weak.output.includes("weakpassword"), "a rejected password is not echoed either");
  });

  test("the e-mail address is normalized (trimmed, lower-cased), so the administrator can log in with it", async () => {
    const res = seed({ SEED_ADMIN_EMAIL: "  Admin.User@HR.Test  " });
    assert.equal(res.status, 0, res.output);
    assert.equal((await users())[0].email, "admin.user@hr.test");
    assert.equal((await login("admin.user@hr.test", STRONG)).status, 200);
    assert.equal((await login("ADMIN.USER@HR.TEST", STRONG)).status, 200);
  });

  test("it is idempotent: running it again changes nothing, not even the password hash", async () => {
    assert.equal(seed().status, 0);
    const [first] = await users();

    const again = seed();
    assert.equal(again.status, 0, again.output);
    const rows = await users();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].passwordHash, first.passwordHash, "the stored hash is untouched");
    assert.equal(rows[0].id, first.id);
  });

  test("running it with a different password later does NOT overwrite the administrator's password (no silent takeover)", async () => {
    assert.equal(seed().status, 0);
    const hashBefore = (await users())[0].passwordHash;
    const second = seed({ SEED_ADMIN_PASSWORD: "Another-seed-pass-1" });
    assert.equal(second.status, 0, second.output);
    assert.equal((await users())[0].passwordHash, hashBefore);
    assert.equal((await login("admin@hr.test", STRONG)).status, 200, "the original password still works");
    assert.equal((await login("admin@hr.test", "Another-seed-pass-1")).status, 401, "the new one was not applied");
  });

  describe("the password policy applies (the same rules as POST /api/users)", () => {
    const weak = {
      "too short": "Ab1",
      "seven characters": "Abcdef1",
      "no digit": "OnlyLettersHere",
      "no letter": "1234567890",
      "longer than 128 characters": `${"a".repeat(128)}1`,
      "spaces only": "          ",
    };
    for (const [label, password] of Object.entries(weak)) {
      test(`${label}: the seed stops with an explanation, exit code 1 and creates nothing`, async () => {
        const res = seed({ SEED_ADMIN_PASSWORD: password });
        assert.equal(res.status, 1, res.output);
        assert.match(res.stderr, /Seed failed: SEED_ADMIN_PASSWORD does not meet the password policy/);
        assert.equal((await users()).length, 0, "no account was created");
        assert.equal(await h.ctx.prisma.organization.count(), 0, "no Organization was created either (the policy is checked first)");
        assert.ok(!res.output.includes(password.trim()) || password.trim() === "", "the rejected password is not echoed");
      });
    }

    test("the policy boundary is accepted: 8 characters with a letter and a digit", async () => {
      assert.equal(seed({ SEED_ADMIN_PASSWORD: "Abcdefg1" }).status, 0);
    });
  });

  describe("configuration problems", () => {
    test("a missing or empty password or e-mail stops the seed (it never invents a default administrator)", async () => {
      for (const vars of [{ SEED_ADMIN_PASSWORD: "" }, { SEED_ADMIN_EMAIL: "" }, { SEED_ADMIN_EMAIL: "", SEED_ADMIN_PASSWORD: "" }]) {
        const res = seed(vars);
        assert.equal(res.status, 1, JSON.stringify(vars));
        assert.match(res.stderr, /Set SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD in \.env/);
      }
      assert.equal((await users()).length, 0);
    });

    test("an invalid e-mail address stops the seed", async () => {
      for (const email of ["not-an-email", "a@", "@b.co", "two@@b.co", "a b@c.co", `${"a".repeat(260)}@b.co`]) {
        const res = seed({ SEED_ADMIN_EMAIL: email });
        assert.equal(res.status, 1, email.slice(0, 30));
        assert.match(res.stderr, /SEED_ADMIN_EMAIL is not a valid e-mail address/);
      }
      assert.equal((await users()).length, 0);
    });

    test("an e-mail address that already belongs to a NON-administrator is refused and that account is left alone", async () => {
      await h.useDefaultOrganization();
      const employee = await h.createUser("EMPLOYEE", h.ctx.mainUnit.id, { password: "Passw0rd-1" });
      const before = (await users())[0];

      const res = seed({ SEED_ADMIN_EMAIL: employee.email });
      assert.equal(res.status, 1, res.output);
      assert.match(res.stderr, /already exists and is not an administrator/);
      const after = (await users())[0];
      assert.equal(after.role, "EMPLOYEE", "not promoted");
      assert.equal(after.passwordHash, before.passwordHash, "password untouched");
      assert.equal((await login(employee.email, STRONG)).status, 401);
    });

    test("an unreachable database fails with exit code 1 and a message, not a hang", () => {
      const res = seed({ DATABASE_URL: "postgresql://nobody:nobody@127.0.0.1:1/none_test?connect_timeout=2" });
      assert.equal(res.status, 1);
      assert.match(res.stderr, /Seed failed/);
      assert.ok(!res.output.includes(STRONG));
      assert.ok(!res.output.includes("nobody:nobody"), "the connection string (with its password) is not printed");
    });
  });
});
