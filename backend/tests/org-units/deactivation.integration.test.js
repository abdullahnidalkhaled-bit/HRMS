// "Organizational units are DEACTIVATED, never physically deleted." The endpoint DELETE /api/org-units/:id keeps its contract (204,
// 404, 409 UNIT_NOT_EMPTY, 409 LAST_ORG_UNIT) but sets "isActive" = false instead of deleting the row, and to every endpoint of the
// API a deactivated unit is gone, as a deleted one was. The application role (which the app under test runs as) has no DELETE privilege
// on "OrgUnit". Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const h = require("../support/db");
const { seedWorld, PASSWORD } = require("../support/world");
const { sleep, deferred, attempt } = require("../support/concurrency");

const ROOT = path.resolve(__dirname, "..", "..");

describe("units are deactivated, never deleted", () => {
  before(() => h.start());
  after(h.stop);
  beforeEach(h.reset);

  const remove = (user, unit) => h.req(user, "delete", `/api/org-units/${unit.id}`);
  const rowOf = (unit) => h.ctx.prisma.orgUnit.findUnique({ where: { id: unit.id } });
  const rowCount = () => h.ctx.prisma.orgUnit.count();
  const tree = async (user) => (await h.req(user, "get", "/api/org-units/tree")).body;
  const names = (nodes) => nodes.flatMap((n) => [n.name, ...names(n.children)]).sort();

  // ---- 1-4: what DELETE does ---------------------------------------------------------------------------------------------------
  describe("what DELETE /api/org-units/:id does", () => {
    test("1. it does not physically delete: 204, and the number of OrgUnit rows is exactly what it was", async () => {
      const w = await seedWorld();
      const before = await rowCount();
      const res = await remove(w.admin, w.units.empty);
      assert.equal(res.status, 204);
      assert.equal(await rowCount(), before);
    });

    test("2. the unit is still there afterwards, with every one of its own values unchanged", async () => {
      const w = await seedWorld();
      const before = await rowOf(w.units.empty);
      await remove(w.admin, w.units.empty);
      const after = await rowOf(w.units.empty);
      assert.ok(after, "the row exists");
      for (const column of ["id", "name", "parentId", "organizationId", "createdAt"]) assert.deepEqual(after[column], before[column], column);
    });

    test("3. the only thing that changes is isActive (true -> false); the row stays reachable by the database, not by the API", async () => {
      const w = await seedWorld();
      assert.equal((await rowOf(w.units.empty)).isActive, true);
      await remove(w.admin, w.units.empty);
      assert.equal((await rowOf(w.units.empty)).isActive, false);
    });

    test("4. users and historical records are untouched: users, attendance, every audit row of before, and the other units", async () => {
      const w = await seedWorld();
      await h.seedSession(w.employee, { checkedInHoursAgo: 60, workedHours: 8 });
      await h.seedSession(w.manager, { checkedInHoursAgo: 36, workedHours: 7 });
      await remove(w.admin, w.units.sales).then((res) => assert.equal(res.status, 409)); // the audit trail already has rows by now
      const snapshot = async () => ({
        users: JSON.stringify(await h.ctx.prisma.user.findMany({ orderBy: { id: "asc" } })),
        attendance: JSON.stringify(await h.ctx.prisma.attendance.findMany({ orderBy: { id: "asc" } })),
        audit: await h.ctx.prisma.auditLog.findMany({ orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
        otherUnits: JSON.stringify(await h.ctx.prisma.orgUnit.findMany({ where: { id: { not: w.units.empty.id } }, orderBy: { id: "asc" } })),
        organizations: JSON.stringify(await h.ctx.prisma.organization.findMany({ orderBy: { id: "asc" } })),
      });
      const before = await snapshot();
      assert.equal((await remove(w.admin, w.units.empty)).status, 204);
      const after = await snapshot();

      assert.equal(after.users, before.users, "users");
      assert.equal(after.attendance, before.attendance, "attendance");
      assert.equal(after.otherUnits, before.otherUnits, "every other unit");
      assert.equal(after.organizations, before.organizations, "organizations");
      assert.equal(after.audit.length, before.audit.length + 1, "exactly ONE audit row was added");
      assert.deepEqual(JSON.stringify(after.audit.slice(0, before.audit.length)), JSON.stringify(before.audit), "and no existing audit row changed");

      const added = after.audit.at(-1);
      assert.equal(added.action, "ORG_UNIT_DEACTIVATED");
      assert.equal(added.entity, "OrgUnit");
      assert.equal(added.entityId, w.units.empty.id);
      assert.equal(added.actorId, w.admin.id);
      assert.equal(added.before.isActive, true);
      assert.equal(added.after.isActive, false);
      assert.equal(added.after.name, "Empty");
    });

    test("employees are NOT moved: a unit that still has users (or active child units) is refused, and nothing changes", async () => {
      const w = await seedWorld();
      const before = await h.snapshot();
      const withUsers = await remove(w.admin, w.units.sales);
      assert.equal(withUsers.status, 409);
      assert.equal(withUsers.body.error.code, "UNIT_NOT_EMPTY");
      assert.deepEqual(withUsers.body.error.details, { children: 0, users: 3 });
      const withChild = await remove(w.admin, w.units.hq);
      assert.equal(withChild.status, 409);
      assert.deepEqual(withChild.body.error.details, { children: 1, users: 0 });
      assert.equal(await h.snapshot(), before, "no unit, user or audit row changed");
    });

    test("a unit whose only child was deactivated can be deactivated in turn (the children that count are the ACTIVE ones)", async () => {
      const w = await seedWorld();
      const child = (await h.req(w.admin, "post", "/api/org-units", { name: "Child of Empty", parentId: w.units.empty.id })).body;
      assert.equal((await remove(w.admin, w.units.empty)).status, 409, "an active child blocks it");
      assert.equal((await remove(w.admin, child)).status, 204);
      assert.equal((await remove(w.admin, w.units.empty)).status, 204);
      assert.equal(await rowCount(), 5, "the four units of the world and the child: both deactivations left every row in place");
    });

    test("only an ADMIN can do it, as before", async () => {
      const w = await seedWorld();
      const before = await h.snapshot();
      for (const [caller, status] of [[null, 401], [w.employee, 403], [w.manager, 403]]) {
        assert.equal((await remove(caller, w.units.empty)).status, status);
      }
      assert.equal(await h.snapshot(), before);
    });
  });

  // ---- 5-6: the invariants -----------------------------------------------------------------------------------------------------
  describe("the last active unit of an active Organization", () => {
    let admin;
    let main;
    beforeEach(async () => {
      await h.useDefaultOrganization();
      main = h.ctx.mainUnit;
      admin = await h.createUser("ADMIN");
    });
    const create = async (name) => (await h.req(admin, "post", "/api/org-units", { name })).body;

    test("5. it cannot be deactivated: 409 LAST_ORG_UNIT, the unit stays active (a single unit row: the original answer)", async () => {
      const res = await remove(admin, main);
      assert.equal(res.status, 409);
      assert.equal(res.body.error.code, "LAST_ORG_UNIT");
      assert.match(res.body.error.message, /must keep at least one organizational unit/);
      assert.equal((await rowOf(main)).isActive, true);
    });

    test("5b. ... nor when the other units are deactivated ones: the active-unit rule answers, and nothing changes", async () => {
      const second = await create("Second");
      assert.equal((await remove(admin, second)).status, 204);
      const before = await h.snapshot();
      const res = await remove(admin, main);
      assert.equal(res.status, 409);
      assert.equal(res.body.error.code, "LAST_ORG_UNIT");
      assert.match(res.body.error.message, /active organization must keep at least one active organizational unit/);
      assert.equal(await h.snapshot(), before);
    });

    test("6. a unit can be deactivated while another active unit remains, and the others stay active", async () => {
      const second = await create("Second");
      const third = await create("Third");
      assert.equal((await remove(admin, second)).status, 204);
      assert.equal((await rowOf(second)).isActive, false);
      assert.equal((await rowOf(main)).isActive, true);
      assert.equal((await rowOf(third)).isActive, true);
      assert.equal((await remove(admin, third)).status, 204, "main is the other active unit");
      assert.equal((await remove(admin, main)).status, 409, "now it is the last one");
    });

    test("the database refuses it too, whoever tries: SQLSTATE 23514 for the last active unit, even as a direct UPDATE by the application role", async () => {
      const rt = h.runtimeClient();
      const error = await h.failure(rt.$executeRawUnsafe(`UPDATE "OrgUnit" SET "isActive" = false WHERE "id" = $1`, main.id));
      assert.equal(error?.code, "23514");
      assert.match(error.message, /must keep at least one (active )?organizational unit/);
      assert.equal((await rowOf(main)).isActive, true);
    });
  });

  // ---- 7: the application role cannot delete ---------------------------------------------------------------------------------------
  describe("7. the application role cannot physically delete a unit", () => {
    test("a direct DELETE is denied by the privilege rule (42501) - for an empty unit, for a deactivated one, and with TRUNCATE - and the app itself still works", async () => {
      const w = await seedWorld();
      const rt = h.runtimeClient();
      await remove(w.admin, w.units.empty); // now deactivated: the database has the row, the API does not
      for (const unit of [w.units.empty, w.units.ops]) {
        const denied = await h.failure(rt.$executeRawUnsafe(`DELETE FROM "OrgUnit" WHERE "id" = $1`, unit.id));
        assert.equal(denied?.code, "42501");
        assert.match(denied.message, /permission denied for table/i);
        assert.ok(await rowOf(unit), "the row is still there");
      }
      assert.equal((await h.failure(rt.$executeRawUnsafe(`TRUNCATE "OrgUnit" CASCADE`)))?.code, "42501");
      // ordinary unit operations work under the restricted role: create, rename, move, deactivate
      const created = await h.req(w.admin, "post", "/api/org-units", { name: "New unit", parentId: w.units.hq.id });
      assert.equal(created.status, 201);
      assert.equal((await h.req(w.admin, "patch", `/api/org-units/${created.body.id}`, { name: "Renamed unit" })).status, 200);
      assert.equal((await h.req(w.admin, "patch", `/api/org-units/${created.body.id}`, { parentId: w.units.ops.id })).status, 200);
      assert.equal((await remove(w.admin, created.body)).status, 204);
    });

    test("no code of the application can delete one: nothing in src/ deletes from OrgUnit (a later phase must not bring it back as the normal operation)", () => {
      const files = [];
      (function walk(dir) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.name.endsWith(".js")) files.push(full);
        }
      })(path.join(ROOT, "src"));
      const offenders = files.filter((file) => {
        const code = fs.readFileSync(file, "utf8").replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
        return /orgUnit\s*\.\s*(delete|deleteMany)\b|DELETE\s+FROM\s+"OrgUnit"|TRUNCATE[^;]*"OrgUnit"/i.test(code);
      });
      assert.deepEqual(offenders.map((file) => path.relative(ROOT, file)), []);
    });
  });

  // ---- 8: reads and lists keep their contract; a deactivated unit is gone from them ----------------------------------------------------
  describe("8. listing and reading keep the current contract, and a deactivated unit is gone, as a deleted one was", () => {
    test("the shapes are exactly the same: the tree nodes and GET /:id", async () => {
      const w = await seedWorld();
      const nodes = await tree(w.admin);
      assert.ok(nodes.length >= 1);
      assert.deepEqual(Object.keys(nodes[0]).sort(), ["children", "id", "name", "parentId"]);
      const one = await h.req(w.admin, "get", `/api/org-units/${w.units.sales.id}`);
      assert.equal(one.status, 200);
      assert.deepEqual(Object.keys(one.body).sort(), ["_count", "createdAt", "id", "name", "parent", "parentId", "updatedAt"]);
      assert.deepEqual(Object.keys(one.body._count).sort(), ["children", "users"]);
      assert.deepEqual(one.body._count, { children: 0, users: 3 });
      assert.deepEqual(one.body.parent, { id: w.units.hq.id, name: "HQ" });
    });

    test("after DELETE the unit is gone from the tree of an ADMIN (also through the cache), of its MANAGER and of nobody else", async () => {
      const w = await seedWorld();
      const child = (await h.req(w.admin, "post", "/api/org-units", { name: "Team Alpha", parentId: w.units.sales.id })).body;
      assert.ok(names(await tree(w.admin)).includes("Team Alpha"), "present (and now cached for the admin)");
      assert.ok(names(await tree(w.manager)).includes("Team Alpha"));
      assert.equal((await remove(w.admin, child)).status, 204);
      assert.ok(!names(await tree(w.admin)).includes("Team Alpha"), "gone for the admin at once: the cache was cleared");
      assert.ok(!names(await tree(w.manager)).includes("Team Alpha"), "gone for the manager of its parent");
      assert.deepEqual(names(await tree(w.employee)), ["Sales"], "the employee's own unit, as before");
      assert.equal((await h.req(w.admin, "get", `/api/org-units/${w.units.sales.id}`)).body._count.children, 0, "and it no longer counts as a child");
    });

    test("GET /:id of a deactivated unit is 404 NOT_FOUND, exactly as for a unit that never existed (same status, code and message)", async () => {
      const w = await seedWorld();
      await remove(w.admin, w.units.empty);
      const gone = await h.req(w.admin, "get", `/api/org-units/${w.units.empty.id}`);
      const never = await h.req(w.admin, "get", "/api/org-units/00000000-0000-4000-8000-000000000000");
      assert.equal(gone.status, 404);
      assert.equal(gone.body.error.code, "NOT_FOUND");
      assert.deepEqual([gone.status, gone.body.error.code, gone.body.error.message], [never.status, never.body.error.code, never.body.error.message]);
    });

    test("it cannot be renamed, moved, used as a parent, or given users: it answers as a unit that does not exist", async () => {
      const w = await seedWorld();
      await remove(w.admin, w.units.empty);
      const before = await h.snapshot();
      const rename = await h.req(w.admin, "patch", `/api/org-units/${w.units.empty.id}`, { name: "Alive again" });
      assert.equal(rename.status, 404);
      const moveInto = await h.req(w.admin, "patch", `/api/org-units/${w.units.ops.id}`, { parentId: w.units.empty.id });
      assert.equal(moveInto.status, 400);
      assert.equal(moveInto.body.error.code, "INVALID_PARENT");
      const child = await h.req(w.admin, "post", "/api/org-units", { name: "Orphan", parentId: w.units.empty.id });
      assert.equal(child.status, 400);
      assert.equal(child.body.error.code, "INVALID_PARENT");
      const assign = await h.req(w.admin, "patch", `/api/users/${w.employee.id}`, { orgUnitId: w.units.empty.id });
      assert.equal(assign.status, 400);
      assert.equal(assign.body.error.code, "INVALID_ORG_UNIT");
      const create = await h.req(w.admin, "post", "/api/users", { name: "New", email: "new-in-gone@hr.test", password: "Passw0rd-1", role: "EMPLOYEE", orgUnitId: w.units.empty.id });
      assert.equal(create.status, 400);
      assert.equal(create.body.error.code, "INVALID_ORG_UNIT");
      assert.equal(await h.snapshot(), before, "none of those requests changed anything");
    });

    test("its name is free again at once (DELETE, then create the same name), and a live unit still refuses it", async () => {
      const w = await seedWorld();
      await remove(w.admin, w.units.empty);
      const again = await h.req(w.admin, "post", "/api/org-units", { name: "empty" });
      assert.equal(again.status, 201, JSON.stringify(again.body));
      assert.notEqual(again.body.id, w.units.empty.id, "a NEW unit: the old one is history");
      const twice = await h.req(w.admin, "post", "/api/org-units", { name: "EMPTY" });
      assert.equal(twice.status, 409);
      assert.equal(twice.body.error.code, "DUPLICATE_NAME");
    });

    test("the error answers of the endpoint did not change: 404 for an unknown id, 400 for a malformed one", async () => {
      const w = await seedWorld();
      assert.equal((await h.req(w.admin, "delete", "/api/org-units/00000000-0000-4000-8000-000000000000")).status, 404);
      assert.equal((await h.req(w.admin, "delete", "/api/org-units/not-a-uuid")).status, 400);
    });
  });

  // ---- what keeps a unit from being deactivated -----------------------------------------------------------------------------------
  // Architecture v1.0: units are deactivated, not deleted; deactivating a unit never transfers its employees (transfers are explicit
  // operations); historical relationships are preserved. So what blocks a deactivation is what would have to be MOVED - active users and
  // active child units - and never what is only HISTORY: a former employee's link to the unit they worked in.
  describe("what keeps a unit from being deactivated: active users and active child units, never history", () => {
    const create = async (admin, name, parentId) => (await h.req(admin, "post", "/api/org-units", parentId ? { name, parentId } : { name })).body;
    const leave = (admin, user) => h.req(admin, "delete", `/api/users/${user.id}`); // users are deactivated, never deleted
    const history = async () => ({
      users: JSON.stringify(await h.ctx.prisma.user.findMany({ orderBy: { id: "asc" } })),
      attendance: JSON.stringify(await h.ctx.prisma.attendance.findMany({ orderBy: { id: "asc" } })),
      audit: await h.ctx.prisma.auditLog.findMany({ orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
    });

    test("a unit whose only users are INACTIVE (former employees) can be deactivated: 204, and their link to the unit is kept exactly as it was", async () => {
      const w = await seedWorld();
      const unit = await create(w.admin, "Former staff only");
      const former = await h.createUser("EMPLOYEE", unit.id);
      await h.seedSession(former, { checkedInHoursAgo: 50, workedHours: 8 });
      await leave(w.admin, former);
      assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: former.id } })).isActive, false);
      const before = await history();

      assert.equal((await remove(w.admin, unit)).status, 204);

      const after = await history();
      assert.equal(after.users, before.users, "no user row was rewritten (not even the former employee's unit)");
      assert.equal(after.attendance, before.attendance);
      assert.equal(after.audit.length, before.audit.length + 1, "exactly one audit row was added: ORG_UNIT_DEACTIVATED");
      assert.equal(JSON.stringify(after.audit.slice(0, before.audit.length)), JSON.stringify(before.audit));
      assert.equal(after.audit.at(-1).action, "ORG_UNIT_DEACTIVATED");
      const row = await h.ctx.prisma.user.findUnique({ where: { id: former.id } });
      assert.equal(row.orgUnitId, unit.id, "the former employee still belongs, historically, to the deactivated unit");
      assert.equal((await rowOf(unit)).isActive, false);
    });

    test("an ACTIVE user keeps the unit occupied (409, and details count active users only); an explicit transfer - an ordinary user update - frees it; the former employee stays where they were", async () => {
      const w = await seedWorld();
      const unit = await create(w.admin, "Mixed");
      const former = await h.createUser("EMPLOYEE", unit.id);
      const current = await h.createUser("EMPLOYEE", unit.id);
      await leave(w.admin, former);

      const refused = await remove(w.admin, unit);
      assert.equal(refused.status, 409);
      assert.equal(refused.body.error.code, "UNIT_NOT_EMPTY");
      assert.deepEqual(refused.body.error.details, { children: 0, users: 1 });
      assert.equal((await rowOf(unit)).isActive, true);
      assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: current.id } })).orgUnitId, unit.id, "nobody was moved automatically");

      assert.equal((await h.req(w.admin, "patch", `/api/users/${current.id}`, { orgUnitId: w.units.ops.id })).status, 200); // the explicit transfer
      assert.equal((await remove(w.admin, unit)).status, 204);
      assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: former.id } })).orgUnitId, unit.id);
      assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: current.id } })).orgUnitId, w.units.ops.id);
    });

    test("a former employee of a deactivated unit cannot be re-activated while they still belong to it (400 INVALID_ORG_UNIT, nothing changes); with an active unit in the same request it works", async () => {
      const w = await seedWorld();
      const unit = await create(w.admin, "Closed down");
      const former = await h.createUser("EMPLOYEE", unit.id);
      await leave(w.admin, former);
      assert.equal((await remove(w.admin, unit)).status, 204);

      const before = await h.snapshot();
      const refused = await h.req(w.admin, "patch", `/api/users/${former.id}`, { isActive: true });
      assert.equal(refused.status, 400);
      assert.equal(refused.body.error.code, "INVALID_ORG_UNIT");
      const sameUnit = await h.req(w.admin, "patch", `/api/users/${former.id}`, { isActive: true, orgUnitId: unit.id });
      assert.equal(sameUnit.status, 400);
      assert.equal(sameUnit.body.error.code, "INVALID_ORG_UNIT");
      assert.equal(await h.snapshot(), before, "no user, unit or audit row changed");

      const ok = await h.req(w.admin, "patch", `/api/users/${former.id}`, { isActive: true, orgUnitId: w.units.ops.id });
      assert.equal(ok.status, 200);
      assert.deepEqual([ok.body.isActive, ok.body.orgUnitId], [true, w.units.ops.id]);
    });

    test("other changes of a former employee of a deactivated unit still work (rename): only ENTERING a deactivated unit is refused", async () => {
      const w = await seedWorld();
      const unit = await create(w.admin, "Closed down");
      const former = await h.createUser("EMPLOYEE", unit.id);
      await leave(w.admin, former);
      assert.equal((await remove(w.admin, unit)).status, 204);
      const renamed = await h.req(w.admin, "patch", `/api/users/${former.id}`, { name: "Renamed former employee" });
      assert.equal(renamed.status, 200);
      assert.equal(renamed.body.orgUnitId, unit.id);
    });

    test("a MANAGER keeps seeing the former employees - and their attendance - of a deactivated unit below theirs, while the tree no longer lists the unit", async () => {
      const w = await seedWorld();
      const team = await create(w.admin, "Team Alpha", w.units.sales.id);
      const former = await h.createUser("EMPLOYEE", team.id);
      await h.seedSession(former, { checkedInHoursAgo: 30, workedHours: 8 });
      await leave(w.admin, former);
      assert.equal((await remove(w.admin, team)).status, 204);

      assert.ok(!names(await tree(w.manager)).includes("Team Alpha"), "the unit is gone from the tree");
      const users = await h.req(w.manager, "get", "/api/users?isActive=false&limit=100");
      assert.equal(users.status, 200);
      assert.ok(users.body.data.some((u) => u.id === former.id), "the former employee is still listed for the manager above");
      const attendance = await h.req(w.manager, "get", "/api/attendance?limit=100");
      assert.equal(attendance.status, 200);
      assert.ok(attendance.body.data.some((row) => (row.userId ?? row.user?.id) === former.id), "and so is their attendance history");
      assert.equal((await h.req(w.outsiderManager, "get", `/api/users/${former.id}`)).status, 403, "a manager of ANOTHER branch still does not");
    });

    // PHASE 5 CHANGES ONE THING HERE, on purpose (the approved rule: no attendance is recorded in an inactive unit or Organization): a user left in a deactivated unit still logs
    // in and can close a session, but cannot START a new one (403, audited) until an administrator moves them.
    test("an operator can leave users in a deactivated unit (the API never does): they are not locked out, they cannot start a session there, they only lose the unit in the tree, and an admin can move them", async () => {
      const w = await seedWorld({ passwords: true });
      await h.exec(`UPDATE "OrgUnit" SET "isActive" = false WHERE "id" = $1`, w.units.sales.id); // privileged direct SQL, not an API operation
      const login = await h.req(null, "post", "/api/auth/login", { email: w.employee.email, password: PASSWORD });
      assert.equal(login.status, 200);
      assert.equal((await h.req(w.employee, "get", "/api/auth/me")).status, 200);
      const refused = await h.req(w.employee, "post", "/api/attendance/check-in");
      assert.equal(refused.status, 403, "no new session in a deactivated unit");
      assert.equal((await h.ctx.prisma.attendance.count({ where: { userId: w.employee.id } })), 0, "and nothing was recorded");
      assert.equal((await h.req(w.employee, "post", "/api/attendance/check-out")).status, 409, "(there is no open session to close)");
      assert.deepEqual(await tree(w.employee), [], "the deactivated unit is not in their tree");
      assert.equal((await h.req(w.admin, "patch", `/api/users/${w.employee.id}`, { orgUnitId: w.units.ops.id })).status, 200);
      assert.deepEqual(names(await tree(w.employee)), ["Ops"]);
      assert.equal((await h.req(w.employee, "post", "/api/attendance/check-in")).status, 201, "moved to an active unit, they check in again");
      assert.equal((await h.req(w.employee, "post", "/api/attendance/check-out")).status, 200);
    });
  });

  // ---- re-activation ---------------------------------------------------------------------------------------------------------------
  describe("re-activation is not an operation of this API (a later phase); the database keeps it safe", () => {
    test("PATCH /api/org-units/:id does not accept isActive: 400 VALIDATION_ERROR, the unit stays deactivated", async () => {
      const w = await seedWorld();
      await remove(w.admin, w.units.empty);
      const res = await h.req(w.admin, "patch", `/api/org-units/${w.units.empty.id}`, { isActive: true });
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, "VALIDATION_ERROR");
      assert.equal((await rowOf(w.units.empty)).isActive, false);
    });
  });

  // ---- concurrency: a unit cannot be deactivated under a user who is being put into it ---------------------------------------------
  // With physical deletion the foreign key (ON DELETE RESTRICT) made "delete the unit" and "put a user into it" mutually exclusive.
  // Deactivation has no such guard in PostgreSQL, so the two services take PAIRED row locks on the unit: the deactivation takes
  // FOR NO KEY UPDATE BEFORE it counts the users, a user entering the unit takes FOR SHARE and re-checks that the unit is still active.
  // Whichever comes first, the other waits for it to commit and then sees its result. (Measured before the locks existed: 119 of 120
  // concurrent rounds ended with an ACTIVE user in a DEACTIVATED unit.)
  describe("deactivating a unit and putting a user into it, at the same moment", () => {
    const orphans = () =>
      h.sql(`SELECT u."id" FROM "User" u JOIN "OrgUnit" o ON o."id" = u."orgUnitId" WHERE u."isActive" AND NOT o."isActive"`);

    // The request is started and left running; `state.done` tells whether it finished.
    const start = (promise) => {
      const state = { done: false };
      state.result = promise.then((value) => {
        state.done = true;
        return value;
      });
      return state;
    };

    test("an assignment that is IN FLIGHT (it holds the unit) makes the deactivation wait; the deactivation then sees the user: 409 UNIT_NOT_EMPTY", async () => {
      const w = await seedWorld();
      const holder = h.runtimeClient("assigner");
      const locked = deferred();
      const release = deferred();
      // What the user service does to put an active user into a unit: lock the ACTIVE unit row, then write the user.
      const holderRun = attempt(holder, async (tx) => {
        const rows = await tx.$queryRaw`SELECT "id" FROM "OrgUnit" WHERE "id" = ${w.units.empty.id} AND "isActive" FOR SHARE`;
        assert.equal(rows.length, 1);
        await tx.$executeRaw`UPDATE "User" SET "orgUnitId" = ${w.units.empty.id}, "updatedAt" = now() WHERE "id" = ${w.outsider.id}`;
        locked.resolve();
        await release.promise;
      });
      await locked.promise;

      const deactivation = start(remove(w.admin, w.units.empty));
      await sleep(400);
      assert.equal(deactivation.done, false, "the deactivation waits for the transaction that holds the unit");
      release.resolve();
      assert.equal((await holderRun).ok, true);

      const res = await deactivation.result;
      assert.equal(res.status, 409);
      assert.equal(res.body.error.code, "UNIT_NOT_EMPTY");
      assert.deepEqual(res.body.error.details, { children: 0, users: 1 });
      assert.equal((await rowOf(w.units.empty)).isActive, true);
      assert.deepEqual(await orphans(), []);
    });

    test("a deactivation that is IN FLIGHT (it holds the unit) makes the assignment wait; the assignment then finds the unit deactivated: 400 INVALID_ORG_UNIT", async () => {
      const w = await seedWorld();
      const holder = h.runtimeClient("deactivator");
      const locked = deferred();
      const release = deferred();
      // What the unit service does: lock the unit row, check, deactivate - and commit later.
      const holderRun = attempt(holder, async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "OrgUnit" WHERE "id" = ${w.units.empty.id} AND "isActive" FOR NO KEY UPDATE`;
        await tx.$executeRaw`UPDATE "OrgUnit" SET "isActive" = false, "updatedAt" = now() WHERE "id" = ${w.units.empty.id}`;
        locked.resolve();
        await release.promise;
      });
      await locked.promise;

      // The request's early check reads committed state, in which the unit is still active: only the locked re-check can refuse it.
      const assignment = start(h.req(w.admin, "patch", `/api/users/${w.outsider.id}`, { orgUnitId: w.units.empty.id }));
      await sleep(400);
      assert.equal(assignment.done, false, "the assignment waits for the transaction that holds the unit");
      release.resolve();
      assert.equal((await holderRun).ok, true);

      const res = await assignment.result;
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, "INVALID_ORG_UNIT");
      assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: w.outsider.id } })).orgUnitId, w.units.ops.id, "the user did not move");
      assert.equal((await rowOf(w.units.empty)).isActive, false);
      assert.deepEqual(await orphans(), []);
    });

    test("the same for CREATING a user into the unit, and for RE-ACTIVATING a former employee of it", async () => {
      const w = await seedWorld();
      const creator = await h.createUser("EMPLOYEE", w.units.ops.id); // an employee to re-activate later
      await h.req(w.admin, "delete", `/api/users/${creator.id}`);
      const holder = h.runtimeClient("deactivator2");
      const locked = deferred();
      const release = deferred();
      const holderRun = attempt(holder, async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "OrgUnit" WHERE "id" = ${w.units.empty.id} AND "isActive" FOR NO KEY UPDATE`;
        await tx.$executeRaw`UPDATE "OrgUnit" SET "isActive" = false, "updatedAt" = now() WHERE "id" = ${w.units.empty.id}`;
        locked.resolve();
        await release.promise;
      });
      await locked.promise;
      const newUser = start(h.req(w.admin, "post", "/api/users", { name: "Newcomer", email: "newcomer@hr.test", password: "Passw0rd-1", role: "EMPLOYEE", orgUnitId: w.units.empty.id }));
      const moveAndActivate = start(h.req(w.admin, "patch", `/api/users/${creator.id}`, { isActive: true, orgUnitId: w.units.empty.id }));
      await sleep(400);
      assert.equal(newUser.done || moveAndActivate.done, false, "both wait for the transaction that holds the unit");
      release.resolve();
      await holderRun;
      for (const state of [newUser, moveAndActivate]) {
        const res = await state.result;
        assert.equal(res.status, 400);
        assert.equal(res.body.error.code, "INVALID_ORG_UNIT");
      }
      assert.equal(await h.ctx.prisma.user.count({ where: { email: "newcomer@hr.test" } }), 0);
      assert.deepEqual(await orphans(), []);
    });

    test("FREE-RUNNING: deactivation and assignment of the same unit at the same moment, repeatedly - exactly one of them wins every time, and no active user is ever left in a deactivated unit", async () => {
      const w = await seedWorld();
      const ROUNDS = 40;
      const pool = [];
      for (let i = 0; i < ROUNDS; i += 1) pool.push(await h.createUser("EMPLOYEE", w.units.ops.id));
      const outcomes = { "deactivated, the user stayed": 0, "the user moved in, the unit stayed": 0 };
      for (let i = 0; i < ROUNDS; i += 1) {
        const unit = await create(w.admin, `Race ${i}`);
        const [del, patch] = await Promise.all([remove(w.admin, unit), h.req(w.admin, "patch", `/api/users/${pool[i].id}`, { orgUnitId: unit.id })]);
        if (del.status === 204 && patch.status === 400) outcomes["deactivated, the user stayed"] += 1;
        else if (del.status === 409 && patch.status === 200) outcomes["the user moved in, the unit stayed"] += 1;
        else assert.fail(`round ${i}: DELETE ${del.status} ${del.body?.error?.code ?? ""} | PATCH ${patch.status} ${patch.body?.error?.code ?? ""}`);
        assert.deepEqual(await orphans(), [], `round ${i}`);
      }
      assert.equal(outcomes["deactivated, the user stayed"] + outcomes["the user moved in, the unit stayed"], ROUNDS);
    });

    async function create(admin, name) {
      return (await h.req(admin, "post", "/api/org-units", { name })).body;
    }
  });
});
