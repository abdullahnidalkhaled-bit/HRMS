// MANAGER VISIBILITY SCOPE (Stage B of the manager-visibility correction).
//
// The rule: a MANAGER sees the account information of OTHER managers only when they belong to the manager's OWN unit (the User.orgUnitId the database holds for the
// authenticated manager) or to a unit BELOW it - never an ancestor, a sibling, another branch or another Organization. The people of the subtree who are no managers are
// shown in full (existing policy), another manager of the subtree as { id, name, email, role, isActive } only, and the scope is applied IN the query, so the pages and
// meta.total count what the manager may see and nothing else. GET /api/org-units/:id/managers keeps its contract ({ id, name, email, isActive }, units of the subtree only).
//
// INDEPENDENT ORACLE. What a manager may see is computed here with this file's own recursive SQL over "OrgUnit" and "User" (oracleSubtree / oracleVisibleUsers) - not with the
// application's getSubtreeIds / getVisibleUnitIds, not with the services - and compared id for id, total for total, with the HTTP answers and with the services called
// directly. A second, hand-written expectation per manager (EXPECTED_IN_SCOPE) pins the oracle itself to the hierarchy of the task, so that neither side can be wrong in step.
//
// THE HIERARCHY (built twice, with the same names, in two Organizations; the managers' names and the unit names of the second mimic the first):
//
//   Organization root                                  (Rex Root)
//   |-- Division A                                     (Dora Division)                 an ANCESTOR of Unit A1
//   |   |-- Unit A1                                    (Adam Alder, Alina Ashby; Elena Early)    the caller of most tests: own unit, with a CO-MANAGER
//   |   |   |-- Subunit A1-1                           (Bruno Baker; Eli Ember)        a direct child
//   |   |   |   `-- Subunit A1-1-1                     (Bella Bishop)                  a deeper descendant
//   |   |   |-- Subunit A1-2                           (Carla Cruz, Ivan Idle = INACTIVE)
//   |   |   `-- Subunit A1-3  (DEACTIVATED)            (Gina Gone, inactive)           a deactivated descendant unit
//   |   `-- Unit A2                                    (Dmitri Dunn; Emil Earl)        a SIBLING of Unit A1
//   `-- Division B                                     (Dana Dockside)
//       `-- Unit B1                                    (Edgar Eaton; Esme Ellis)       ANOTHER BRANCH
//
// Needs TEST_DATABASE_URL (README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const h = require("../support/db");

const FULL_KEYS = ["createdAt", "email", "id", "isActive", "mustChangePassword", "name", "orgUnitId", "role", "updatedAt"];
const LIMITED_KEYS = ["email", "id", "isActive", "name", "role"];
const UNIT_MANAGER_KEYS = ["email", "id", "isActive", "name"]; // no role: the contract of GET /api/org-units/:id/managers is unchanged

const FORBIDDEN_USER = { status: 403, code: "FORBIDDEN", message: "You are not allowed to view this user" };
const USER_NOT_FOUND = { status: 404, code: "NOT_FOUND", message: "User not found" };
const FORBIDDEN_UNIT = { status: 403, code: "FORBIDDEN", message: "You are not allowed to view this unit" };
const UNIT_NOT_FOUND = { status: 404, code: "NOT_FOUND", message: "Organizational unit not found" };

// ---- the fixture -------------------------------------------------------------------------------------------------------------
async function buildOrganization(label) {
  const { organization, unit: root } = await h.createOrganization(`Organization ${label}`, "Organization root");
  const unit = (name, parent) => h.createOrgUnit({ organizationId: organization.id, name, parentId: parent.id });
  const U = { root };
  U.divA = await unit("Division A", root);
  U.a1 = await unit("Unit A1", U.divA);
  U.a11 = await unit("Subunit A1-1", U.a1);
  U.a111 = await unit("Subunit A1-1-1", U.a11);
  U.a12 = await unit("Subunit A1-2", U.a1);
  U.a13 = await unit("Subunit A1-3", U.a1);
  U.a2 = await unit("Unit A2", U.divA);
  U.divB = await unit("Division B", root);
  U.b1 = await unit("Unit B1", U.divB);

  // organizationId is always given: without it the harness would create a stray "Default Organization" for a user
  const person = (role, unitOfPerson, name, options = {}) => h.createUser(role, unitOfPerson ? unitOfPerson.id : null, { name, organizationId: organization.id, ...options });
  const P = {
    admin: await person("ADMIN", null, "Admin One"),
    mRoot: await person("MANAGER", U.root, "Rex Root"),
    mDivA: await person("MANAGER", U.divA, "Dora Division"),
    mDivB: await person("MANAGER", U.divB, "Dana Dockside"),
    mA: await person("MANAGER", U.a1, "Adam Alder"),
    mA2: await person("MANAGER", U.a1, "Alina Ashby"), // the co-manager of Unit A1
    mB: await person("MANAGER", U.a11, "Bruno Baker"),
    mB2: await person("MANAGER", U.a111, "Bella Bishop"),
    mC: await person("MANAGER", U.a12, "Carla Cruz"),
    mInactive: await person("MANAGER", U.a12, "Ivan Idle", { isActive: false }),
    mGone: await person("MANAGER", U.a13, "Gina Gone", { isActive: false }), // its unit is deactivated below
    mD: await person("MANAGER", U.a2, "Dmitri Dunn"),
    mE: await person("MANAGER", U.b1, "Edgar Eaton"),
    eA1: await person("EMPLOYEE", U.a1, "Elena Early"),
    eA11: await person("EMPLOYEE", U.a11, "Eli Ember"),
    eA2: await person("EMPLOYEE", U.a2, "Emil Earl"),
    eB1: await person("EMPLOYEE", U.b1, "Esme Ellis"),
  };
  // a unit is deactivated only when it holds no ACTIVE user: Gina Gone is inactive, so the ADMIN may deactivate it, as through the API
  const deactivated = await h.req(P.admin, "delete", `/api/org-units/${U.a13.id}`);
  assert.ok([200, 204].includes(deactivated.status), `deactivating Subunit A1-3: ${deactivated.status} ${JSON.stringify(deactivated.body)}`);
  U.a13.isActive = false;
  return { organization, U, P };
}

async function buildWorld() {
  await h.reset();
  const one = await buildOrganization("One");
  const two = await buildOrganization("Two"); // identical-looking: the same unit and person names
  const superAdmin = await h.createUser("SUPER_ADMIN");
  // distinct creation instants: the list is ordered by createdAt, and a tie would make the page walks depend on the planner, which is not what this file is about
  await h.exec(`UPDATE "User" u SET "createdAt" = TIMESTAMP '2026-01-01 00:00:00' + s.rn * INTERVAL '1 minute'
                  FROM (SELECT "id", row_number() OVER (ORDER BY "email") AS rn FROM "User") s WHERE s."id" = u."id"`);
  return { one, two, superAdmin };
}

// every ACTIVE manager of an organization can authenticate and so can be the caller
const callersOf = (org) => ["mRoot", "mDivA", "mDivB", "mA", "mA2", "mB", "mB2", "mC", "mD", "mE"].map((key) => org.P[key]);

