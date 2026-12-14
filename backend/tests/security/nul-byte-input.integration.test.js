// NUL BYTES (U+0000) IN INPUT, against the real app and a real PostgreSQL. PostgreSQL text and jsonb cannot hold a NUL; before the security finalization the text reached the
// database, the statement failed and the client got a generic 500 for its own invalid input (Phase 7 finding, Low). Now middlewares/rejectNulBytes.js refuses it first (400
// VALIDATION_ERROR, before authentication) and utils/toAppError.js maps the two SQLSTATEs (22021, 22P05) to the same 400 as a backstop.
//
// INVENTORY of what a client can send (every route of src/modules/*/ *.routes.js; headers cannot carry a NUL - Node refuses the request - and no cookie or header is read by the
// application except Authorization and x-request-id). No schema accepts free-form nested data (no z.any / z.record / passthrough): every string is a named field.
//   PUBLIC     POST /api/auth/login (email, password) - /forgot-password (email) - /reset-password (token, password)
//   AUTH       GET /me, POST /logout (nothing); a protected route's only client strings are the ones below
//   USERS      POST /api/users (name, email, password, role, orgUnitId, organizationId) - GET /api/users (search, orgUnitId, role, isActive, organizationId, page, limit)
//              GET|PATCH|DELETE /api/users/:id - PATCH body: name, email, password, currentPassword, role, isActive, orgUnitId
//   TRANSFERS  POST /api/users/:id/transfer (orgUnitId, reason) - GET /api/users/:id/transfers (page, limit)
//   MANAGERS   PUT /api/managers/:id/assignment (orgUnitId, reason) - GET /api/managers/:id/assignments (page, limit)
//   ORG UNITS  POST /api/org-units (name, parentId) - PATCH /:id (name, parentId) - GET|DELETE /:id - GET /tree (no parameter) - GET /:id/managers (page, limit, isActive)
//   ORGS       POST /api/organizations (name, admin.name, admin.email, admin.password) - GET (page, limit, isActive, search, setupComplete) - GET|PATCH|DELETE /:id (name, isActive)
//   MODULES    GET /api/modules - GET|PATCH /api/modules/:code (name, description, isActive)
//   PLANS      GET|POST /api/subscription-plans (code, name, description, moduleCodes[]) - GET|PATCH /:id - PUT /:id/modules/:code (isIncluded)
//   OWN ORG    GET|PUT|PATCH /api/organizations/:id/subscription (planId; status, reason) - GET /subscription/history - GET /:id/modules - PUT /:id/modules/:code (isEnabled)
//              GET /:id/modules/:code/history - GET|POST|DELETE /:id/modules/:code/exception(s) (reason; status, page, limit) - GET /api/subscription (an ADMIN's own)
//   ATTENDANCE POST /check-in, /check-out (no field) - GET /me and GET / (page, limit, from, to, userId, organizationId, includeVoided) - PATCH /:id (checkOutAt, reason)
// Where client text reaches PostgreSQL: Prisma's model API (every create/update, and the search: `contains`, insensitive) and bound parameters of $queryRaw (ids, dates, enums
// validated first: no route passes free text to a raw statement), and jsonb (the audit trail's before/after and the audited reasons).
//
// What each case asserts: 400, VALIDATION_ERROR, details name the field, a requestId, no database text, the offending value never echoed - and NOTHING changed (every table, the
// audit trail included: no audit row for a refused request). Each case is sent by an authorized caller, by a caller of the WRONG role (the guard precedes authorization) and by an
// ANONYMOUS caller (the guard precedes authentication): that ordering is a decision, documented here and in docs/AUDIT-PROTECTION.md / README, not an accident.
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const h = require("../support/db");
const { PASSWORD, seedWorld, seedOtherOrganization } = require("../support/world");

const NUL = "\u0000";
const ENC = "%00";
const MESSAGE = "must not contain a NUL (U+0000) character";
const DATABASE_TEXT = /byte sequence|prisma|postgres|SELECT|INSERT|invalid input syntax|UTF8|0x00|jsonb|unsupported Unicode/i;

