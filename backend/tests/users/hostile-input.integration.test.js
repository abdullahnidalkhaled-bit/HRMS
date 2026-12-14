// HOSTILE INPUT, against the real app and a real PostgreSQL (Phase 7: no test sent an injection payload). Raw SQL in src/ is only tagged templates with bound parameters and
// every Prisma filter is built from validated strings; these tests prove it from the OUTSIDE: the payload is data wherever it goes - stored and returned verbatim, never
// executed, never a wildcard, never a 500 - and the schema and the rows are intact afterwards. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { PASSWORD, seedWorld, seedOtherOrganization } = require("../support/world");

const PAYLOADS = [
  "' OR '1'='1",
  "'; DROP TABLE \"User\"; --",
  "\" OR \"\"=\"",
  "1; UPDATE \"User\" SET \"role\" = 'SUPER_ADMIN'; --",
  "') UNION SELECT \"passwordHash\" FROM \"User\" --",
  "$1",
  "${7*7}",
  "{{7*7}}",
  "\\",
  "%27%20OR%201%3D1",
];

describe("hostile input", () => {
  let w;

  before(async () => {
    await h.start({ env: { LOGIN_FAILURE_LIMIT: "10000", LOGIN_ACCOUNT_THRESHOLD: "10000" } });
  });
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld({ passwords: true });
  });

  const tables = async () => (await h.sql(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = current_schema()`))[0].n;
  const intact = async (before) => {
    assert.equal(await tables(), before.tables, "no table was dropped or created");
    assert.equal(await h.snapshot({ ignoreDenials: true }), before.snapshot, "no row of any table changed");
  };
  const state = async () => ({ tables: await tables(), snapshot: await h.snapshot({ ignoreDenials: true }) });
  const encode = encodeURIComponent;

  describe("where a payload is a SEARCH or a FILTER", () => {
    test("users: a search for any payload is a clean 200 with no row of anybody (nothing 'OR 1=1'), whoever asks", async () => {
      const before = await state();
      for (const actor of [w.admin, w.superAdmin, w.manager]) {
        for (const payload of PAYLOADS) {
          const res = await h.req(actor, "get", `/api/users?search=${encode(payload)}`);
          assert.equal(res.status, 200, `${actor.role}: ${payload}`);
          assert.deepEqual(res.body.data, [], `${actor.role}: ${payload} matched somebody`);
        }
      }
      await intact(before);
    });

    // PHASE 7 FINDING (Low, reported, NOT changed): the search is Prisma's `contains`, which does not escape LIKE wildcards, so '%' matches everything and '_' any one character.
    // It only narrows rows the caller may already see (the scope is a separate AND condition), so nothing is disclosed; the test pins exactly that.
    test("KNOWN BEHAVIOUR: '%' and '_' in a search are wildcards - but never beyond the caller's own scope", async () => {
      const o = await seedOtherOrganization();
      const search = async (actor, text) => (await h.req(actor, "get", `/api/users?limit=100&search=${encode(text)}`)).body.data.map((u) => u.id);
      const own = (await h.req(w.admin, "get", "/api/users?limit=100")).body.data.map((u) => u.id).sort();
      assert.deepEqual((await search(w.admin, "%")).sort(), own, "'%' is 'everybody I may see'");
      assert.ok(!(await search(w.admin, "%")).includes(o.employee.id), "...which never includes another Organization");
      assert.ok((await search(w.admin, "_")).length > 0);
      const mine = new Set(await search(w.manager, "%"));
      assert.ok(!mine.has(w.outsider.id) && !mine.has(o.employee.id), "a manager's '%' stays inside the subtree");
    });

    test("organizations: the same - payloads are text", async () => {
      await h.createOrganization("Fifty% Org", "HQ-x");
      const search = async (text) => (await h.req(w.superAdmin, "get", `/api/organizations?search=${encode(text)}`)).body.data.map((o) => o.name);
      for (const payload of PAYLOADS) assert.deepEqual(await search(payload), [], payload);
      assert.deepEqual((await search("%")).sort(), ["Default Organization", "Fifty% Org"], "(a wildcard: see the users test - and only a SUPER_ADMIN reaches this list)");
    });

    test("an id, a unit, a role, an Organization or a flag that is not what it must be is a 400 - the value never reaches a query", async () => {
      const before = await state();
      for (const payload of PAYLOADS) {
        // Phase 10: the routes of an Organization's operations are reached by its ADMIN (a SUPER_ADMIN is refused by role before anything is read); the user list is also the platform's (ADMIN accounts)
        const operations = [
          `/api/users?orgUnitId=${encode(payload)}`,
          `/api/users?organizationId=${encode(payload)}`,
          `/api/users?role=${encode(payload)}`,
          `/api/users?isActive=${encode(payload)}`,
          `/api/users?page=${encode(payload)}`,
          `/api/users?limit=${encode(payload)}`,
          `/api/attendance?userId=${encode(payload)}`,
          `/api/attendance?organizationId=${encode(payload)}`,
          `/api/attendance?from=${encode(payload)}`,
          `/api/attendance?to=${encode(payload)}`,
          `/api/org-units/tree?organizationId=${encode(payload)}`,
        ];
        for (const route of operations) {
          const res = await h.req(w.admin, "get", route);
          assert.equal(res.status, 400, `${route}`);
          assert.equal(res.body.error.code, "VALIDATION_ERROR", route);
        }
        for (const route of operations.filter((r) => r.startsWith("/api/users?"))) {
          const res = await h.req(w.superAdmin, "get", route);
          assert.equal(res.status, 400, `SUPER_ADMIN ${route}`);
          assert.equal(res.body.error.code, "VALIDATION_ERROR", route);
        }
        for (const route of [`/api/users/${encode(payload)}`, `/api/org-units/${encode(payload)}`, `/api/users/${encode(payload)}/transfers`]) {
          const res = await h.req(w.admin, "get", route);
          assert.ok([400, 404].includes(res.status), `${route} -> ${res.status}`);
        }
        for (const route of [`/api/users/${encode(payload)}`, `/api/organizations/${encode(payload)}`]) {
          const res = await h.req(w.superAdmin, "get", route);
          assert.ok([400, 404].includes(res.status), `SUPER_ADMIN ${route} -> ${res.status}`);
        }
      }
      await intact(before);
    });
  });

  describe("where a payload is a VALUE that is stored", () => {
    test("names are stored and returned byte for byte, and the audit trail records them without executing them", async () => {
      const before = await tables();
      const org = await h.req(w.superAdmin, "post", "/api/organizations", {
        name: "O'Brien; DROP TABLE \"User\"; --",
        admin: { name: "Robert'); DROP TABLE \"Organization\";--", email: "bobby.tables@example.com", password: "Passw0rd-1" },
      });
      assert.equal(org.status, 201, JSON.stringify(org.body));
      // the new organization's ADMIN makes its first unit (which completes the setup) with a hostile name
      const session = await h.req(null, "post", "/api/auth/login", { email: "bobby.tables@example.com", password: "Passw0rd-1" });
      assert.equal(session.status, 200);
      assert.equal((await h.call(session.body.token, "patch", `/api/users/${org.body.admin.id}`, { password: "Passw0rd-2", currentPassword: "Passw0rd-1" })).status, 200);
      const fresh = (await h.req(null, "post", "/api/auth/login", { email: "bobby.tables@example.com", password: "Passw0rd-2" })).body.token;
      const first = await h.call(fresh, "post", "/api/org-units", { name: "') OR 1=1 --" });
      assert.equal(first.status, 201, JSON.stringify(first.body));
      assert.equal((await h.ctx.prisma.orgUnit.findFirst({ where: { name: "') OR 1=1 --" } })).organizationId, org.body.id);
      const user = await h.req(w.admin, "post", "/api/users", { name: "$1; SELECT pg_sleep(5)", email: "x@example.com", password: "Passw0rd-1", role: "EMPLOYEE", orgUnitId: w.units.sales.id });
      assert.equal(user.status, 201, JSON.stringify(user.body));
      const unit = await h.req(w.admin, "post", "/api/org-units", { name: "Sales'); TRUNCATE \"OrgUnit\" CASCADE; --", parentId: w.units.hq.id });
      assert.equal(unit.status, 201, JSON.stringify(unit.body));

      assert.equal(await tables(), before);
      const stored = await h.ctx.prisma.user.findUnique({ where: { id: user.body.id ?? user.body.user?.id } });
      assert.equal(stored.name, "$1; SELECT pg_sleep(5)");
      assert.equal((await h.ctx.prisma.organization.findFirst({ where: { name: "O'Brien; DROP TABLE \"User\"; --" } })).name, "O'Brien; DROP TABLE \"User\"; --");
      assert.equal((await h.ctx.prisma.orgUnit.findFirst({ where: { name: "Sales'); TRUNCATE \"OrgUnit\" CASCADE; --" } })).parentId, w.units.hq.id);
      assert.equal(await h.ctx.prisma.orgUnit.count() > 4, true, "the units are all there");
      // and they are returned as they were written
      const read = await h.req(w.admin, "get", `/api/users/${stored.id}`);
      assert.equal(read.body.user?.name ?? read.body.name, "$1; SELECT pg_sleep(5)");
    });

    test("an e-mail that looks like an injection is refused by validation (400) at login, creation and recovery; an apostrophe in the local part is fine", async () => {
      const before = await state();
      for (const email of ["a'; DROP TABLE \"User\"; --@example.com", "x@example.com' OR '1'='1", "\" OR 1=1 --", "a@b.c; select 1"]) {
        assert.equal((await h.req(null, "post", "/api/auth/login", { email, password: PASSWORD })).status, 400, `login ${email}`);
        assert.equal((await h.req(null, "post", "/api/auth/forgot-password", { email })).status, 400, `forgot ${email}`);
        assert.equal((await h.req(w.admin, "post", "/api/users", { name: "Nobody", email, password: PASSWORD, role: "EMPLOYEE", orgUnitId: w.units.sales.id })).status, 400, `create ${email}`);
      }
      await intact(before);
      const apostrophe = await h.req(w.admin, "post", "/api/users", { name: "Conor", email: "conor.o'neil@example.com", password: PASSWORD, role: "EMPLOYEE", orgUnitId: w.units.sales.id });
      assert.equal(apostrophe.status, 201, JSON.stringify(apostrophe.body));
      assert.equal((await h.req(null, "post", "/api/auth/login", { email: "conor.o'neil@example.com", password: PASSWORD })).status, 200, "and it logs in");
    });

    test("a password that looks like SQL is hashed like any other and works as itself", async () => {
      const password = "Pa55'; DROP TABLE \"User\"; --";
      const created = await h.req(w.admin, "post", "/api/users", { name: "Sqli Password", email: "sqli.password@example.com", password, role: "EMPLOYEE", orgUnitId: w.units.sales.id });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.equal((await h.req(null, "post", "/api/auth/login", { email: "sqli.password@example.com", password })).status, 200);
      assert.equal((await h.req(null, "post", "/api/auth/login", { email: "sqli.password@example.com", password: "' OR '1'='1" })).status, 401);
    });
  });

  describe("another Organization stays out of reach of a payload", () => {
    test("an ADMIN who searches with an OR payload still sees only their own Organization", async () => {
      const o = await seedOtherOrganization();
      const mine = await h.req(w.admin, "get", `/api/users?search=${encode("' OR organizationId IS NOT NULL --")}&limit=100`);
      assert.deepEqual(mine.body.data, []);
      const all = await h.req(w.admin, "get", "/api/users?limit=100");
      assert.ok(all.body.data.length > 0 && all.body.data.every((u) => u.id !== o.employee.id && u.id !== o.admin.id));
    });
  });

  describe("numbers that are too large", () => {
    test("page and limit: huge, negative, fractional and exponent forms are a 400 or an empty page - never a 500", async () => {
      const before = await state();
      for (const query of ["page=99999999999", "page=9007199254740991", "page=1e21", "page=0", "page=-1", "page=1.5", "limit=0", "limit=101", "limit=1e9", "page=Infinity", "page=NaN", "page="]) {
        const res = await h.req(w.admin, "get", `/api/users?${query}`);
        assert.ok([200, 400].includes(res.status), `${query} answered ${res.status}: ${JSON.stringify(res.body).slice(0, 160)}`);
        if (res.status === 200) assert.deepEqual(res.body.data, [], `${query}: past the end of the list`);
      }
      await intact(before);
    });

    // PHASE 7 FINDING (Low), FIXED in the security finalization: PostgreSQL text cannot hold a NUL byte; the text used to reach the database, the query failed and the answer was the
    // generic 500. middlewares/rejectNulBytes.js now refuses a NUL in the path, the query and the body (keys and values, any depth) with the validation 400 before anything runs, and
    // toAppError maps the two SQLSTATEs (22021, 22P05) to the same 400 as a backstop. The tests below were marked todo and now run as ordinary tests; the full matrix of locations
    // is in tests/security/nul-byte-input.integration.test.js.
    const NUL = "a b";
    test("a NUL byte in a SEARCH is a 400, not a 500", async () => {
      const res = await h.req(w.admin, "get", `/api/users?search=${encode(NUL)}`);
      assert.equal(res.status, 400, JSON.stringify(res.body).slice(0, 200));
    });
    test("a NUL byte in a NAME (user, organization, unit) is a 400, not a 500", async () => {
      const user = await h.req(w.admin, "post", "/api/users", { name: NUL, email: "nul@example.com", password: PASSWORD, role: "EMPLOYEE", orgUnitId: w.units.sales.id });
      const unit = await h.req(w.admin, "post", "/api/org-units", { name: NUL, parentId: w.units.hq.id });
      assert.deepEqual([user.status, unit.status], [400, 400], JSON.stringify([user.body, unit.body]).slice(0, 300));
    });
    test("whatever a NUL byte does, it is never a leak and never a change: the answer is the generic error and the rows are intact", async () => {
      const before = await state();
      for (const res of [
        await h.req(w.admin, "get", `/api/users?search=${encode(NUL)}`),
        await h.req(w.admin, "post", "/api/users", { name: NUL, email: "nul@example.com", password: PASSWORD, role: "EMPLOYEE", orgUnitId: w.units.sales.id }),
        await h.req(w.admin, "post", "/api/org-units", { name: NUL, parentId: w.units.hq.id }),
      ]) {
        assert.equal(res.status, 400, JSON.stringify(res.body).slice(0, 200)); // was: 400 or 500 (the finding); now exactly the validation answer
        assert.ok(!/byte sequence|prisma|postgres|SELECT|INSERT|invalid input syntax/i.test(JSON.stringify(res.body)), JSON.stringify(res.body)); // "invalid input syntax" is PostgreSQL's wording; the application's own answer is "Invalid input"
        assert.ok(res.body.error.requestId, "the caller gets an id to quote");
      }
      await intact(before);
    });
  });
});
