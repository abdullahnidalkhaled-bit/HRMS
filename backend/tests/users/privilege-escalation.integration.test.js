const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { PASSWORD, seedWorld } = require("../support/world");

// PATCH /api/users/:id and POST /api/users: nobody can raise their own (or anybody's) privileges by any route.
// After EVERY call the stored user is read back from the database.
describe("users: privilege escalation", () => {
  before(h.start);
  after(h.stop);
  beforeEach(h.reset);

  let w;
  beforeEach(async () => {
    w = await seedWorld({ passwords: true });
  });

  const patch = (actor, target, body) => h.req(actor, "patch", `/api/users/${target.id}`, body);
  const stored = (user) => h.ctx.prisma.user.findUnique({ where: { id: user.id } });
  const permissions = (row) => ({ role: row.role, orgUnitId: row.orgUnitId, isActive: row.isActive, email: row.email });

  describe("an EMPLOYEE", () => {
    test("cannot change their own role, unit, status or email", async () => {
      const original = permissions(await stored(w.employee));
      for (const body of [{ role: "ADMIN" }, { role: "MANAGER" }, { orgUnitId: w.units.ops.id }, { orgUnitId: null }, { isActive: false }, { email: "new@hr.test" }]) {
        const res = await patch(w.employee, w.employee, body);
        assert.equal(res.status, 403, JSON.stringify(body));
        assert.equal(res.body.error.code, "FORBIDDEN");
        assert.deepEqual(permissions(await stored(w.employee)), original, `database unchanged after ${JSON.stringify(body)}`);
      }
    });

    test("cannot change anybody else's role or data", async () => {
      const before = JSON.stringify(await stored(w.peer));
      for (const body of [{ role: "ADMIN" }, { role: "EMPLOYEE" }, { name: "Hijacked" }, { isActive: false }]) {
        assert.equal((await patch(w.employee, w.peer, body)).status, 403, JSON.stringify(body));
      }
      assert.equal(JSON.stringify(await stored(w.peer)), before);
      assert.equal((await patch(w.employee, w.admin, { role: "EMPLOYEE" })).status, 403, "and cannot demote an admin");
      assert.equal((await stored(w.admin)).role, "ADMIN");
    });

    test("cannot create users or deactivate anybody", async () => {
      const body = { name: "Sneaky Admin", email: "sneaky@hr.test", password: PASSWORD, role: "ADMIN" };
      assert.equal((await h.req(w.employee, "post", "/api/users", body)).status, 403);
      assert.equal(await h.ctx.prisma.user.findUnique({ where: { email: "sneaky@hr.test" } }), null);
      assert.equal((await h.req(w.employee, "delete", `/api/users/${w.admin.id}`)).status, 403);
      assert.equal((await stored(w.admin)).isActive, true);
    });
  });

  describe("a MANAGER", () => {
    test("cannot grant themselves ADMIN (or any other change to their own privileges)", async () => {
      const original = permissions(await stored(w.manager));
      for (const body of [{ role: "ADMIN" }, { orgUnitId: w.units.ops.id }, { orgUnitId: null }, { isActive: false }, { email: "boss@hr.test" }]) {
        const res = await patch(w.manager, w.manager, body);
        assert.equal(res.status, 403, JSON.stringify(body));
        assert.deepEqual(permissions(await stored(w.manager)), original);
      }
      // ...and the token still has MANAGER rights only
      assert.equal((await h.req(w.manager, "post", "/api/users", { name: "X Y", email: "x@hr.test", password: PASSWORD })).status, 403);
    });

    // PHASE 10: a manager's ONE power over somebody else's account is to activate or deactivate an EMPLOYEE of their unit subtree, by PATCH with isActive as the ONLY field
    // (the rules of that path, its concurrency and its audit: tests/managers). Everything else is exactly as it was: a 403.
    test("cannot modify users - not a name, a role, a unit, an e-mail, a password - not even inside their own unit tree; and not a status outside it", async () => {
      const inside = JSON.stringify(await stored(w.employee));
      const outside = JSON.stringify(await stored(w.outsider));
      for (const body of [
        { role: "MANAGER" },
        { role: "EMPLOYEE", isActive: false },
        { name: "Renamed" },
        { name: "Renamed", isActive: false },
        { email: "x@hr.test" },
        { orgUnitId: w.units.ops.id },
        { password: "Another-Passw0rd" },
        { isActive: false, orgUnitId: w.units.ops.id },
      ]) {
        const res = await patch(w.manager, w.employee, body);
        assert.equal(res.status, 403, `inside: ${JSON.stringify(body)}`);
        assert.equal(res.body.error.code, "FORBIDDEN");
      }
      for (const body of [{ role: "MANAGER" }, { name: "Renamed" }, { isActive: false }, { isActive: true }]) {
        assert.equal((await patch(w.manager, w.outsider, body)).status, 403, `outside: ${JSON.stringify(body)}`);
      }
      assert.equal(JSON.stringify(await stored(w.employee)), inside, "a refused request changed nothing");
      assert.equal(JSON.stringify(await stored(w.outsider)), outside);
    });

    test("the ONE exception: isActive alone, on an EMPLOYEE of their subtree - and it never reaches a manager, an administrator or themselves", async () => {
      const res = await patch(w.manager, w.employee, { isActive: false });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal((await stored(w.employee)).isActive, false);
      assert.equal((await patch(w.manager, w.employee, { isActive: true })).status, 200, "and back");
      const others = [w.outsiderManager, w.admin, w.superAdmin];
      for (const target of others) {
        const before = JSON.stringify(await stored(target));
        assert.equal((await patch(w.manager, target, { isActive: false })).status, target === w.superAdmin ? 404 : 403, `${target.role}`);
        assert.equal(JSON.stringify(await stored(target)), before);
      }
      assert.equal((await patch(w.manager, w.manager, { isActive: false })).status, 403, "themselves: the same refusal as before");
      assert.equal((await stored(w.manager)).isActive, true);
    });

    test("cannot read users outside their unit tree", async () => {
      assert.equal((await h.req(w.manager, "get", `/api/users/${w.outsider.id}`)).status, 403);
      assert.equal((await h.req(w.manager, "get", `/api/users/${w.admin.id}`)).status, 403);
    });
  });

  describe("input that tries to sneak privileges in", () => {
    test("invalid role values are rejected, for everybody", async () => {
      for (const actor of [w.admin, w.employee]) {
        const target = actor === w.admin ? w.peer : w.employee;
        for (const role of ["SUPERUSER", "admin", "Admin", "", null, 1, ["ADMIN"], { role: "ADMIN" }]) {
          const res = await patch(actor, target, { role });
          assert.equal(res.status, 400, `${actor.role} sends ${JSON.stringify(role)}`);
          assert.equal(res.body.error.code, "VALIDATION_ERROR");
        }
        assert.equal((await stored(target)).role, "EMPLOYEE");
      }
    });

    test("unknown fields are refused, so they cannot reach protected columns (mass assignment)", async () => {
      const before = JSON.stringify(await stored(w.employee));
      for (const extra of [
        { isAdmin: true },
        { permissions: ["*"] },
        { passwordHash: "x" },
        { id: w.admin.id },
        { createdAt: "2000-01-01T00:00:00Z" },
        { updatedAt: "2000-01-01T00:00:00Z" },
        { orgUnit: { connect: { id: w.units.ops.id } } },
        { attendances: [] },
      ]) {
        for (const actor of [w.employee, w.admin]) {
          const res = await patch(actor, w.employee, { name: "Smuggler", ...extra });
          assert.equal(res.status, 400, `${actor.role} sends ${JSON.stringify(extra)}`);
        }
      }
      assert.equal(JSON.stringify(await stored(w.employee)), before, "not even the harmless name was applied");
    });

    test("POST /api/users refuses unknown fields too (no isActive/passwordHash/id injection)", async () => {
      const base = { name: "New Person", email: "np@hr.test", password: PASSWORD };
      for (const extra of [{ passwordHash: "x" }, { isActive: false }, { id: w.admin.id }, { isAdmin: true }]) {
        assert.equal((await h.req(w.admin, "post", "/api/users", { ...base, ...extra })).status, 400, JSON.stringify(extra));
      }
      assert.equal(await h.ctx.prisma.user.findUnique({ where: { email: "np@hr.test" } }), null);
      assert.equal((await h.req(w.admin, "post", "/api/users", { ...base, role: "SUPERUSER" })).status, 400);
    });

    test("a new user without a role is an EMPLOYEE (the safe default)", async () => {
      const res = await h.req(w.admin, "post", "/api/users", { name: "Default Role", email: "dr@hr.test", password: PASSWORD, orgUnitId: w.units.sales.id });
      assert.equal(res.status, 201);
      assert.equal((await h.ctx.prisma.user.findUnique({ where: { email: "dr@hr.test" } })).role, "EMPLOYEE");
    });
  });

  describe("ordinary updates do not touch permissions", () => {
    test("renaming yourself changes the name and nothing else", async () => {
      for (const actor of [w.employee, w.manager]) {
        const before = await stored(actor);
        const res = await patch(actor, actor, { name: `${actor.role} Renamed` });
        assert.equal(res.status, 200);

        const after = await stored(actor);
        assert.equal(after.name, `${actor.role} Renamed`);
        assert.deepEqual(permissions(after), permissions(before));
        assert.equal(after.passwordHash, before.passwordHash);
      }
    });

    test("an admin editing someone's name leaves their role and unit alone", async () => {
      const before = permissions(await stored(w.manager));
      assert.equal((await patch(w.admin, w.manager, { name: "Renamed By Admin" })).status, 200);
      assert.deepEqual(permissions(await stored(w.manager)), before);
    });
  });

  describe("an ADMIN", () => {
    test("cannot change their own role or deactivate themselves (so the last admin cannot lock everyone out)", async () => {
      const original = permissions(await stored(w.admin));
      for (const body of [{ role: "EMPLOYEE" }, { role: "ADMIN" }, { isActive: false }]) {
        const res = await patch(w.admin, w.admin, body);
        assert.equal(res.status, 400, JSON.stringify(body));
        assert.equal(res.body.error.code, "INVALID_OPERATION");
      }
      assert.equal((await h.req(w.admin, "delete", `/api/users/${w.admin.id}`)).status, 400);
      assert.deepEqual(permissions(await stored(w.admin)), original);
    });

    test("can change another user's role: the OLD token is revoked at once, a new token has the new rights", async () => {
      assert.equal((await h.req(w.employee, "get", "/api/users")).status, 403, "an employee cannot list users");

      assert.equal((await patch(w.admin, w.employee, { role: "MANAGER" })).status, 200);
      assert.equal((await stored(w.employee)).role, "MANAGER");
      assert.equal((await h.req(w.employee, "get", "/api/users")).status, 401, "the token of the old role is revoked");
      const promoted = { ...w.employee, token: await h.freshToken(w.employee) };
      assert.equal((await h.req(promoted, "get", "/api/users")).status, 200, "promoted: new token, new rights");

      assert.equal((await patch(w.admin, w.employee, { role: "EMPLOYEE" })).status, 200);
      assert.equal((await h.req(promoted, "get", "/api/users")).status, 401, "demoted: the manager token is gone at once");
      const demoted = { ...w.employee, token: await h.freshToken(w.employee) };
      assert.equal((await h.req(demoted, "get", "/api/users")).status, 403, "demoted: the new token has no manager rights");
    });

    test("cannot touch a user that does not exist", async () => {
      const res = await h.req(w.admin, "patch", "/api/users/3f8d9c1e-5b7a-4e2f-9a6b-1c2d3e4f5a6b", { name: "Nobody" });
      assert.equal(res.status, 404);
    });
  });

  describe("passwords", () => {
    test("changing your own password needs the current one", async () => {
      const before = (await stored(w.employee)).passwordHash;
      const missing = await patch(w.employee, w.employee, { password: "Brand-new-pass1" });
      const wrong = await patch(w.employee, w.employee, { password: "Brand-new-pass1", currentPassword: "Not-my-password1" });
      for (const res of [missing, wrong]) {
        assert.equal(res.status, 400);
        assert.equal(res.body.error.code, "INVALID_CURRENT_PASSWORD");
      }
      assert.equal((await stored(w.employee)).passwordHash, before, "the hash did not change");

      const right = await patch(w.employee, w.employee, { password: "Brand-new-pass1", currentPassword: PASSWORD });
      assert.equal(right.status, 200);
      assert.notEqual((await stored(w.employee)).passwordHash, before);
      assert.equal((await h.req(null, "post", "/api/auth/login", { email: w.employee.email, password: "Brand-new-pass1" })).status, 200);
      assert.equal((await h.req(null, "post", "/api/auth/login", { email: w.employee.email, password: PASSWORD })).status, 401);
    });

    test("weak passwords are refused (too short, no digit, no letter)", async () => {
      for (const password of ["short1", "nodigitshere", "1234567890"]) {
        const res = await patch(w.admin, w.peer, { password });
        assert.equal(res.status, 400, password);
      }
    });
  });
});