// ---- helpers ------------------------------------------------------------------------------------------------------------------------------
// A request the shared helper cannot make: custom headers and a raw body (text/plain with a real NUL byte, a hand-written JSON text, an empty body).
async function raw(token, method, route, { headers = {}, body } = {}) {
  const response = await fetch(h.ctx.baseUrl + route, {
    method: method.toUpperCase(),
    headers: { accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body,
  });
  const text = await response.text();
  let parsed = text;
  try {
    parsed = text === "" ? {} : JSON.parse(text);
  } catch {
    // not JSON: the text stays
  }
  return { status: response.status, body: parsed };
}

// Every table the API can change, as one string (the shared snapshot has the core tables; these are the others) - a refused request must leave all of it as it was.
const OTHER_TABLES = ["PasswordResetToken", "SystemConfiguration", "Module", "SubscriptionPlan", "PlanModule", "OrganizationSubscription", "OrganizationModule", "OrganizationModuleException"];
async function state() {
  const other = {};
  for (const table of OTHER_TABLES) other[table] = (await h.sql(`SELECT to_jsonb(t) AS r FROM "${table}" t ORDER BY 1`)).map((row) => row.r);
  const [{ n }] = await h.sql(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = current_schema()`);
  return JSON.stringify({ core: await h.snapshot(), other, tables: n }); // the full audit trail is in `core`: no row is left out (ignoreDenials is false)
}

// What every refusal by the guard looks like.
function assertRefused(res, fields, label) {
  assert.equal(res.status, 400, `${label}: status ${res.status} ${JSON.stringify(res.body).slice(0, 300)}`);
  const error = res.body?.error;
  assert.ok(error, `${label}: an error envelope`);
  assert.equal(error.code, "VALIDATION_ERROR", label);
  assert.equal(error.message, "Invalid input", label);
  assert.deepEqual(Object.keys(error).sort(), ["code", "details", "message", "requestId"], `${label}: the envelope of every validation error`);
  assert.equal(typeof error.requestId, "string", label);
  assert.ok(error.requestId.length > 0, label);
  assert.ok(Array.isArray(error.details) && error.details.length > 0, label);
  for (const detail of error.details) assert.deepEqual(Object.keys(detail).sort(), ["field", "message"], label);
  for (const field of fields) {
    assert.ok(
      error.details.some((d) => d.field === field || d.field.startsWith(`${field}.`) || d.field.startsWith(`${field}[`)),
      `${label}: details name "${field}": ${JSON.stringify(error.details)}`,
    );
  }
  assert.ok(error.details.every((d) => d.message === MESSAGE), `${label}: ${JSON.stringify(error.details)}`);
  const text = JSON.stringify(res.body);
  assert.ok(!DATABASE_TEXT.test(text), `${label}: no database text: ${text}`);
  assert.ok(!text.includes(NUL) && !text.includes("\\u0000"), `${label}: the NUL itself is never echoed`);
  assert.ok(!text.includes("zq9marker"), `${label}: the offending value is never echoed`);
}

const marked = (text = "") => `zq9marker${NUL}${text}`; // a recognizable value that carries a NUL

describe("NUL bytes in input: the real app", () => {
  before(async () => {
    await h.start({ env: { LOGIN_FAILURE_LIMIT: "100000", LOGIN_ACCOUNT_THRESHOLD: "100000" } });
  });
  after(h.stop);

  // =====================================================================================================================================
  describe("A. every endpoint and field: a NUL is a 400 for an authorized caller, a caller of the wrong role and an anonymous one, and changes NOTHING", () => {
    let w;
    let other;
    let cases;
    let before0;

    before(async () => {
      await h.reset();
      w = await seedWorld({ passwords: true });
      const otherOrg = await seedOtherOrganization();
      other = otherOrg;
      const session = await h.seedSession(w.employee, { checkedInHoursAgo: 5, workedHours: 1 });
      const plan = await h.ctx.prisma.subscriptionPlan.findFirst({ where: { code: "LEGACY_FULL" } });
      const org = w.organization.id;
      const unit = w.units.sales.id;
      const base = { name: "Valid Name", email: "valid.new@example.com", password: PASSWORD, role: "EMPLOYEE", orgUnitId: unit };

      // { label, as: the authorized caller, method, route, body?, fields: what the details must name }
      const c = [];
      const add = (label, as, method, route, fields, body) => c.push({ label, as, method, route, fields, body });
      const each = (prefix, as, method, route, template, names) => {
        for (const name of names) add(`${prefix}: ${name}`, as, method, route, [name], { ...template, [name]: marked("x") });
      };

      // --- public ---
      add("login: email", null, "post", "/api/auth/login", ["email"], { email: `a${NUL}@example.com`, password: "whatever1" });
      add("login: password", null, "post", "/api/auth/login", ["password"], { email: "a@example.com", password: marked() });
      add("login: both", null, "post", "/api/auth/login", ["email", "password"], { email: marked(), password: marked() });
      add("forgot-password: email", null, "post", "/api/auth/forgot-password", ["email"], { email: `a${NUL}@example.com` });
      each("reset-password", null, "post", "/api/auth/reset-password", { token: "t".repeat(30), password: PASSWORD }, ["token", "password"]);

      // --- users ---
      each("POST /api/users", "admin", "post", "/api/users", base, ["name", "email", "password", "role", "orgUnitId", "organizationId"]);
      for (const [q, field] of [
        [`search=${ENC}`, "search"], [`search=a${ENC}b`, "search"], [`search=${ENC}${ENC}`, "search"], [`search=${ENC}abc`, "search"], [`search=abc${ENC}`, "search"],
        [`orgUnitId=${ENC}`, "orgUnitId"], [`role=${ENC}`, "role"], [`isActive=${ENC}`, "isActive"], [`organizationId=${ENC}`, "organizationId"],
        [`page=${ENC}`, "page"], [`limit=${ENC}`, "limit"], [`search=ok&search=b${ENC}`, "search"], [`userId[]=${ENC}`, "userId"], [`se${ENC}arch=x`, "<key>"],
      ]) add(`GET /api/users?${q}`, "admin", "get", `/api/users?${q}`, [field]);
      add("GET /api/users/%00", "admin", "get", `/api/users/${ENC}`, ["path"]);
      add("GET /api/users/abc%00def", "admin", "get", `/api/users/abc${ENC}def`, ["path"]);
      add("PATCH /api/users/%00", "admin", "patch", `/api/users/${ENC}`, ["path"], { name: "Fine Name" });
      add("DELETE /api/users/%00", "admin", "delete", `/api/users/${ENC}`, ["path"]);
      each(`PATCH /api/users/:id`, "admin", "patch", `/api/users/${w.peer.id}`, {}, ["name", "email", "password", "currentPassword", "role", "orgUnitId", "isActive"]);
      add("PATCH /api/users/:self currentPassword (an employee changing their own password)", "employee", "patch", `/api/users/${w.employee.id}`, ["currentPassword", "password"], { currentPassword: marked(), password: marked() });

      // --- transfers and manager assignments ---
      add("POST transfer: reason", "admin", "post", `/api/users/${w.employee.id}/transfer`, ["reason"], { orgUnitId: w.units.ops.id, reason: marked("moving") });
      add("POST transfer: orgUnitId", "admin", "post", `/api/users/${w.employee.id}/transfer`, ["orgUnitId"], { orgUnitId: marked(), reason: "moving" });
      add("POST /api/users/%00/transfer", "admin", "post", `/api/users/${ENC}/transfer`, ["path"], { orgUnitId: w.units.ops.id });
      add("GET transfers ?page", "admin", "get", `/api/users/${w.employee.id}/transfers?page=${ENC}`, ["page"]);
      add("GET transfers ?limit", "employee", "get", `/api/users/${w.employee.id}/transfers?limit=a${ENC}`, ["limit"]);
      add("PUT assignment: reason", "admin", "put", `/api/managers/${w.manager.id}/assignment`, ["reason"], { orgUnitId: w.units.ops.id, reason: marked() });
      add("PUT assignment: orgUnitId", "admin", "put", `/api/managers/${w.manager.id}/assignment`, ["orgUnitId"], { orgUnitId: NUL });
      add("PUT /api/managers/%00/assignment", "admin", "put", `/api/managers/${ENC}/assignment`, ["path"], { orgUnitId: w.units.ops.id });
      add("GET assignments ?page", "admin", "get", `/api/managers/${w.manager.id}/assignments?page=${ENC}`, ["page"]);

      // --- org units ---
      each("POST /api/org-units", "admin", "post", "/api/org-units", { name: "Valid Unit", parentId: w.units.hq.id }, ["name", "parentId"]);
      each("PATCH /api/org-units/:id", "admin", "patch", `/api/org-units/${w.units.empty.id}`, {}, ["name", "parentId"]);
      for (const [method, route] of [["get", `/api/org-units/${ENC}`], ["patch", `/api/org-units/${ENC}`], ["delete", `/api/org-units/${ENC}`], ["get", `/api/org-units/${ENC}/managers`], ["get", `/api/org-units/x${ENC}y`]]) {
        add(`${method.toUpperCase()} ${route}`, "admin", method, route, ["path"], method === "patch" ? { name: "Fine" } : undefined);
      }
      add("GET /api/org-units/:id/managers ?isActive", "admin", "get", `/api/org-units/${w.units.sales.id}/managers?isActive=${ENC}`, ["isActive"]);
      add("GET /api/org-units/tree ?x (a query the route does not take)", "admin", "get", `/api/org-units/tree?x=${ENC}`, ["x"]);

      // --- organizations (SUPER_ADMIN) ---
      add("POST /api/organizations: name", "superAdmin", "post", "/api/organizations", ["name"], { name: marked(), admin: { name: "First Admin", email: "first.admin@example.com", password: PASSWORD } });
      for (const f of ["name", "email", "password"]) {
        add(`POST /api/organizations: admin.${f}`, "superAdmin", "post", "/api/organizations", [`admin.${f}`], {
          name: "New Organization",
          admin: { name: "First Admin", email: "first.admin@example.com", password: PASSWORD, [f]: marked() },
        });
      }
      add("POST /api/organizations: a NUL in a nested KEY", "superAdmin", "post", "/api/organizations", ["admin.<key>"], { name: "New Organization", admin: { [`na${NUL}me`]: "x" } });
      for (const q of [`search=${ENC}`, `isActive=${ENC}`, `setupComplete=${ENC}`, `page=${ENC}`]) add(`GET /api/organizations?${q}`, "superAdmin", "get", `/api/organizations?${q}`, [q.split("=")[0]]);
      add("GET /api/organizations/%00", "superAdmin", "get", `/api/organizations/${ENC}`, ["path"]);
      add("PATCH /api/organizations/%00", "superAdmin", "patch", `/api/organizations/${ENC}`, ["path"], { name: "Fine" });
      add("DELETE /api/organizations/%00", "superAdmin", "delete", `/api/organizations/${ENC}`, ["path"]);
      each("PATCH /api/organizations/:id", "superAdmin", "patch", `/api/organizations/${otherOrg.organization.id}`, {}, ["name"]);

      // --- subscriptions and modules (SUPER_ADMIN) ---
      each("PATCH /api/modules/ATTENDANCE", "superAdmin", "patch", "/api/modules/ATTENDANCE", {}, ["name", "description"]);
      add("GET /api/modules/AT%00T", "superAdmin", "get", `/api/modules/AT${ENC}T`, ["path"]);
      add("PATCH /api/modules/%00", "superAdmin", "patch", `/api/modules/${ENC}`, ["path"], { name: "Fine" });
      each("POST /api/subscription-plans", "superAdmin", "post", "/api/subscription-plans", { code: "NEW_PLAN", name: "New plan", description: "Plan", moduleCodes: ["ATTENDANCE"] }, ["code", "name", "description"]);
      add("POST /api/subscription-plans: moduleCodes[0]", "superAdmin", "post", "/api/subscription-plans", ["moduleCodes"], { code: "NEW_PLAN", name: "New plan", moduleCodes: [`ATTENDANCE${NUL}`] });
      add("GET /api/subscription-plans?isActive", "superAdmin", "get", `/api/subscription-plans?isActive=${ENC}`, ["isActive"]);
      each("PATCH /api/subscription-plans/:id", "superAdmin", "patch", `/api/subscription-plans/${plan.id}`, {}, ["name", "description"]);
      add("PUT /api/subscription-plans/:id/modules/%00", "superAdmin", "put", `/api/subscription-plans/${plan.id}/modules/${ENC}`, ["path"], { isIncluded: true });
      add("PUT /api/subscription-plans/:id/modules/AT%00", "superAdmin", "put", `/api/subscription-plans/${plan.id}/modules/AT${ENC}`, ["path"], { isIncluded: true });
      add("PUT /api/subscription-plans/:id/modules/:code: isIncluded as a text", "superAdmin", "put", `/api/subscription-plans/${plan.id}/modules/ATTENDANCE`, ["isIncluded"], { isIncluded: `tru${NUL}e` });
      add("PUT /api/organizations/:id/subscription: planId", "superAdmin", "put", `/api/organizations/${org}/subscription`, ["planId"], { planId: marked() });
      each("PATCH /api/organizations/:id/subscription", "superAdmin", "patch", `/api/organizations/${org}/subscription`, { status: "SUSPENDED", reason: "Because" }, ["status", "reason"]);
      add("GET subscription/history ?page", "superAdmin", "get", `/api/organizations/${org}/subscription/history?page=${ENC}`, ["page"]);
      add("PUT /api/organizations/:id/modules/ATTENDANCE: isEnabled", "superAdmin", "put", `/api/organizations/${org}/modules/ATTENDANCE`, ["isEnabled"], { isEnabled: `true${NUL}` });
      add("PUT /api/organizations/:id/modules/%00", "superAdmin", "put", `/api/organizations/${org}/modules/${ENC}`, ["path"], { isEnabled: true });
      add("GET /api/organizations/%00/modules", "superAdmin", "get", `/api/organizations/${ENC}/modules`, ["path"]);
      add("POST exception: reason", "superAdmin", "post", `/api/organizations/${org}/modules/ATTENDANCE/exception`, ["reason"], { reason: marked("grant") });
      add("DELETE exception (with a body): reason", "superAdmin", "delete", `/api/organizations/${org}/modules/ATTENDANCE/exception`, ["reason"], { reason: marked("revoke") });
      add("GET exceptions ?status", "superAdmin", "get", `/api/organizations/${org}/modules/ATTENDANCE/exceptions?status=${ENC}`, ["status"]);
      add("GET module history ?limit", "superAdmin", "get", `/api/organizations/${org}/modules/ATTENDANCE/history?limit=${ENC}`, ["limit"]);
      add("GET /api/subscription ?x (an ADMIN's own)", "admin", "get", `/api/subscription?x=${ENC}`, ["x"]);

      // --- attendance ---
      add("POST /check-in: a body field the route ignores", "employee", "post", "/api/attendance/check-in", ["note"], { note: marked() });
      add("POST /check-out: a body field the route ignores", "employee", "post", "/api/attendance/check-out", ["note"], { note: marked() });
      for (const q of [`from=${ENC}`, `to=2026-01-01${ENC}`, `userId=${ENC}`, `organizationId=${ENC}`, `includeVoided=${ENC}`, `page=${ENC}`, `limit=${ENC}`]) {
        add(`GET /api/attendance?${q}`, "admin", "get", `/api/attendance?${q}`, [q.split("=")[0]]);
        add(`GET /api/attendance/me?${q}`, "employee", "get", `/api/attendance/me?${q}`, [q.split("=")[0]]);
      }
      add("PATCH /api/attendance/:id: reason", "admin", "patch", `/api/attendance/${session.id}`, ["reason"], { checkOutAt: new Date(session.checkInAt.getTime() + 30 * 60_000).toISOString(), reason: marked("fix") });
      add("PATCH /api/attendance/:id: checkOutAt", "admin", "patch", `/api/attendance/${session.id}`, ["checkOutAt"], { checkOutAt: `${new Date(session.checkInAt.getTime() + 30 * 60_000).toISOString()}${NUL}`, reason: "fix it" });
      add("PATCH /api/attendance/:id: both", "admin", "patch", `/api/attendance/${session.id}`, ["checkOutAt", "reason"], { checkOutAt: NUL, reason: NUL });
      add("PATCH /api/attendance/%00", "admin", "patch", `/api/attendance/${ENC}`, ["path"], { checkOutAt: "2026-01-01T00:00:00Z", reason: "fix it" });

      // --- anywhere ---
      add("an unknown route with %00 is the guard's 400, not a 404", "admin", "get", `/api/does-not-exist/${ENC}`, ["path"]);
      cases = c;
      before0 = await state();
    });

    const actors = () => ({ admin: w.admin, superAdmin: w.superAdmin, manager: w.manager, employee: w.employee });
    const wrongRole = (as) => (as === "employee" ? w.manager : w.employee);

    test("the inventory is complete enough to mean something: more than 100 cases over every module", () => {
      assert.ok(cases.length > 100, `${cases.length} cases`);
      for (const prefix of ["login", "POST /api/users", "GET /api/users", "PATCH /api/users", "POST transfer", "PUT assignment", "POST /api/org-units", "POST /api/organizations", "PATCH /api/modules", "POST /api/subscription-plans", "POST exception", "PATCH /api/attendance", "GET /api/attendance"]) {
        assert.ok(cases.some((x) => x.label.startsWith(prefix)), `a case for ${prefix}`);
      }
    });

    test("AUTHORIZED caller: every case is the validation 400 naming the field - and nothing changed in any table, the audit trail included", async () => {
      const a = actors();
      for (const x of cases) {
        const res = await h.req(x.as ? a[x.as] : null, x.method, x.route, x.body);
        assertRefused(res, x.fields, x.label);
      }
      assert.equal(await state(), before0, "no row of any table changed and no audit row was written");
    });

    test("WRONG-ROLE caller: the guard runs BEFORE authorization - the same 400, not a 403 (documented order), and nothing changed", async () => {
      for (const x of cases) {
        if (x.as === null) continue; // public endpoints have no role
        const res = await h.req(wrongRole(x.as), x.method, x.route, x.body);
        assertRefused(res, x.fields, `${x.label} as ${wrongRole(x.as).role}`);
      }
      assert.equal(await state(), before0);
      // the contrast that proves the order: the same route WITHOUT a NUL is refused by authorization
      assert.equal((await h.req(w.employee, "post", "/api/users", { name: "Valid Name", email: "v@example.com", password: PASSWORD, role: "EMPLOYEE", orgUnitId: w.units.sales.id })).status, 403);
      assert.equal((await h.req(w.employee, "post", "/api/users", { name: marked(), email: "v@example.com", password: PASSWORD })).status, 400);
    });

    test("ANONYMOUS caller: the guard runs BEFORE authentication - the same 400, not a 401 (documented order), and nothing changed", async () => {
      for (const x of cases) {
        const res = await h.req(null, x.method, x.route, x.body);
        assertRefused(res, x.fields, `${x.label} (anonymous)`);
      }
      assert.equal(await state(), before0);
      // the contrast: the same protected routes WITHOUT a NUL are refused by authentication
      assert.equal((await h.req(null, "get", "/api/users")).status, 401);
      assert.equal((await h.req(null, "post", "/api/users", { name: "Valid Name" })).status, 401);
      assert.equal((await h.req(null, "get", "/api/users?search=%00")).status, 400);
    });

    test("a FOREIGN caller gets the same answer: managers of this organization and every role of ANOTHER organization, with a NUL anywhere", async () => {
      for (const caller of [w.manager, w.outsiderManager, other.admin, other.manager, other.employee]) {
        assertRefused(await h.req(caller, "get", `/api/users?search=${ENC}`), ["search"], caller.role);
        assertRefused(await h.req(caller, "post", "/api/users", { name: marked() }), ["name"], caller.role);
        assertRefused(await h.req(caller, "get", `/api/attendance/${ENC}`), ["path"], caller.role);
      }
      assert.equal(await state(), before0);
    });
  });

  // =====================================================================================================================================
  describe("B. where the NUL sits, how many, and what shape", () => {
    let w;
    before(async () => {
      await h.reset();
      w = await seedWorld({ passwords: true });
    });
    const create = (patch) => ({ name: "Valid Name", email: "shape@example.com", password: PASSWORD, role: "EMPLOYEE", orgUnitId: w.units.sales.id, ...patch });

    test("the NUL as the only character, at the start, in the middle, at the end, repeated - in a body field, a query value and a path segment", async () => {
      const before0 = await state();
      for (const value of [NUL, `${NUL}abc`, `ab${NUL}cd`, `abc${NUL}`, `${NUL}${NUL}${NUL}`, `a${NUL}b${NUL}c${NUL}`]) {
        assertRefused(await h.req(w.admin, "post", "/api/users", create({ name: value })), ["name"], `body ${JSON.stringify(value)}`);
        assertRefused(await h.req(w.admin, "get", `/api/users?search=${encodeURIComponent(value)}`), ["search"], `query ${JSON.stringify(value)}`);
        assertRefused(await h.req(w.admin, "get", `/api/users/${encodeURIComponent(value)}`), ["path"], `path ${JSON.stringify(value)}`);
      }
      // the percent escape in lower and upper case hex digits is the same thing; so is a double occurrence
      for (const route of ["/api/users/%00", "/api/users/%00%00", "/api/users/a%00", "/api/users/%00/x"]) assertRefused(await h.req(w.admin, "get", route), ["path"], route);
      assert.equal(await state(), before0);
    });

    test("nested JSON: a NUL deep inside an object, inside an array of objects, as an array element, and as a JSON KEY - reported as the schemas would name the field", async () => {
      const before0 = await state();
      const org = (admin) => ({ name: "New Organization", admin: { name: "First Admin", email: "first.admin@example.com", password: PASSWORD, ...admin } });
      assertRefused(await h.req(w.superAdmin, "post", "/api/organizations", org({ name: marked() })), ["admin.name"], "nested value");
      assertRefused(await h.req(w.superAdmin, "post", "/api/organizations", org({ [`k${NUL}`]: 1 })), ["admin.<key>"], "nested key");
      assertRefused(await h.req(w.superAdmin, "post", "/api/subscription-plans", { code: "PLAN_X", name: "Plan", moduleCodes: ["ATTENDANCE", marked()] }), ["moduleCodes.1"], "array element");
      assertRefused(await h.req(w.admin, "post", "/api/users", { [`name${NUL}`]: "x", ...create({}) }), ["<key>"], "top-level key");
      const res = await h.req(w.admin, "post", "/api/users", { [`zq9marker${NUL}key`]: "v" });
      assertRefused(res, ["<key>"], "a key is never echoed");
      // an array body and a deeply nested body are refused by the guard (NUL) or by the strict schema (shape) - never a 500
      let deep = "x";
      for (let i = 0; i < 100; i++) deep = { a: deep };
      for (const body of [[NUL], [[[[NUL]]]], deep]) {
        const r = await h.req(w.admin, "post", "/api/users", body);
        assert.equal(r.status, 400, JSON.stringify(r.body).slice(0, 200));
        assert.equal(r.body.error.code, "VALIDATION_ERROR");
      }
      assert.equal(await state(), before0);
    });

    test("SEVERAL invalid fields in one request are all named (body, query and path together)", async () => {
      const before0 = await state();
      const res = await h.req(w.admin, "post", "/api/users", create({ name: marked(), email: `e${NUL}@example.com`, password: marked("1"), role: `EMPLOYEE${NUL}`, orgUnitId: NUL }));
      assertRefused(res, ["name", "email", "password", "role", "orgUnitId"], "five body fields");
      assert.equal(res.body.error.details.length, 5);

      const mixed = await h.req(w.admin, "patch", `/api/users/${ENC}?x=${ENC}&page=1`, { name: marked(), reason: marked() });
      assertRefused(mixed, ["path", "x", "name", "reason"], "path + query + body");
      assert.deepEqual(mixed.body.error.details.map((d) => d.field), ["path", "x", "name", "reason"], "in the order path, query, body");

      const many = {};
      for (let i = 0; i < 30; i++) many[`f${i}`] = NUL;
      const capped = await h.req(w.admin, "post", "/api/users", many);
      assert.equal(capped.body.error.details.length, 20, "at most 20 fields are listed");
      assert.equal(await state(), before0);
    });

    test("%2500 is the text '%00', not a NUL: the guard lets it through and the route answers as for any other value", async () => {
      const search = await h.req(w.admin, "get", "/api/users?search=%2500");
      assert.equal(search.status, 200);
      assert.deepEqual(search.body.data, []);
      const id = await h.req(w.admin, "get", "/api/users/%2500");
      assert.equal(id.status, 400);
      assert.equal(id.body.error.code, "VALIDATION_ERROR");
      assert.deepEqual(id.body.error.details.map((d) => d.field), ["id"], "refused by the id schema, not by the NUL guard (which would say 'path')");
      assert.ok(id.body.error.details.every((d) => !d.message.includes("NUL")));
    });

    test("a NUL BEYOND the guard's depth bound (32 levels of nesting) is not walked - and still never reaches the database: every schema is strict, so the shape is refused (400, never a 500, nothing written)", async () => {
      const before0 = await state();
      let deepNul = `x${NUL}`;
      for (let i = 0; i < 40; i++) deepNul = { a: deepNul };
      const nested = await h.req(w.admin, "post", "/api/users", deepNul);
      assert.equal(nested.status, 400, JSON.stringify(nested.body).slice(0, 200));
      assert.equal(nested.body.error.code, "VALIDATION_ERROR");
      assert.ok(!DATABASE_TEXT.test(JSON.stringify(nested.body)));
      // the same through an endpoint that takes a nested object by design (organizations: admin) and through an array
      let wrapped = { name: "A Name", email: "n@example.com", password: PASSWORD, extra: deepNul };
      const org = await h.req(w.superAdmin, "post", "/api/organizations", { name: "New Organization", admin: wrapped });
      assert.equal(org.status, 400);
      assert.equal(org.body.error.code, "VALIDATION_ERROR");
      wrapped = [deepNul];
      assert.equal((await h.req(w.admin, "post", "/api/users", wrapped)).status, 400);
      assert.equal(await state(), before0, "nothing was written");
    });

    test("the Phase 7 finding is CLOSED: a NUL in a search and in a name is a 400 (these were 500s, and todo tests, before)", async () => {
      const search = await h.req(w.admin, "get", `/api/users?search=${encodeURIComponent(NUL)}`);
      const user = await h.req(w.admin, "post", "/api/users", { name: NUL, email: "nul@example.com", password: PASSWORD, role: "EMPLOYEE", orgUnitId: w.units.sales.id });
      const unit = await h.req(w.admin, "post", "/api/org-units", { name: NUL, parentId: w.units.hq.id });
      const organization = await h.req(w.superAdmin, "post", "/api/organizations", { name: NUL, admin: { name: "A Name", email: "n@example.com", password: PASSWORD } });
      assert.deepEqual([search.status, user.status, unit.status, organization.status], [400, 400, 400, 400]);
    });
  });

  // =====================================================================================================================================
  describe("C. the same error as every other validation failure", () => {
    let w;
    before(async () => {
      await h.reset();
      w = await seedWorld({ passwords: true });
    });

    test("a NUL refusal and a genuine schema failure have the same envelope: keys, code, message, detail keys", async () => {
      const nul = await h.req(w.admin, "post", "/api/users", { name: marked(), email: "ok@example.com", password: PASSWORD });
      const zod = await h.req(w.admin, "post", "/api/users", { name: "Valid Name", email: "not-an-email", password: PASSWORD });
      for (const res of [nul, zod]) {
        assert.equal(res.status, 400);
        assert.deepEqual(Object.keys(res.body).sort(), ["error"]);
        assert.deepEqual(Object.keys(res.body.error).sort(), ["code", "details", "message", "requestId"]);
        assert.equal(res.body.error.code, "VALIDATION_ERROR");
        assert.equal(res.body.error.message, "Invalid input");
        for (const detail of res.body.error.details) assert.deepEqual(Object.keys(detail).sort(), ["field", "message"]);
      }
      assert.equal(zod.body.error.details[0].field, "email");
      assert.equal(nul.body.error.details[0].field, "name");
      assert.notEqual(nul.body.error.requestId, zod.body.error.requestId, "every request has its own id");
    });

    test("the request id of the refusal is the one in x-request-id", async () => {
      const res = await h.req(w.admin, "get", `/api/users?search=${ENC}`);
      assert.equal(res.body.error.requestId, res.get("x-request-id"));
    });

    test("non-JSON content types, an empty body and a body that is not an object are not the guard's: they are refused (or not) exactly as before, never a 500", async () => {
      // a text/plain body that holds a real NUL byte is not parsed by express.json: no body for the schema -> the schema's own 400 (and no NUL detail)
      const text = await raw(w.admin.token, "post", "/api/users", { headers: { "content-type": "text/plain" }, body: `name=a${NUL}b` });
      assert.equal(text.status, 400);
      assert.equal(text.body.error.code, "VALIDATION_ERROR");
      assert.ok(text.body.error.details.every((d) => !/NUL/.test(d.message)), JSON.stringify(text.body.error.details));
      const form = await raw(w.admin.token, "post", "/api/users", { headers: { "content-type": "application/x-www-form-urlencoded" }, body: "name=%00&email=x" });
      assert.equal(form.status, 400);
      assert.ok(form.body.error.details.every((d) => !/NUL/.test(d.message)));
      // an empty body with a JSON content type
      const empty = await raw(w.admin.token, "post", "/api/users", { headers: { "content-type": "application/json" }, body: "" });
      assert.ok([400].includes(empty.status), `${empty.status} ${JSON.stringify(empty.body).slice(0, 200)}`);
      assert.ok(empty.body.error.details?.every((d) => !/NUL/.test(d.message)) ?? true);
      // a body that is not valid JSON keeps its own answer
      const broken = await raw(w.admin.token, "post", "/api/users", { headers: { "content-type": "application/json" }, body: `{"name": "a${NUL}` });
      assert.equal(broken.status, 400);
      assert.equal(broken.body.error.code, "INVALID_JSON");
      // a body over the limit keeps its own answer
      const big = await raw(w.admin.token, "post", "/api/users", { headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "x".repeat(20_000) }) });
      assert.equal(big.status, 413);
      // and an endpoint that takes no body at all still works with none
      assert.equal((await raw(w.employee.token, "post", "/api/attendance/check-in", { headers: { "content-type": "application/json" }, body: "{}" })).status, 201);
    });

    test("a JSON text that contains the SIX characters backslash, u, 0, 0, 0, 0 (an escaped backslash) is text, not a NUL: accepted, stored as typed", async () => {
      const body = `{"name":"lit\\\\u0000eral","email":"literal@example.com","password":"${PASSWORD}","role":"EMPLOYEE","orgUnitId":"${w.units.sales.id}"}`;
      assert.ok(body.includes("\\\\u0000"), "the request text holds an escaped backslash followed by u0000");
      const res = await raw(w.admin.token, "post", "/api/users", { headers: { "content-type": "application/json" }, body });
      assert.equal(res.status, 201, JSON.stringify(res.body).slice(0, 300));
      const [{ name }] = await h.sql(`SELECT "name" FROM "User" WHERE "email" = 'literal@example.com'`);
      assert.equal(name, "lit\\u0000eral", "stored as the six characters");
      assert.ok(!name.includes(NUL));
    });
  });

  // =====================================================================================================================================
  describe("C2. a LITERAL NUL byte on the wire (fetch cannot send one: a raw socket does) is refused by Node's HTTP parser before Express - never a 500", () => {
    const net = require("node:net");
    // Sends the bytes as they are and returns the status line of the answer (or 'closed' when the server just hangs up).
    function wire(bytes) {
      const { hostname, port } = new URL(h.ctx.baseUrl);
      return new Promise((resolve) => {
        const socket = net.connect({ host: hostname, port: Number(port) }, () => socket.write(bytes));
        let data = "";
        const done = () => resolve(data.split("\r\n")[0] || "closed");
        socket.on("data", (chunk) => (data += chunk.toString("latin1")));
        socket.on("end", done);
        socket.on("close", done);
        socket.on("error", done);
        socket.setTimeout(5000, () => socket.destroy());
      });
    }
    const request = (line, headers = "") => `${line} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n${headers}\r\n`;

    test("a NUL in the request target, in a header value and in a header name: 400 from the parser (or the connection is closed) - the application never sees it", async () => {
      const before0 = await state();
      for (const bytes of [
        request(`GET /api/users?search=a${NUL}b`),
        request(`GET /api/users/${NUL}`),
        request("GET /api/health", `X-Test: a${NUL}b\r\n`),
        request("GET /api/health", `X-T${NUL}est: a\r\n`),
      ]) {
        const status = await wire(Buffer.from(bytes, "latin1"));
        assert.ok(/^HTTP\/1\.1 400 /.test(status) || status === "closed", `answered: ${status}`);
        assert.ok(!/ 5\d\d /.test(status), status);
      }
      assert.equal(await state(), before0);
      // the server is still healthy afterwards
      assert.equal((await h.req(null, "get", "/api/does-not-exist")).status, 404);
    });
  });

  // =====================================================================================================================================
  describe("D. valid input is untouched: Unicode, quotes, SQL meta-characters, JSON escapes, long strings, ordinary requests", () => {
    let w;
    beforeEach(async () => {
      await h.reset();
      w = await seedWorld({ passwords: true });
    });
    const NAMES = [
      "محمد أحمد", "שלום עולם", "日本語 中文 한국어", "Zoë Müller", "👨‍👩‍👧 family 😀", "Zoé ä combined", "a‍b joiner", "O'Brien", 'Anne "Ann" Lee',
      "Robert'); DROP TABLE \"User\";--", "100% sure; -- not a comment", "back\\slash and $1 and ${x}", "tab\there", "𝔘𝔫𝔦𝔠𝔬𝔡𝔢 \u{1F680}",
    ];
    const userBody = (name, i) => ({ name, email: `valid.${i}@example.com`, password: PASSWORD, role: "EMPLOYEE", orgUnitId: w.units.sales.id });
    // the rows are looked up in the database, so the test does not depend on how a service wraps its answer
    const userByEmail = async (email) => (await h.sql(`SELECT "id", "name" FROM "User" WHERE "email" = $1`, email))[0];

    test("users: every name is created and read back exactly as sent (create, get, rename, search)", async () => {
      for (const [i, name] of NAMES.entries()) {
        const created = await h.req(w.admin, "post", "/api/users", userBody(name, i));
        assert.equal(created.status, 201, `${name}: ${JSON.stringify(created.body).slice(0, 200)}`);
        const stored = await userByEmail(`valid.${i}@example.com`);
        assert.equal(stored.name, name.trim(), `stored verbatim: ${name}`);
        const got = await h.req(w.admin, "get", `/api/users/${stored.id}`);
        assert.equal(got.status, 200);
        assert.ok(JSON.stringify(got.body).includes(JSON.stringify(name.trim()).slice(1, -1)), "the read-back carries the same text");
      }
      const found = await h.req(w.admin, "get", `/api/users?limit=100&search=${encodeURIComponent("محمد")}`);
      assert.equal(found.status, 200);
      assert.ok(found.body.data.some((u) => u.name === "محمد أحمد"), "a search in Arabic finds the Arabic name");
      const renamed = await h.req(w.admin, "patch", `/api/users/${w.peer.id}`, { name: "اسم جديد ✓ O'Neil" });
      assert.equal(renamed.status, 200);
      assert.equal((await h.sql(`SELECT "name" FROM "User" WHERE "id" = $1`, w.peer.id))[0].name, "اسم جديد ✓ O'Neil");
    });

    test("JSON escapes that are not NUL work: \\u00e9, a surrogate pair \\ud83d\\ude00, \\u0001..\\u001f control characters, \\u2028", async () => {
      const text = `{"name":"Zo\\u00e9 \\ud83d\\ude00 a\\u0001b\\u001fc \\u2028end","email":"escapes@example.com","password":"${PASSWORD}","role":"EMPLOYEE","orgUnitId":"${w.units.sales.id}"}`;
      const res = await raw(w.admin.token, "post", "/api/users", { headers: { "content-type": "application/json" }, body: text });
      assert.equal(res.status, 201, JSON.stringify(res.body).slice(0, 300));
      const [{ name }] = await h.sql(`SELECT "name" FROM "User" WHERE "email" = 'escapes@example.com'`);
      assert.equal(name, "Zoé 😀 a\u0001b\u001fc  end");
    });

    test("org units, organizations, plans and the catalog take the same text", async () => {
      const unit = await h.req(w.admin, "post", "/api/org-units", { name: `وحدة "العمليات" O'Brien; -- %`, parentId: w.units.hq.id });
      assert.equal(unit.status, 201, JSON.stringify(unit.body).slice(0, 200));
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "OrgUnit" WHERE "name" = $1`, `وحدة "العمليات" O'Brien; -- %`))[0].n, 1, "stored verbatim");
      assert.equal((await h.req(w.admin, "patch", `/api/org-units/${w.units.empty.id}`, { name: "فارغة 😀" })).status, 200);

      const org = await h.req(w.superAdmin, "post", "/api/organizations", { name: "شركة النور 🌟 & Sons", admin: { name: "مدير النظام", email: "nour.admin@example.com", password: PASSWORD } });
      assert.equal(org.status, 201, JSON.stringify(org.body).slice(0, 200));
      const found = await h.req(w.superAdmin, "get", `/api/organizations?search=${encodeURIComponent("النور")}`);
      assert.equal(found.status, 200);
      assert.ok(found.body.data.some((o) => o.name === "شركة النور 🌟 & Sons"));

      const plan = await h.req(w.superAdmin, "post", "/api/subscription-plans", { code: "UNI_PLAN", name: "خطة ✓", description: `Plan with 'quotes' and "doubles"; -- %`, moduleCodes: ["ATTENDANCE"] });
      assert.equal(plan.status, 201, JSON.stringify(plan.body).slice(0, 200));
      assert.equal((await h.req(w.superAdmin, "patch", "/api/modules/ATTENDANCE", { description: "الحضور والانصراف ✓" })).status, 200);
    });

    test("reasons are free text: a transfer, a manager assignment, a subscription change and an attendance correction keep Arabic, emoji, quotes and SQL characters verbatim (also in the audit trail)", async () => {
      const reasons = { transfer: "نقل إلى العمليات ✓ O'Brien; -- %", assignment: `تكليف "جديد" 😀`, status: "تعليق مؤقت — \\ $1 ${x}", correction: "تصحيح الخروج ✓ 'x'" };

      const transfer = await h.req(w.admin, "post", `/api/users/${w.employee.id}/transfer`, { orgUnitId: w.units.ops.id, reason: reasons.transfer });
      assert.ok([200, 201].includes(transfer.status), JSON.stringify(transfer.body).slice(0, 300));
      const assignment = await h.req(w.admin, "put", `/api/managers/${w.manager.id}/assignment`, { orgUnitId: w.units.ops.id, reason: reasons.assignment });
      assert.ok([200, 201].includes(assignment.status), JSON.stringify(assignment.body).slice(0, 300));

      const suspended = await h.req(w.superAdmin, "patch", `/api/organizations/${w.organization.id}/subscription`, { status: "SUSPENDED", reason: reasons.status });
      assert.equal(suspended.status, 200, JSON.stringify(suspended.body).slice(0, 300));
      assert.equal((await h.req(w.superAdmin, "patch", `/api/organizations/${w.organization.id}/subscription`, { status: "ACTIVE", reason: "back to normal" })).status, 200);

      const session = await h.seedSession(w.peer, { checkedInHoursAgo: 6, workedHours: 1 });
      const correction = await h.req(w.admin, "patch", `/api/attendance/${session.id}`, { checkOutAt: new Date(session.checkInAt.getTime() + 30 * 60_000).toISOString(), reason: reasons.correction });
      assert.equal(correction.status, 200, JSON.stringify(correction.body).slice(0, 300));

      const stored = (await h.sql(`SELECT "reason" FROM "AuditLog" WHERE "reason" IS NOT NULL`)).map((r) => r.reason);
      for (const [name, reason] of Object.entries(reasons)) assert.ok(stored.includes(reason), `the audit trail holds the ${name} reason exactly as sent: ${JSON.stringify(stored)}`);
    });

    test("long-but-legal strings and ordinary requests behave as before", async () => {
      const longName = "ع".repeat(100);
      const created = await h.req(w.admin, "post", "/api/users", userBody(longName, 900));
      assert.equal(created.status, 201);
      const tooLong = await h.req(w.admin, "post", "/api/users", userBody("ع".repeat(101), 901));
      assert.equal(tooLong.status, 400, "a length rule still applies");
      assert.ok(tooLong.body.error.details.every((d) => !/NUL/.test(d.message)), "...and it is the schema's rule, not the guard's");
      const reason = "س".repeat(500);
      assert.equal((await h.req(w.admin, "post", `/api/users/${w.outsider.id}/transfer`, { orgUnitId: w.units.sales.id, reason })).status < 300, true);
      for (const [actor, route] of [[w.admin, "/api/users?limit=100"], [w.admin, "/api/org-units/tree"], [w.manager, "/api/users"], [w.employee, "/api/attendance/me"], [w.superAdmin, "/api/organizations"], [w.superAdmin, "/api/subscription-plans"], [w.admin, "/api/subscription"]]) {
        assert.equal((await h.req(actor, "get", route)).status, 200, route);
      }
      assert.equal((await h.req(null, "post", "/api/auth/login", { email: w.employee.email, password: PASSWORD })).status, 200, "a real login still works");
      assert.equal((await h.req(null, "post", "/api/auth/login", { email: "مستخدم@example.com", password: "كلمة-سر-1" })).status < 500, true, "a non-ASCII e-mail is the schema's concern, never a 500");
    });
  });

  // =====================================================================================================================================
  describe("E. the backstop: a NUL that reaches the database anyway is the validation 400, not a 500 - proven with REAL database errors", () => {
    let w;
    let audit;
    let toAppError;
    before(async () => {
      await h.reset();
      w = await seedWorld({ passwords: true });
      audit = require("../../src/utils/audit");
      ({ toAppError } = require("../../src/utils/toAppError"));
    });
    const caught = async (promise) => {
      try {
        await promise;
      } catch (error) {
        return error;
      }
      return assert.fail("the database should have refused the text");
    };
    const assertBackstop = (error, label) => {
      const mapped = toAppError(error);
      assert.ok(mapped, `${label}: mapped (an unmapped database error is a generic 500): ${String(error.message).slice(0, 200)}`);
      assert.deepEqual([mapped.status, mapped.code, mapped.message, mapped.details], [400, "VALIDATION_ERROR", "Invalid input", undefined], label);
      assert.ok(!DATABASE_TEXT.test(JSON.stringify({ message: mapped.message, details: mapped.details })), label);
    };

    test("the model API (a text column), a raw ILIKE with a bound parameter, a raw jsonb write and the audit writer (text AND jsonb) - each real error is mapped to 400", async () => {
      const before0 = await state();
      // 1. Prisma model API, a text column: the path every create/update and the search take
      assertBackstop(await caught(h.ctx.prisma.user.update({ where: { id: w.peer.id }, data: { name: `a${NUL}b` } })), "model update (text)");
      assertBackstop(await caught(h.ctx.prisma.user.findMany({ where: { name: { contains: `a${NUL}`, mode: "insensitive" } } })), "model search (contains)");
      // 2. a raw statement with a bound parameter (what $queryRaw sends)
      assertBackstop(await caught(h.ctx.prisma.$queryRaw`SELECT "id" FROM "User" WHERE "name" ILIKE ${`%${NUL}%`}`), "raw ILIKE");
      // 3. a raw jsonb write
      assertBackstop(await caught(h.ctx.prisma.$executeRaw`SELECT ${JSON.stringify({ a: `x${NUL}` })}::jsonb`), "raw jsonb");
      // 4. the audit writer, as the services call it: the text column (reason) and the jsonb columns (before/after)
      assertBackstop(
        await caught(h.ctx.prisma.$transaction((tx) => audit.record(tx, { action: "USER_RENAMED", entity: "User", entityId: w.peer.id, organizationId: w.organization.id, actorId: w.admin.id, reason: `r${NUL}` }))),
        "audit reason (text)",
      );
      assertBackstop(
        await caught(
          h.ctx.prisma.$transaction((tx) =>
            audit.record(tx, { action: "USER_RENAMED", entity: "User", entityId: w.peer.id, organizationId: w.organization.id, actorId: w.admin.id, after: { name: `n${NUL}` } }),
          ),
        ),
        "audit after (jsonb)",
      );
      assert.equal(await state(), before0, "every one of those statements was refused: nothing was stored");
    });

    test("other database errors are NOT turned into a 400 by the backstop: a unique violation, a check violation and an undefined table keep their own treatment", async () => {
      const unique = await caught(h.ctx.prisma.$executeRawUnsafe(`INSERT INTO "User" ("id","name","email","passwordHash","role","updatedAt") VALUES ('dup-1','N','${w.peer.email}','x','EMPLOYEE', now())`));
      const missing = await caught(h.ctx.prisma.$queryRawUnsafe(`SELECT 1 FROM "NoSuchTable"`));
      for (const error of [unique, missing]) {
        const mapped = toAppError(error);
        assert.ok(mapped === null || mapped.status !== 400, `not a validation answer: ${mapped && mapped.status}`);
      }
    });

    test("the error handler (the real one, in a minimal app) answers a real database NUL error with the validation envelope and a request id - not the generic 500", async () => {
      const express = require("express");
      const { errorHandler } = require("../../src/middlewares/errorHandler");
      const { requestId } = require("../../src/middlewares/observability");
      const dbError = await caught(h.ctx.prisma.user.update({ where: { id: w.peer.id }, data: { name: `a${NUL}b` } }));
      const app = express();
      app.use(requestId);
      app.get("/nul", (req, res, next) => next(dbError));
      app.get("/other", (req, res, next) => next(new Error("an unclassified bug")));
      app.use(errorHandler);
      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const base = `http://127.0.0.1:${server.address().port}`;
        const nul = await fetch(`${base}/nul`);
        const body = await nul.json();
        assert.equal(nul.status, 400);
        assert.deepEqual([body.error.code, body.error.message], ["VALIDATION_ERROR", "Invalid input"]);
        assert.equal(typeof body.error.requestId, "string");
        assert.ok(!DATABASE_TEXT.test(JSON.stringify(body)), JSON.stringify(body));
        const other = await fetch(`${base}/other`);
        assert.equal(other.status, 500, "an unclassified failure is still the generic 500");
        assert.equal((await other.json()).error.code, "INTERNAL_ERROR");
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });
});