// ---- the independent oracle ---------------------------------------------------------------------------------------------------
// the unit and every unit below it: this file's own recursive SQL (acyclic by a database trigger, so UNION ALL terminates)
async function oracleSubtree(rootUnitId) {
  const rows = await h.sql(
    `WITH RECURSIVE tree(id) AS (
       SELECT o."id" FROM "OrgUnit" o WHERE o."id" = $1
       UNION ALL
       SELECT c."id" FROM "OrgUnit" c JOIN tree t ON c."parentId" = t.id
     )
     SELECT id FROM tree`,
    rootUnitId,
  );
  return rows.map((row) => row.id);
}
const everyUser = () => h.sql(`SELECT u."id", u."name", u."email", u."role"::text AS role, u."isActive", u."organizationId", u."orgUnitId" FROM "User" u`);
const everyUnit = () => h.sql(`SELECT o."id", o."organizationId", o."isActive", o."parentId" FROM "OrgUnit" o`);

// the manager as the DATABASE holds them now (their unit may have changed since the fixture was built)
async function accountOf(user) {
  const [row] = await h.sql(`SELECT u."id", u."role"::text AS role, u."organizationId", u."orgUnitId", u."isActive" FROM "User" u WHERE u."id" = $1`, user.id);
  return row;
}

// who a manager may see: themselves, and everybody whose unit is the manager's own unit or one below it, of the manager's own Organization
async function oracleVisibleUsers(manager) {
  const account = await accountOf(manager);
  const subtree = new Set(await oracleSubtree(account.orgUnitId));
  return (await everyUser()).filter((u) => u.organizationId === account.organizationId && (u.id === account.id || (u.orgUnitId !== null && subtree.has(u.orgUnitId))));
}

const applyFilters = (rows, f) =>
  rows.filter(
    (u) =>
      (!f.role || u.role === f.role) &&
      (f.isActive === undefined || u.isActive === f.isActive) &&
      (!f.orgUnitId || u.orgUnitId === f.orgUnitId) &&
      (!f.search || u.name.toLowerCase().includes(f.search.toLowerCase()) || u.email.toLowerCase().includes(f.search.toLowerCase())),
  );

// what GET /api/users/:id must answer a manager about a target
function oracleSingleRead(caller, target, visibleIds) {
  if (caller.id === target.id) return { status: 200, view: "full" };
  if (target.organizationId !== caller.organizationId) return USER_NOT_FOUND; // another Organization, and the platform identity (no Organization): the answer for an unknown id
  if (visibleIds.has(target.id)) return { status: 200, view: target.role === "MANAGER" ? "limited" : "full" };
  return FORBIDDEN_USER;
}

// what GET /api/org-units/:id/managers must answer a manager about a unit
async function oracleUnitManagers(caller, unitId, units, subtree) {
  const unit = units.find((u) => u.id === unitId);
  if (!unit || unit.organizationId !== caller.organizationId || !unit.isActive) return UNIT_NOT_FOUND;
  if (!subtree.has(unit.id)) return FORBIDDEN_UNIT;
  const managers = (await everyUser()).filter((u) => u.role === "MANAGER" && u.orgUnitId === unit.id && u.organizationId === caller.organizationId);
  return { status: 200, managers };
}

// ---- small helpers -------------------------------------------------------------------------------------------------------------
const idsOf = (rows) => rows.map((row) => row.id).sort();
const keysOf = (object) => Object.keys(object).sort();
const query = (parameters) => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(parameters)) if (value !== undefined) search.set(key, String(value));
  const text = search.toString();
  return text === "" ? "" : `?${text}`;
};
const errorOf = (res) => ({ status: res.status, code: res.body?.error?.code, message: res.body?.error?.message });
const outcome = async (promise) => {
  try {
    return { ok: await promise };
  } catch (err) {
    return { status: err.status, code: err.code, message: err.message };
  }
};

describe("MANAGER visibility scope: other managers are visible only in the manager's own unit and the units below it", () => {
  let users; // the services, called directly
  let orgUnits;

  before(async () => {
    await h.start();
    users = require(path.join(h.ROOT, "src", "modules", "users", "users.service.js"));
    orgUnits = require(path.join(h.ROOT, "src", "modules", "org-units", "org-units.service.js"));
  });
  after(h.stop);

  const httpList = (who, parameters = {}) => h.req(who, "get", `/api/users${query({ limit: 100, ...parameters })}`);
  const actorOf = async (user) => {
    const row = await h.ctx.prisma.user.findUnique({ where: { id: user.id } });
    return { id: row.id, role: row.role, organizationId: row.organizationId, orgUnitId: row.orgUnitId, isActive: row.isActive, mustChangePassword: row.mustChangePassword };
  };
  const serviceList = (actor, parameters = {}) => users.listUsers(actor, { page: 1, limit: 100, ...parameters });

  function assertListIs(label, answer, expectedRows) {
    assert.deepEqual(idsOf(answer.data), idsOf(expectedRows), `${label}: the ids`);
    assert.equal(answer.meta.total, expectedRows.length, `${label}: meta.total`);
  }

  // every read the rule governs, for every caller: the list (HTTP and service) and every user by id (HTTP and service)
  async function assertReadsMatchOracle(label, callers, targets) {
    const everyone = await everyUser();
    let compared = 0;
    for (const caller of callers) {
      const account = await accountOf(caller);
      const visible = await oracleVisibleUsers(caller);
      const visibleIds = new Set(visible.map((u) => u.id));
      const actor = await actorOf(caller);
      const http = await httpList(caller);
      assert.equal(http.status, 200, `${label}: ${caller.name}`);
      assertListIs(`${label}: ${caller.name} list over HTTP`, http.body, visible);
      assertListIs(`${label}: ${caller.name} list by the service`, await serviceList(actor), visible);
      for (const target of targets) {
        const row = everyone.find((u) => u.id === target.id);
        const expected = oracleSingleRead(account, row, visibleIds);
        const res = await h.req(caller, "get", `/api/users/${target.id}`);
        const direct = await outcome(users.getUser(actor, target.id));
        assert.equal(res.status, expected.status, `${label}: ${caller.name} reads ${target.name} over HTTP`);
        if (expected.status === 200) {
          assert.deepEqual(keysOf(res.body), expected.view === "limited" ? LIMITED_KEYS : FULL_KEYS, `${label}: ${caller.name} reads ${target.name}: the view`);
          assert.deepEqual(keysOf(direct.ok), keysOf(res.body), `${label}: the service gives the same view`);
        } else {
          assert.deepEqual(errorOf(res), expected, `${label}: ${caller.name} reads ${target.name}: the refusal`);
          assert.deepEqual({ status: direct.status, code: direct.code, message: direct.message }, expected, `${label}: the service refuses the same way`);
        }
        compared++;
      }
    }
    return compared;
  }

  // ======================================================================================================================
  describe("on the fixed hierarchy (nothing changes: one fixture for all)", () => {
    let W;
    before(async () => {
      W = await buildWorld();
    });

    // what each manager of Organization One may see, written by hand from the picture at the top of this file
    const EXPECTED_IN_SCOPE = () => {
      const everyoneButTheAdmin = Object.keys(W.one.P).filter((key) => key !== "admin");
      return {
        mRoot: everyoneButTheAdmin, // the root unit: the whole Organization below it
        mDivA: ["mDivA", "mA", "mA2", "mB", "mB2", "mC", "mInactive", "mGone", "mD", "eA1", "eA11", "eA2"],
        mDivB: ["mDivB", "mE", "eB1"],
        mA: ["mA", "mA2", "mB", "mB2", "mC", "mInactive", "mGone", "eA1", "eA11"],
        mA2: ["mA", "mA2", "mB", "mB2", "mC", "mInactive", "mGone", "eA1", "eA11"], // the co-manager sees exactly what Adam sees
        mB: ["mB", "mB2", "eA11"],
        mB2: ["mB2"],
        mC: ["mC", "mInactive"],
        mD: ["mD", "eA2"],
        mE: ["mE", "eB1"],
      };
    };

    test("the oracle and the fixture agree on the hierarchy: the subtree of Unit A1 is A1, A1-1, A1-1-1, A1-2 and the deactivated A1-3 - nothing above it, beside it or in Division B", async () => {
      const { U } = W.one;
      assert.deepEqual((await oracleSubtree(U.a1.id)).sort(), [U.a1, U.a11, U.a111, U.a12, U.a13].map((u) => u.id).sort());
      assert.deepEqual(await oracleSubtree(U.a111.id), [U.a111.id], "a leaf is its own subtree");
      assert.deepEqual((await oracleSubtree(U.divB.id)).sort(), [U.divB.id, U.b1.id].sort());
      const second = new Set((await everyUnit()).filter((u) => u.organizationId === W.two.organization.id).map((u) => u.id));
      assert.ok((await oracleSubtree(W.two.U.a1.id)).every((id) => second.has(id)), "the second Organization's subtree stays inside it");
      assert.equal((await everyUnit()).find((u) => u.id === U.a13.id).isActive, false, "Subunit A1-3 is deactivated");
    });

    test("each manager sees exactly the people the hierarchy gives them - written by hand and computed by the oracle - over HTTP and by the service", async () => {
      for (const [key, expectedKeys] of Object.entries(EXPECTED_IN_SCOPE())) {
        const caller = W.one.P[key];
        const expected = expectedKeys.map((k) => W.one.P[k].id).sort();
        assert.deepEqual(idsOf(await oracleVisibleUsers(caller)), expected, `${caller.name}: the oracle follows the hierarchy`);
        const http = await httpList(caller);
        assert.equal(http.status, 200);
        assert.deepEqual(idsOf(http.body.data), expected, `${caller.name}: GET /api/users`);
        assert.equal(http.body.meta.total, expected.length, `${caller.name}: meta.total`);
        assert.deepEqual(idsOf((await serviceList(await actorOf(caller))).data), expected, `${caller.name}: listUsers`);
      }
    });

    test("EVERY manager x EVERY filter: GET /api/users and listUsers equal the oracle - same ids, same meta.total - and name no out-of-scope manager, anywhere in the answer", async () => {
      const { U, P } = W.one;
      const filters = [
        {},
        { role: "MANAGER" },
        { role: "EMPLOYEE" },
        { isActive: true },
        { isActive: false },
        { role: "MANAGER", isActive: true },
        { search: "Dmitri" },
        { search: "Edgar" },
        { search: "Adam" },
        { search: P.mD.email },
        { search: P.mE.email },
        { search: "hr.test" }, // every e-mail address matches: the scope is what narrows
        ...Object.values(U).map((unit) => ({ orgUnitId: unit.id })),
        ...Object.values(W.two.U).map((unit) => ({ orgUnitId: unit.id })), // another Organization's unit
        { role: "MANAGER", orgUnitId: U.a1.id },
        { role: "MANAGER", orgUnitId: U.a2.id },
      ];
      const everyone = await everyUser();
      let compared = 0;
      for (const caller of [...callersOf(W.one), ...callersOf(W.two)]) {
        const visible = await oracleVisibleUsers(caller);
        const visibleIds = new Set(visible.map((u) => u.id));
        const outOfScope = everyone.filter((u) => !visibleIds.has(u.id));
        const actor = await actorOf(caller);
        for (const filter of filters) {
          const expected = applyFilters(visible, filter);
          const http = await httpList(caller, filter);
          assert.equal(http.status, 200, `${caller.name} ${JSON.stringify(filter)}`);
          assertListIs(`${caller.name} ${JSON.stringify(filter)} over HTTP`, http.body, expected);
          assertListIs(`${caller.name} ${JSON.stringify(filter)} by the service`, await serviceList(actor, filter), expected);
          const text = JSON.stringify(http.body);
          for (const hidden of outOfScope) {
            assert.ok(!text.includes(hidden.id) && !text.includes(hidden.email), `${caller.name} ${JSON.stringify(filter)}: ${hidden.name} (out of scope) appears in the answer`);
          }
          compared++;
        }
      }
      assert.ok(compared >= 400, `${compared} caller x filter combinations compared`);
    });

    test("EVERY manager x EVERY user by id: self and the subtree in the approved view, every other user of the Organization a 403, another Organization's people and the platform identity a 404 - over HTTP and by the service", async () => {
      const targets = [...Object.values(W.one.P), ...Object.values(W.two.P), W.superAdmin];
      const compared = await assertReadsMatchOracle("fixed hierarchy", [...callersOf(W.one), W.two.P.mA, W.two.P.mE], targets);
      assert.ok(compared >= 400, `${compared} reads compared`);
      const unknown = await h.req(W.one.P.mA, "get", `/api/users/${crypto.randomUUID()}`);
      assert.deepEqual(errorOf(unknown), USER_NOT_FOUND, "an unknown id");
    });

    // ---- the named cases, one sentence each --------------------------------------------------------------------------
    const readBy = async (caller, target) => ({ http: await h.req(caller, "get", `/api/users/${target.id}`), service: await outcome(users.getUser(await actorOf(caller), target.id)) });
    const inListOf = async (caller, target) => ({ http: idsOf((await httpList(caller)).body.data).includes(target.id), service: idsOf((await serviceList(await actorOf(caller))).data).includes(target.id) });

    test("a manager reads their OWN record in full", async () => {
      const { P } = W.one;
      const { http, service } = await readBy(P.mA, P.mA);
      assert.equal(http.status, 200);
      assert.deepEqual(keysOf(http.body), FULL_KEYS);
      assert.deepEqual(keysOf(service.ok), FULL_KEYS);
      const row = (await httpList(P.mA)).body.data.find((u) => u.id === P.mA.id);
      assert.deepEqual(keysOf(row), FULL_KEYS, "and in the list");
    });

    test("another manager of the SAME unit (the co-manager) is visible - as { id, name, email, role, isActive } only", async () => {
      const { P } = W.one;
      for (const [caller, target] of [[P.mA, P.mA2], [P.mA2, P.mA]]) {
        const { http, service } = await readBy(caller, target);
        assert.equal(http.status, 200);
        assert.deepEqual(keysOf(http.body), LIMITED_KEYS);
        assert.deepEqual(keysOf(service.ok), LIMITED_KEYS);
        assert.deepEqual([http.body.name, http.body.email, http.body.role, http.body.isActive], [target.name, target.email, "MANAGER", true]);
        assert.deepEqual(await inListOf(caller, target), { http: true, service: true });
      }
    });

    test("a manager in a DIRECT CHILD unit and one in a DEEPER descendant unit are visible - limited - and the list shows them", async () => {
      const { P } = W.one;
      for (const target of [P.mB, P.mC, P.mB2]) {
        const { http, service } = await readBy(P.mA, target);
        assert.equal(http.status, 200, target.name);
        assert.deepEqual(keysOf(http.body), LIMITED_KEYS, target.name);
        assert.deepEqual(keysOf(service.ok), LIMITED_KEYS, target.name);
        assert.deepEqual(await inListOf(P.mA, target), { http: true, service: true }, target.name);
      }
      assert.deepEqual((await readBy(P.mDivA, P.mB2)).http.status, 200, "the manager of Division A reads the manager of A1-1-1: three levels down");
    });

    test("a manager in an ANCESTOR unit is NOT visible: 403 by id, absent from the list - for the manager of the parent unit, of the grandparent unit and of the root", async () => {
      const { P } = W.one;
      for (const [caller, target] of [[P.mA, P.mDivA], [P.mA, P.mRoot], [P.mB, P.mA], [P.mB, P.mA2], [P.mB2, P.mB], [P.mB2, P.mA]]) {
        const { http, service } = await readBy(caller, target);
        assert.deepEqual(errorOf(http), FORBIDDEN_USER, `${caller.name} -> ${target.name}`);
        assert.deepEqual({ status: service.status, code: service.code, message: service.message }, FORBIDDEN_USER, `${caller.name} -> ${target.name} (service)`);
        assert.deepEqual(await inListOf(caller, target), { http: false, service: false }, `${caller.name} -> ${target.name} (list)`);
      }
    });

    test("a manager in a SIBLING unit is NOT visible: 403 by id, absent from the list", async () => {
      const { P } = W.one;
      for (const [caller, target] of [[P.mA, P.mD], [P.mD, P.mA], [P.mB, P.mC], [P.mC, P.mB], [P.mC, P.mB2]]) {
        assert.deepEqual(errorOf((await readBy(caller, target)).http), FORBIDDEN_USER, `${caller.name} -> ${target.name}`);
        assert.deepEqual(await inListOf(caller, target), { http: false, service: false }, `${caller.name} -> ${target.name} (list)`);
      }
    });

    test("a manager in ANOTHER BRANCH is NOT visible: 403 by id, absent from the list", async () => {
      const { P } = W.one;
      for (const [caller, target] of [[P.mA, P.mE], [P.mA, P.mDivB], [P.mE, P.mA], [P.mDivB, P.mA], [P.mDivA, P.mE]]) {
        assert.deepEqual(errorOf((await readBy(caller, target)).http), FORBIDDEN_USER, `${caller.name} -> ${target.name}`);
        assert.deepEqual(await inListOf(caller, target), { http: false, service: false }, `${caller.name} -> ${target.name} (list)`);
      }
    });

    test("a manager of ANOTHER ORGANIZATION never exists for the caller: 404 by id - the answer for an unknown id - and absent from every list, with the same names and positions as their own", async () => {
      const mine = W.one.P;
      for (const target of Object.values(W.two.P).filter((u) => u.role === "MANAGER")) {
        const { http, service } = await readBy(mine.mA, target);
        assert.deepEqual(errorOf(http), USER_NOT_FOUND, target.name);
        assert.deepEqual({ status: service.status, code: service.code, message: service.message }, USER_NOT_FOUND, `${target.name} (service)`);
        assert.deepEqual(await inListOf(mine.mA, target), { http: false, service: false }, target.name);
      }
      const unknown = await h.req(mine.mA, "get", `/api/users/${crypto.randomUUID()}`);
      assert.deepEqual(errorOf(unknown), USER_NOT_FOUND);
      // the other Organization is seen from its own side the same way
      assert.deepEqual(errorOf((await readBy(W.two.P.mA, mine.mA)).http), USER_NOT_FOUND);
    });

    test("EMPLOYEES: those of the subtree are shown in full (the existing policy), those outside it are a 403 and absent - the managers' rule changed nothing for them", async () => {
      const { P } = W.one;
      for (const inside of [P.eA1, P.eA11]) {
        const { http, service } = await readBy(P.mA, inside);
        assert.equal(http.status, 200, inside.name);
        assert.deepEqual(keysOf(http.body), FULL_KEYS, inside.name);
        assert.deepEqual(keysOf(service.ok), FULL_KEYS, inside.name);
      }
      for (const outside of [P.eA2, P.eB1]) {
        assert.deepEqual(errorOf((await readBy(P.mA, outside)).http), FORBIDDEN_USER, outside.name);
        assert.deepEqual(await inListOf(P.mA, outside), { http: false, service: false }, outside.name);
      }
      assert.deepEqual(errorOf((await readBy(P.mA, P.admin)).http), FORBIDDEN_USER, "the ADMIN of the Organization");
    });

    test("an INACTIVE manager inside the subtree stays visible - limited, isActive false - and the isActive filter narrows without ever widening", async () => {
      const { P } = W.one;
      const listed = (await httpList(P.mA)).body.data.find((u) => u.id === P.mInactive.id);
      assert.deepEqual(keysOf(listed), LIMITED_KEYS);
      assert.equal(listed.isActive, false);
      assert.equal((await readBy(P.mA, P.mInactive)).http.status, 200);
      assert.deepEqual(idsOf((await httpList(P.mA, { isActive: false })).body.data), [P.mInactive.id, P.mGone.id].sort(), "only the inactive people of the subtree");
      assert.ok(!idsOf((await httpList(P.mA, { isActive: true })).body.data).includes(P.mInactive.id));
      assert.deepEqual(idsOf((await httpList(P.mB, { isActive: false })).body.data), [], "Bruno's subtree holds no inactive person: the filter finds nothing outside it");
    });

    test("KNOWN INCONSISTENCY, approved as 'preserve the current behaviour': a manager of a DEACTIVATED descendant unit stays visible through /api/users, while that unit's /managers is a 404", async () => {
      const { P, U } = W.one;
      const { http, service } = await readBy(P.mA, P.mGone);
      assert.equal(http.status, 200, "visible through GET /api/users/:id");
      assert.deepEqual(keysOf(http.body), LIMITED_KEYS);
      assert.deepEqual(keysOf(service.ok), LIMITED_KEYS);
      assert.deepEqual(await inListOf(P.mA, P.mGone), { http: true, service: true }, "visible through GET /api/users");
      assert.deepEqual(await inListOf(P.mDivA, P.mGone), { http: true, service: true }, "and to the manager above");
      assert.deepEqual(await inListOf(P.mD, P.mGone), { http: false, service: false }, "never to a sibling branch");
      // the unit itself is gone from every other endpoint
      assert.deepEqual(errorOf(await h.req(P.mA, "get", `/api/org-units/${U.a13.id}/managers`)), UNIT_NOT_FOUND);
      assert.deepEqual(errorOf(await h.req(P.admin, "get", `/api/org-units/${U.a13.id}/managers`)), UNIT_NOT_FOUND);
      assert.deepEqual((await outcome(orgUnits.listUnitManagers(await actorOf(P.mA), U.a13.id, { page: 1, limit: 100 }))).status, 404);
    });

    // ---- pagination and totals -------------------------------------------------------------------------------------------
    async function walk(fetchPage) {
      const seen = [];
      const totals = new Set();
      const totalPages = new Set();
      for (let page = 1; page < 60; page++) {
        const answer = await fetchPage(page);
        totals.add(answer.meta.total);
        totalPages.add(answer.meta.totalPages);
        if (answer.data.length === 0) break; // the page after the last one: still the same total
        seen.push(...answer.data.map((row) => row.id));
      }
      return { seen, totals, totalPages };
    }

    test("PAGINATION counts what the manager may see: for every manager and page sizes 1, 2 and 3 the pages partition the visible set exactly, meta.total is the oracle's on every page - out-of-scope managers change neither", async () => {
      for (const caller of [...callersOf(W.one), W.two.P.mA]) {
        const visible = await oracleVisibleUsers(caller);
        const actor = await actorOf(caller);
        for (const limit of [1, 2, 3]) {
          for (const [how, fetchPage] of [
            ["HTTP", async (page) => (await httpList(caller, { page, limit })).body],
            ["service", (page) => serviceList(actor, { page, limit })],
          ]) {
            const { seen, totals, totalPages } = await walk(fetchPage);
            assert.deepEqual([...seen].sort(), idsOf(visible), `${caller.name}, ${how}, limit ${limit}: the pages together are the visible set`);
            assert.equal(new Set(seen).size, seen.length, `${caller.name}, ${how}, limit ${limit}: no row twice`);
            assert.deepEqual([...totals], [visible.length], `${caller.name}, ${how}, limit ${limit}: meta.total on every page, the last (empty) one included`);
            assert.deepEqual([...totalPages], [Math.ceil(visible.length / limit)], `${caller.name}, ${how}, limit ${limit}: meta.totalPages`);
          }
        }
      }
    });

    test("the scope is applied IN the database query, not after it: the page and the total are cut from the SAME scoped where, whose unit list is the oracle's subtree", async () => {
      const { P } = W.one;
      const model = h.ctx.appPrisma.user;
      const real = { findMany: model.findMany, count: model.count };
      const calls = [];
      model.findMany = (args) => (calls.push({ op: "findMany", args }), real.findMany.call(model, args));
      model.count = (args) => (calls.push({ op: "count", args }), real.count.call(model, args));
      try {
        const answer = await httpList(P.mA, { page: 2, limit: 2 });
        assert.equal(answer.status, 200);
      } finally {
        Object.assign(model, real);
      }
      const page = calls.find((c) => c.op === "findMany");
      const total = calls.find((c) => c.op === "count");
      assert.ok(page && total, "one page query and one count query");
      assert.deepEqual(page.args.where, total.args.where, "the count and the page share one where");
      assert.deepEqual([page.args.skip, page.args.take], [2, 2], "the page is cut by the database");
      const scope = page.args.where.AND.find((c) => Array.isArray(c.OR) && c.OR.some((branch) => branch.id === P.mA.id));
      assert.ok(scope, "the manager's scope is a condition of the query");
      assert.equal(scope.OR.length, 2, "exactly two branches: themselves, and the units of the subtree - no 'every manager' branch");
      const unitBranch = scope.OR.find((branch) => branch.orgUnitId);
      assert.deepEqual([...unitBranch.orgUnitId.in].sort(), (await oracleSubtree(W.one.U.a1.id)).sort(), "the units are the independent oracle's subtree");
      assert.ok(page.args.where.AND.some((c) => c.organizationId === W.one.organization.id), "and the Organization is a condition of the same query");
      assert.ok(!JSON.stringify(page.args.where).includes('"role"'), "no role condition widens or replaces it");
    });

    // ---- the contract of the answers -------------------------------------------------------------------------------------
    test("LIMITED FIELDS: every other manager, wherever they stand in the answer, is exactly { email, id, isActive, name, role } - and no other field of theirs appears anywhere in any answer", async () => {
      for (const caller of callersOf(W.one)) {
        const body = (await httpList(caller)).body;
        for (const row of body.data) {
          const isSelf = row.id === caller.id;
          const expected = row.role === "MANAGER" && !isSelf ? LIMITED_KEYS : FULL_KEYS;
          assert.deepEqual(keysOf(row), expected, `${caller.name} sees ${row.name}`);
        }
        const others = body.data.filter((row) => row.role === "MANAGER" && row.id !== caller.id);
        const text = JSON.stringify(body);
        for (const other of others) {
          const account = await accountOf(other);
          // a manager's unit id may legitimately appear as the unit of an EMPLOYEE of the same unit; the check is on the manager's own row
          assert.ok(!("orgUnitId" in other) && !("createdAt" in other) && !("updatedAt" in other) && !("mustChangePassword" in other), `${other.name}: no administrative field`);
          assert.equal(account.role, "MANAGER");
        }
        assert.ok(!text.includes("passwordHash") && !text.includes("tokenVersion"), "no credential field at all");
      }
    });

    test("the REFUSALS say nothing about the person: an out-of-scope manager, employee and ADMIN of the same Organization get one identical 403, and another Organization's people, the platform identity and an unknown id one identical 404", async () => {
      const { P } = W.one;
      const caller = P.mA;
      const refused = [P.mDivA, P.mRoot, P.mD, P.mE, P.mDivB, P.eA2, P.eB1, P.admin];
      const bodies = [];
      for (const target of refused) {
        const res = await h.req(caller, "get", `/api/users/${target.id}`);
        assert.deepEqual(errorOf(res), FORBIDDEN_USER, target.name);
        const text = JSON.stringify(res.body);
        assert.ok(!text.includes(target.id) && !text.includes(target.email) && !text.includes(target.name), `${target.name}: nothing about them in the refusal`);
        bodies.push(JSON.stringify({ ...res.body, error: { ...res.body.error, requestId: undefined } }));
      }
      assert.equal(new Set(bodies).size, 1, "one body for every refused target, whatever their role");
      const hidden = [...Object.values(W.two.P), W.superAdmin, { id: crypto.randomUUID(), name: "nobody", email: "nobody@hr.test" }];
      const notFound = [];
      for (const target of hidden) {
        const res = await h.req(caller, "get", `/api/users/${target.id}`);
        assert.deepEqual(errorOf(res), USER_NOT_FOUND, target.name);
        notFound.push(JSON.stringify({ ...res.body, error: { ...res.body.error, requestId: undefined } }));
      }
      assert.equal(new Set(notFound).size, 1, "one body for another Organization, the platform identity and an unknown id");
    });

    test("FILTERS only narrow: searching an out-of-scope manager by name or e-mail, filtering by a unit outside the subtree (a sibling's, another branch's, another Organization's) or by role finds nothing outside the scope - total 0, no error", async () => {
      const { P, U } = W.one;
      for (const hidden of [P.mD, P.mE, P.mDivA, P.mRoot, P.mDivB]) {
        for (const search of [hidden.name, hidden.name.split(" ")[0], hidden.email]) {
          const answer = await httpList(P.mA, { search });
          assert.equal(answer.status, 200);
          assert.deepEqual(answer.body.data, [], `search "${search}"`);
          assert.equal(answer.body.meta.total, 0, `search "${search}": the total`);
          assert.deepEqual((await serviceList(await actorOf(P.mA), { search })).data, []);
        }
      }
      for (const unit of [U.a2, U.divA, U.root, U.divB, U.b1, ...Object.values(W.two.U)]) {
        for (const extra of [{}, { role: "MANAGER" }, { isActive: true }]) {
          const answer = await httpList(P.mA, { orgUnitId: unit.id, ...extra });
          assert.equal(answer.status, 200);
          assert.deepEqual([answer.body.data, answer.body.meta.total], [[], 0], `orgUnitId ${unit.id} ${JSON.stringify(extra)}`);
        }
      }
      assert.deepEqual(idsOf((await httpList(P.mA, { role: "MANAGER" })).body.data), ["mA", "mA2", "mB", "mB2", "mC", "mInactive", "mGone"].map((k) => P[k].id).sort(), "role=MANAGER: the managers of the subtree, nobody else");
    });

    test("naming ANOTHER Organization is refused (403) and shows nothing of it; naming the manager's own Organization is the plain list", async () => {
      const { P } = W.one;
      const foreign = await h.req(P.mA, "get", `/api/users${query({ limit: 100, organizationId: W.two.organization.id })}`);
      assert.equal(foreign.status, 403);
      const text = JSON.stringify(foreign.body);
      for (const other of Object.values(W.two.P)) assert.ok(!text.includes(other.id) && !text.includes(other.email), other.name);
      const own = await h.req(P.mA, "get", `/api/users${query({ limit: 100, organizationId: W.one.organization.id })}`);
      assert.equal(own.status, 200);
      assert.deepEqual(idsOf(own.body.data), idsOf((await httpList(P.mA)).body.data));
    });

    // ---- GET /api/org-units/:id/managers: unchanged contract, unit scope, tenant isolation --------------------------------
    test("GET /api/org-units/:id/managers: for EVERY manager and EVERY unit - own unit and below 200, any other unit of the Organization 403, a deactivated, other-Organization or unknown unit 404 - with exactly { id, name, email, isActive } and the oracle's managers", async () => {
      const units = await everyUnit();
      const unitIds = [...Object.values(W.one.U), ...Object.values(W.two.U)].map((u) => u.id);
      let compared = 0;
      for (const caller of [...callersOf(W.one), W.two.P.mA]) {
        const account = await accountOf(caller);
        const subtree = new Set(await oracleSubtree(account.orgUnitId));
        const actor = await actorOf(caller);
        for (const unitId of [...unitIds, crypto.randomUUID()]) {
          const expected = await oracleUnitManagers(account, unitId, units, subtree);
          const res = await h.req(caller, "get", `/api/org-units/${unitId}/managers${query({ limit: 100 })}`);
          const direct = await outcome(orgUnits.listUnitManagers(actor, unitId, { page: 1, limit: 100 }));
          assert.equal(res.status, expected.status, `${caller.name} -> unit ${unitId}`);
          if (expected.status === 200) {
            assert.deepEqual(idsOf(res.body.data), idsOf(expected.managers), `${caller.name} -> unit ${unitId}: the managers`);
            assert.equal(res.body.meta.total, expected.managers.length, `${caller.name} -> unit ${unitId}: meta.total`);
            for (const row of res.body.data) assert.deepEqual(keysOf(row), UNIT_MANAGER_KEYS, "exactly the approved fields: no role, nothing else");
            assert.deepEqual(idsOf(direct.ok.data), idsOf(expected.managers), "the service returns the same managers");
            for (const row of direct.ok.data) assert.deepEqual(keysOf(row), UNIT_MANAGER_KEYS);
          } else {
            assert.deepEqual(errorOf(res), expected, `${caller.name} -> unit ${unitId}`);
            assert.deepEqual({ status: direct.status, code: direct.code, message: direct.message }, expected, `${caller.name} -> unit ${unitId} (service)`);
          }
          compared++;
        }
      }
      assert.ok(compared >= 200, `${compared} caller x unit combinations compared`);
    });

    test("GET /api/org-units/:id/managers: isActive narrows, pages partition, and the user query carries the ORGANIZATION itself (defense in depth: it isolates the tenant without the unit lookup)", async () => {
      const { P, U } = W.one;
      assert.deepEqual(idsOf((await h.req(P.mA, "get", `/api/org-units/${U.a12.id}/managers?isActive=false`)).body.data), [P.mInactive.id]);
      assert.deepEqual(idsOf((await h.req(P.mA, "get", `/api/org-units/${U.a12.id}/managers?isActive=true`)).body.data), [P.mC.id]);
      const seen = [];
      for (const page of [1, 2, 3]) {
        const answer = (await h.req(P.mA, "get", `/api/org-units/${U.a1.id}/managers?page=${page}&limit=1`)).body;
        assert.equal(answer.meta.total, 2, `page ${page}: the two managers of Unit A1`);
        seen.push(...answer.data.map((row) => row.id));
      }
      assert.deepEqual(seen.sort(), [P.mA.id, P.mA2.id].sort());

      const model = h.ctx.appPrisma.user;
      const real = { findMany: model.findMany, count: model.count };
      const calls = [];
      model.findMany = (args) => (calls.push({ op: "findMany", args }), real.findMany.call(model, args));
      model.count = (args) => (calls.push({ op: "count", args }), real.count.call(model, args));
      try {
        assert.equal((await h.req(P.mA, "get", `/api/org-units/${U.a11.id}/managers`)).status, 200);
      } finally {
        Object.assign(model, real);
      }
      for (const call of calls) {
        assert.equal(call.args.where.organizationId, W.one.organization.id, `${call.op}: the Organization is in the query`);
        assert.equal(call.args.where.orgUnitId, U.a11.id);
        assert.equal(call.args.where.role, "MANAGER");
      }
      assert.equal(calls.length, 2, "one page query and one count query");
    });

    test("GET /api/org-units/:id/managers: forged actors never mix Organizations - another Organization's claim finds the unit nowhere (404), and an actor of the other Organization lists only ITS managers", async () => {
      const { P, U } = W.one;
      const actor = await actorOf(P.mA);
      const claimsTwo = { ...actor, organizationId: W.two.organization.id };
      assert.deepEqual((await outcome(orgUnits.listUnitManagers(claimsTwo, U.a11.id, { page: 1, limit: 100 }))).status, 404, "Organization One's unit under Organization Two's claim");
      assert.deepEqual((await outcome(orgUnits.listUnitManagers(claimsTwo, W.two.U.a11.id, { page: 1, limit: 100 }))).status, 403, "Organization Two's unit is outside the subtree of a unit of Organization One");
      const twoActor = await actorOf(W.two.P.mA);
      const own = (await orgUnits.listUnitManagers(twoActor, W.two.U.a1.id, { page: 1, limit: 100 })).data;
      assert.deepEqual(idsOf(own), [W.two.P.mA.id, W.two.P.mA2.id].sort());
      for (const row of own) assert.ok(![P.mA.id, P.mA2.id].includes(row.id), "nobody of Organization One");
    });

    test("SERVICE level, forged actors: a manager without a unit, with an unknown unit, or claiming another Organization is shown only themselves - or nobody - never a widened scope", async () => {
      const { P } = W.one;
      const actor = await actorOf(P.mA);
      const noUnit = await serviceList({ ...actor, orgUnitId: null });
      assert.deepEqual(idsOf(noUnit.data), [P.mA.id], "no unit: only the caller");
      assert.equal(noUnit.meta.total, 1);
      const unknownUnit = await serviceList({ ...actor, orgUnitId: crypto.randomUUID() });
      assert.deepEqual(idsOf(unknownUnit.data), [P.mA.id], "an unknown unit: only the caller");
      const otherOrganizationsUnit = await serviceList({ ...actor, orgUnitId: W.two.U.root.id });
      assert.deepEqual(idsOf(otherOrganizationsUnit.data), [P.mA.id], "a unit of another Organization under this Organization's claim: nothing of it");
      const claimsTwo = await serviceList({ ...actor, organizationId: W.two.organization.id });
      assert.deepEqual(claimsTwo.data, [], "another Organization's claim with this Organization's unit: nobody");
      assert.equal(claimsTwo.meta.total, 0);
      const refused = await outcome(users.getUser({ ...actor, orgUnitId: null }, P.mB.id));
      assert.deepEqual({ status: refused.status, code: refused.code, message: refused.message }, FORBIDDEN_USER, "a unit-less claim reads nobody else");
      const crossRead = await outcome(users.getUser({ ...actor, organizationId: W.two.organization.id }, P.eA1.id));
      assert.deepEqual({ status: crossRead.status, code: crossRead.code, message: crossRead.message }, USER_NOT_FOUND);
    });

    test("an ACTIVE manager without a unit cannot exist - the database refuses it (23514) - and a unit that holds an active manager cannot be deactivated, so an authenticated manager always has an active unit", async () => {
      const { P, U } = W.one;
      const noUnit = await h.failure(h.exec(`UPDATE "User" SET "orgUnitId" = NULL WHERE "id" = $1`, P.mA.id));
      assert.equal(noUnit?.code, "23514");
      assert.equal(noUnit.constraint, "User_role_organization_unit_check");
      const deactivation = await h.req(P.admin, "delete", `/api/org-units/${U.a2.id}`);
      assert.equal(deactivation.status, 409, JSON.stringify(deactivation.body));
      assert.equal(deactivation.body.error.code, "UNIT_NOT_EMPTY");
      assert.deepEqual((await accountOf(P.mD)).orgUnitId, U.a2.id, "and nothing moved");
    });

    // ---- the other roles, unchanged --------------------------------------------------------------------------------------
    test("ADMIN, SUPER_ADMIN and EMPLOYEE are unchanged: the ADMIN reads their whole Organization (managers in full), the SUPER_ADMIN lists the ADMIN accounts only, an EMPLOYEE lists nobody and reads only themselves", async () => {
      const { P, U } = W.one;
      const organizationUsers = (await everyUser()).filter((u) => u.organizationId === W.one.organization.id);
      const adminList = await httpList(P.admin);
      assertListIs("ADMIN", adminList.body, organizationUsers);
      for (const row of adminList.body.data) assert.deepEqual(keysOf(row), FULL_KEYS, `ADMIN sees ${row.name} in full`);
      assert.deepEqual(keysOf((await h.req(P.admin, "get", `/api/users/${P.mE.id}`)).body), FULL_KEYS);

      const superList = await httpList(W.superAdmin);
      assert.deepEqual(idsOf(superList.body.data), [W.one.P.admin.id, W.two.P.admin.id].sort(), "the ADMIN accounts of every Organization");
      assert.ok(superList.body.data.every((u) => u.role === "ADMIN"));
      assert.deepEqual(errorOf(await h.req(W.superAdmin, "get", `/api/users/${P.mA.id}`)), USER_NOT_FOUND, "an operational account does not exist for the platform identity");

      for (const employee of [P.eA1, P.eB1]) {
        assert.equal((await httpList(employee)).status, 403, "an EMPLOYEE lists nobody");
        assert.equal((await outcome(serviceList(await actorOf(employee)))).status, 403);
        assert.equal((await h.req(employee, "get", `/api/users/${employee.id}`)).status, 200, "themselves");
        for (const other of [P.mA, P.mE, P.eA11, P.admin]) assert.deepEqual(errorOf(await h.req(employee, "get", `/api/users/${other.id}`)), FORBIDDEN_USER, `${employee.name} reads ${other.name}`);
        assert.deepEqual(errorOf(await h.req(employee, "get", `/api/users/${W.two.P.mA.id}`)), USER_NOT_FOUND, "another Organization");
        assert.equal((await h.req(employee, "get", `/api/org-units/${U.a1.id}/managers`)).status, 403, "the managers of a unit are not an employee's: refused by the route");
      }
      assert.equal((await h.req(W.superAdmin, "get", `/api/org-units/${U.a1.id}/managers`)).status, 403, "nor the platform identity's");
    });

    test("an ADMIN lists the managers of ANY active unit of their Organization, a deactivated unit and another Organization's unit are 404 - the ADMIN's reach is unchanged", async () => {
      const { P, U } = W.one;
      for (const unit of [U.root, U.divA, U.a1, U.a11, U.a111, U.a12, U.a2, U.divB, U.b1]) {
        const expected = (await everyUser()).filter((u) => u.role === "MANAGER" && u.orgUnitId === unit.id);
        const res = await h.req(P.admin, "get", `/api/org-units/${unit.id}/managers?limit=100`);
        assert.equal(res.status, 200, unit.name);
        assert.deepEqual(idsOf(res.body.data), idsOf(expected), unit.name);
      }
      assert.deepEqual(errorOf(await h.req(P.admin, "get", `/api/org-units/${W.two.U.a1.id}/managers`)), UNIT_NOT_FOUND);
    });
  });

  // ======================================================================================================================
  describe("when the structure changes (a fresh fixture for every test): visibility follows the CURRENT unit of the manager and the CURRENT hierarchy, at once, with the same token", () => {
    let W;
    beforeEach(async () => {
      W = await buildWorld();
    });

    const assign = (manager, unit) => h.req(W.one.P.admin, "put", `/api/managers/${manager.id}/assignment`, { orgUnitId: unit.id });
    const everyoneOfOne = () => Object.values(W.one.P);
    const listIds = async (caller) => idsOf((await httpList(caller)).body.data);
    const ids = (...users) => users.map((u) => u.id).sort();

    test("a manager MOVED to another branch: they see the new subtree and nothing of the old one at once, the managers who saw them no longer do, and the managers of the new branch now do", async () => {
      const { P, U } = W.one;
      assert.ok((await listIds(P.mA)).includes(P.mB.id), "before: Adam sees Bruno");
      assert.ok(!(await listIds(P.mE)).includes(P.mB.id), "before: Edgar does not");
      assert.equal((await assign(P.mB, U.b1)).status, 200);

      assert.deepEqual(await listIds(P.mB), ids(P.mB, P.mE, P.eB1), "Bruno, same token: his NEW unit's people - and nothing of Unit A1-1 any more");
      assert.deepEqual(errorOf(await h.req(P.mB, "get", `/api/users/${P.eA11.id}`)), FORBIDDEN_USER, "Eli, who stayed in A1-1, is outside Bruno's scope now");
      assert.ok(!(await listIds(P.mA)).includes(P.mB.id), "Adam no longer lists Bruno");
      assert.deepEqual(errorOf(await h.req(P.mA, "get", `/api/users/${P.mB.id}`)), FORBIDDEN_USER, "and no longer reads him");
      assert.ok((await listIds(P.mA)).includes(P.mB2.id), "Bella, below A1-1, stays Adam's");
      assert.deepEqual(keysOf((await h.req(P.mE, "get", `/api/users/${P.mB.id}`)).body), LIMITED_KEYS, "Edgar now reads Bruno - as the account information");
      assert.ok((await listIds(P.mE)).includes(P.mB.id));
      assert.ok(!(await listIds(P.mDivA)).includes(P.mB.id), "the manager of Division A lost him with the branch");
      assert.ok((await listIds(P.mDivB)).includes(P.mB.id), "the manager of Division B gained him");
      const compared = await assertReadsMatchOracle("after the move", callersOf(W.one), everyoneOfOne());
      assert.ok(compared > 100);
    });

    test("a manager moved from a unit to one of its DESCENDANTS: the old unit's other manager still sees them (they are below), they see only their new, smaller subtree", async () => {
      const { P, U } = W.one;
      assert.equal((await assign(P.mA2, U.a111)).status, 200);
      assert.deepEqual(await listIds(P.mA2), ids(P.mA2, P.mB2), "Alina: only A1-1-1 now");
      assert.ok((await listIds(P.mA)).includes(P.mA2.id), "Adam still sees Alina: A1-1-1 is below A1");
      assert.ok((await listIds(P.mB)).includes(P.mA2.id), "Bruno now sees Alina too: A1-1-1 is below A1-1");
      assert.deepEqual(errorOf(await h.req(P.mA2, "get", `/api/users/${P.mA.id}`)), FORBIDDEN_USER, "Alina can no longer read Adam: his unit is above hers");
      assert.deepEqual(errorOf(await h.req(P.mC, "get", `/api/users/${P.mA2.id}`)), FORBIDDEN_USER, "a sibling branch never did");
      await assertReadsMatchOracle("after the descent", callersOf(W.one), everyoneOfOne());
    });

    test("a manager moved UP to an ancestor unit: they now see the whole branch below it, and the managers there see them", async () => {
      const { P, U } = W.one;
      assert.equal((await assign(P.mB, U.divA)).status, 200);
      assert.deepEqual(await listIds(P.mB), await listIds(P.mDivA), "Bruno and Dora now share Division A: the same scope");
      assert.ok((await listIds(P.mB)).includes(P.mD.id), "Bruno now sees Dmitri (Unit A2, a sibling of A1, below Division A)");
      assert.ok(!(await listIds(P.mB)).includes(P.mE.id), "but not Division B");
      assert.ok((await listIds(P.mD)).includes(P.mB.id) === false, "Dmitri's own scope did not grow");
      assert.ok((await listIds(P.mDivA)).includes(P.mB.id));
      await assertReadsMatchOracle("after the climb", callersOf(W.one), everyoneOfOne());
    });

    test("a UNIT moved under another branch takes its managers with it: the managers above lose it, the managers of the new parent gain it - at once", async () => {
      const { P, U } = W.one;
      assert.ok((await listIds(P.mDivA)).includes(P.mA.id) && !(await listIds(P.mDivB)).includes(P.mA.id), "before");
      const moved = await h.req(P.admin, "patch", `/api/org-units/${U.a1.id}`, { parentId: U.divB.id });
      assert.equal(moved.status, 200, JSON.stringify(moved.body));

      assert.deepEqual(await listIds(P.mA), ids(P.mA, P.mA2, P.mB, P.mB2, P.mC, P.mInactive, P.mGone, P.eA1, P.eA11), "Unit A1's own subtree did not change");
      assert.ok(!(await listIds(P.mDivA)).includes(P.mA.id), "the manager of Division A lost the whole branch");
      assert.deepEqual(await listIds(P.mDivA), ids(P.mDivA, P.mD, P.eA2), "Division A keeps Unit A2 only");
      assert.ok((await listIds(P.mDivB)).includes(P.mA.id) && (await listIds(P.mDivB)).includes(P.mB2.id), "the manager of Division B gained it");
      assert.deepEqual(errorOf(await h.req(P.mE, "get", `/api/users/${P.mA.id}`)), FORBIDDEN_USER, "Edgar (Unit B1, a sibling of A1 now) still sees nothing of it");
      assert.deepEqual(errorOf(await h.req(P.mA, "get", `/api/users/${P.mDivA.id}`)), FORBIDDEN_USER, "and Adam does not see the manager of his old parent");
      await assertReadsMatchOracle("after the unit move", callersOf(W.one), everyoneOfOne());
    });

    test("a new manager appears in the scope of the managers above and beside them only when their unit is in it - and is invisible to every other branch the moment they are created", async () => {
      const { P, U } = W.one;
      const created = await h.req(P.admin, "post", "/api/users", { name: "Nina Newcomer", email: "nina.newcomer@hr.test", password: "Passw0rd-1", role: "MANAGER", orgUnitId: U.a12.id });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const newcomer = created.body;
      for (const seen of [P.mA, P.mA2, P.mDivA, P.mRoot, P.mC]) assert.ok((await listIds(seen)).includes(newcomer.id), `${seen.name} sees the newcomer`);
      for (const unseen of [P.mB, P.mB2, P.mD, P.mE, P.mDivB]) {
        assert.ok(!(await listIds(unseen)).includes(newcomer.id), `${unseen.name} does not`);
        assert.deepEqual(errorOf(await h.req(unseen, "get", `/api/users/${newcomer.id}`)), FORBIDDEN_USER, `${unseen.name} by id`);
      }
      assert.deepEqual(keysOf((await h.req(P.mA, "get", `/api/users/${newcomer.id}`)).body), LIMITED_KEYS);
    });
  });
});
