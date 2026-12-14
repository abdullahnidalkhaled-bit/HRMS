// THE CENTRAL POLICY, unit by unit (Phase 10). src/utils/permissions.js decides what a role may do TO WHOM and WHERE; the services call it and nothing else decides these things. This
// file needs NO database: it pins every function of the policy as a complete table (role x target role, role x organization), so that a change of the policy - and above all a
// silent widening of it - fails here, next to the rule it changed, before any route test has to find it.
//
// What is pinned that is new in Phase 10: the SUPER_ADMIN is a PLATFORM identity (organizationScope refuses it: there is no scope to return, so an empty filter that a query could
// read as "everything" cannot exist); an ADMIN has no power over ADMIN or SUPER_ADMIN accounts; a MANAGER's only power over another account is the activation / deactivation of an
// EMPLOYEE (with isActive as the only field); the readings I1, I2 and I6 are constants of the policy; and the exports of the old model (ADMIN_ROLES, isAdministrator) are GONE, so
// no caller can still be using "administrator" to mean "SUPER_ADMIN or ADMIN".
const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const AppError = require("../../src/utils/AppError");
const permissions = require("../../src/utils/permissions");

const { SUPER_ADMIN, ADMIN, MANAGER, EMPLOYEE } = permissions;
const ROLES = [SUPER_ADMIN, ADMIN, MANAGER, EMPLOYEE];
const ORG = "org-a";
const OTHER = "org-b";

// The callers, shaped like req.user (the role and the organization come from the database, never from the request).
const actor = {
  [SUPER_ADMIN]: { id: "sa-1", role: SUPER_ADMIN, organizationId: null, orgUnitId: null },
  [ADMIN]: { id: "ad-1", role: ADMIN, organizationId: ORG, orgUnitId: null },
  [MANAGER]: { id: "mg-1", role: MANAGER, organizationId: ORG, orgUnitId: "unit-1" },
  [EMPLOYEE]: { id: "em-1", role: EMPLOYEE, organizationId: ORG, orgUnitId: "unit-1" },
};
// Accounts that are the TARGET of an operation: always somebody else than the actor (ids differ), in the actor's organization unless said otherwise.
const target = (role, organizationId = ORG) => ({ id: `target-${role}-${organizationId}`, role, organizationId: role === SUPER_ADMIN ? null : organizationId });

// The one assertion of this file: the call throws an AppError of the policy with exactly this status, code and rule name (auditReason).
const DEFAULT_CODE = { 400: "INVALID_OPERATION", 403: "FORBIDDEN", 404: "NOT_FOUND" }; // the code the policy answers with, by status
function denied(fn, { status, code = DEFAULT_CODE[status], rule, message }, label = "") {
  let error;
  try {
    fn();
  } catch (err) {
    error = err;
  }
  assert.ok(error, `${label} must be refused, but it was allowed`);
  assert.ok(error instanceof AppError, `${label}: a refusal of the policy is an AppError (got ${error?.name}: ${error?.message})`);
  assert.equal(error.status, status, `${label}: status`);
  assert.equal(error.code, code, `${label}: code`);
  if (rule !== undefined) assert.equal(error.auditReason, rule, `${label}: the rule that refused it`);
  if (message !== undefined) assert.equal(error.message, message, `${label}: message`);
  return error;
}
const allowed = (fn, label = "") => assert.doesNotThrow(fn, `${label} must be allowed`);

describe("the model of the policy: roles, constants, and what no longer exists", () => {
  test("the four roles and their groups", () => {
    assert.deepEqual([SUPER_ADMIN, ADMIN, MANAGER, EMPLOYEE], ["SUPER_ADMIN", "ADMIN", "MANAGER", "EMPLOYEE"]);
    assert.deepEqual(permissions.MEMBER_ROLES, [MANAGER, EMPLOYEE], "only the people of a unit record attendance");
    assert.deepEqual(permissions.ORGANIZATION_ROLES, [ADMIN, MANAGER, EMPLOYEE], "everybody but the platform identity belongs to an organization");
  });

  test("the readings of the requirement text that the Phase 2.0 report flagged are ONE constant each (I6 is none: it is the subtree, below)", () => {
    assert.deepEqual(permissions.MANAGER_TEAM_ATTENDANCE_ROLES, [EMPLOYEE], "I1: a manager's team attendance is the sessions of EMPLOYEES (and their own), not of other managers");
    assert.deepEqual(permissions.MANAGER_MANAGEABLE_ROLES, [EMPLOYEE], "a manager activates and deactivates EMPLOYEES, nobody else");
    // I2 is not exported as a constant: it is what voidedAttendanceVisibility answers for a MANAGER (pinned below)
    assert.equal(permissions.voidedAttendanceVisibility(actor[MANAGER]), null, "I2: a manager sees no voided session");
  });

  test("FAIL-CLOSED REFACTOR: the exports of the old model are gone, so nobody can still mean 'SUPER_ADMIN or ADMIN' by 'administrator'", () => {
    // MANAGER_SEES_ALL_MANAGERS: a manager sees the other managers of their own unit and the units below it, and no switch can widen that (I6)
    for (const removed of ["ADMIN_ROLES", "isAdministrator", "MANAGER_SEES_ALL_MANAGERS"]) {
      assert.ok(!(removed in permissions), `${removed} must not be exported any more`);
      assert.equal(permissions[removed], undefined);
    }
  });

  test("the exported surface is exactly the policy: nothing is silently added (a new export is a new rule, and must be pinned here)", () => {
    assert.deepEqual(Object.keys(permissions).sort(), [
      "ADMIN",
      "EMPLOYEE",
      "MANAGER",
      "MANAGER_MANAGEABLE_ROLES",
      "MANAGER_TEAM_ATTENDANCE_ROLES",
      "MEMBER_ROLES",
      "ORGANIZATION_ROLES",
      "SUPER_ADMIN",
      "assertCanAssignManager",
      "assertCanChangeRole",
      "assertCanCorrectAttendance",
      "assertCanCreateRole",
      "assertCanListTeamAttendance",
      "assertCanManageAccount",
      "assertCanReadOwnSubscription",
      "assertCanReadTransfers",
      "assertCanRecordAttendance",
      "assertCanTransferEmployee",
      "assertManagerMayChangeStatusOf",
      "assertOrganizationAdmin",
      "assertPlatformAdmin",
      "assertSameOrganization",
      "deny",
      "isDenial",
      "isOrganizationAdmin",
      "isSuperAdmin",
      "organizationScope",
      "resolveOrganization",
      "voidedAttendanceVisibility",
    ]);
  });

  test("isSuperAdmin and isOrganizationAdmin are exact: no other role, no missing actor", () => {
    for (const role of ROLES) {
      assert.equal(permissions.isSuperAdmin(actor[role]), role === SUPER_ADMIN, role);
      assert.equal(permissions.isOrganizationAdmin(actor[role]), role === ADMIN, role);
    }
    for (const nobody of [undefined, null, {}, { role: "admin" }, { role: "ROOT" }]) {
      assert.equal(permissions.isSuperAdmin(nobody), false);
      assert.equal(permissions.isOrganizationAdmin(nobody), false);
    }
  });

  test("deny() builds an AppError that carries the rule's name; isDenial tells a decision of the policy from any other error", () => {
    const error = permissions.deny(403, "FORBIDDEN", "No", "SOME_RULE");
    assert.ok(error instanceof AppError);
    assert.deepEqual([error.status, error.code, error.message, error.auditReason], [403, "FORBIDDEN", "No", "SOME_RULE"]);
    assert.equal(permissions.isDenial(error), true);
    assert.equal(permissions.isDenial(new AppError(403, "FORBIDDEN", "A plain AppError is not a recorded decision")), false);
    assert.equal(permissions.isDenial(new Error("boom")), false);
    assert.equal(permissions.isDenial(undefined), false);
  });
});

describe("organizationScope: the filter of every query - and never an empty one", () => {
  test("a SUPER_ADMIN has NO scope: 403 PLATFORM_IDENTITY, never {} and never any filter that could mean 'everything'", () => {
    let returned = "nothing was returned";
    const error = denied(
      () => {
        returned = permissions.organizationScope(actor[SUPER_ADMIN]);
      },
      { status: 403, rule: "PLATFORM_IDENTITY" },
      "organizationScope(SUPER_ADMIN)",
    );
    assert.equal(returned, "nothing was returned", "it throws: no value, empty or not, ever reaches a query");
    assert.equal(error.message, "You are not allowed to do this", "and the message does not explain the rule to the caller");
  });

  test("a SUPER_ADMIN is refused even when it carries an organization id (the role decides, not the field)", () => {
    denied(() => permissions.organizationScope({ id: "sa", role: SUPER_ADMIN, organizationId: ORG }), { status: 403, rule: "PLATFORM_IDENTITY" });
  });

  test("ADMIN, MANAGER and EMPLOYEE get exactly their own organization - one key, nothing else", () => {
    for (const role of [ADMIN, MANAGER, EMPLOYEE]) {
      const scope = permissions.organizationScope(actor[role]);
      assert.deepEqual(scope, { organizationId: ORG }, role);
      assert.deepEqual(Object.keys(scope), ["organizationId"], `${role}: no other key can widen the where clause`);
    }
  });

  test("a caller without an organization (which the database does not allow for these roles) is refused 403 NO_ORGANIZATION, never matched against NULL", () => {
    for (const role of [ADMIN, MANAGER, EMPLOYEE]) {
      for (const organizationId of [null, undefined, ""]) {
        denied(() => permissions.organizationScope({ id: "x", role, organizationId }), { status: 403, rule: "NO_ORGANIZATION" }, `${role} / ${JSON.stringify(organizationId)}`);
      }
    }
    denied(() => permissions.organizationScope(undefined), { status: 403, rule: "NO_ORGANIZATION" }, "no actor");
    denied(() => permissions.organizationScope(null), { status: 403, rule: "NO_ORGANIZATION" }, "null actor");
  });
});

describe("resolveOrganization: an organization named by the request is never believed", () => {
  test("nothing named, or the caller's own: the caller's own", () => {
    for (const role of [ADMIN, MANAGER, EMPLOYEE]) {
      for (const requested of [undefined, null, ORG]) assert.equal(permissions.resolveOrganization(actor[role], requested), ORG, `${role} / ${requested}`);
    }
  });

  test("another organization: 403 CROSS_ORGANIZATION for every organization role", () => {
    for (const role of [ADMIN, MANAGER, EMPLOYEE]) {
      denied(() => permissions.resolveOrganization(actor[role], OTHER), { status: 403, rule: "CROSS_ORGANIZATION" }, role);
    }
  });

  test("a SUPER_ADMIN is refused whatever it names (the operations it MAY do name the organization in the URL and are decided by assertPlatformAdmin)", () => {
    for (const requested of [undefined, null, ORG, OTHER]) {
      denied(() => permissions.resolveOrganization(actor[SUPER_ADMIN], requested), { status: 403, rule: "PLATFORM_IDENTITY" }, String(requested));
    }
  });
});

describe("assertSameOrganization: a resource of another organization does not exist", () => {
  test("the caller's own organization: allowed", () => {
    for (const role of [ADMIN, MANAGER, EMPLOYEE]) allowed(() => permissions.assertSameOrganization(actor[role], ORG, "nope"), role);
  });

  test("another organization, or none (NULL): 404 NOT_FOUND with the CALLER'S message - the answer for an id that was never used", () => {
    for (const role of [ADMIN, MANAGER, EMPLOYEE]) {
      for (const resourceOrganizationId of [OTHER, null, undefined]) {
        denied(() => permissions.assertSameOrganization(actor[role], resourceOrganizationId, "Thing not found"), { status: 404, code: "NOT_FOUND", rule: "CROSS_ORGANIZATION", message: "Thing not found" }, `${role} / ${resourceOrganizationId}`);
      }
    }
  });

  test("a SUPER_ADMIN is refused outright (403 PLATFORM_IDENTITY), never waved through as 'it sees everything'", () => {
    for (const resourceOrganizationId of [ORG, OTHER, null]) {
      denied(() => permissions.assertSameOrganization(actor[SUPER_ADMIN], resourceOrganizationId, "nope"), { status: 403, rule: "PLATFORM_IDENTITY" }, String(resourceOrganizationId));
    }
  });
});

describe("assertPlatformAdmin and assertOrganizationAdmin: who is the platform, who administers an organization", () => {
  test("only a SUPER_ADMIN is a platform administrator", () => {
    for (const role of ROLES) {
      if (role === SUPER_ADMIN) allowed(() => permissions.assertPlatformAdmin(actor[role]), role);
      else denied(() => permissions.assertPlatformAdmin(actor[role]), { status: 403, rule: "NOT_A_PLATFORM_ADMIN" }, role);
    }
    denied(() => permissions.assertPlatformAdmin(undefined), { status: 403, rule: "NOT_A_PLATFORM_ADMIN" }, "no actor");
  });

  test("only an ADMIN administers an organization - the SUPER_ADMIN does not", () => {
    for (const role of ROLES) {
      if (role === ADMIN) allowed(() => permissions.assertOrganizationAdmin(actor[role]), role);
      else denied(() => permissions.assertOrganizationAdmin(actor[role]), { status: 403, rule: "NOT_AN_ORGANIZATION_ADMIN" }, role);
    }
    denied(() => permissions.assertOrganizationAdmin(undefined), { status: 403, rule: "NOT_AN_ORGANIZATION_ADMIN" }, "no actor");
  });
});

describe("assertCanCreateRole: who may create which kind of account (actor x role of the new account)", () => {
  const CAN_CREATE = { [SUPER_ADMIN]: [ADMIN], [ADMIN]: [MANAGER, EMPLOYEE], [MANAGER]: [], [EMPLOYEE]: [] };

  for (const actorRole of ROLES) {
    for (const newRole of ROLES) {
      const ok = CAN_CREATE[actorRole].includes(newRole);
      test(`${actorRole} creates ${newRole}: ${ok ? "allowed" : "refused"}`, () => {
        if (ok) return allowed(() => permissions.assertCanCreateRole(actor[actorRole], newRole));
        const privileged = newRole === ADMIN || newRole === SUPER_ADMIN;
        denied(() => permissions.assertCanCreateRole(actor[actorRole], newRole), { status: 403, rule: privileged ? "PRIVILEGED_ACCOUNT_CREATION" : "ROLE_NOT_CREATABLE" });
      });
    }
  }

  test("the messages say what the rule is, without naming anybody", () => {
    assert.equal(denied(() => permissions.assertCanCreateRole(actor[ADMIN], SUPER_ADMIN), { status: 403, rule: "PRIVILEGED_ACCOUNT_CREATION" }).message, "SUPER_ADMIN accounts cannot be created through the API");
    assert.equal(denied(() => permissions.assertCanCreateRole(actor[ADMIN], ADMIN), { status: 403, rule: "PRIVILEGED_ACCOUNT_CREATION" }).message, "Only a SUPER_ADMIN can create ADMIN accounts");
    assert.equal(denied(() => permissions.assertCanCreateRole(actor[SUPER_ADMIN], EMPLOYEE), { status: 403, rule: "ROLE_NOT_CREATABLE" }).message, "You are not allowed to create this account");
  });

  test("a role that does not exist, and a missing actor, are refused (never allowed by default)", () => {
    denied(() => permissions.assertCanCreateRole(actor[ADMIN], "ROOT"), { status: 403, rule: "ROLE_NOT_CREATABLE" }, "unknown role");
    denied(() => permissions.assertCanCreateRole(undefined, EMPLOYEE), { status: 403, rule: "ROLE_NOT_CREATABLE" }, "no actor");
    denied(() => permissions.assertCanCreateRole({ role: "ROOT" }, EMPLOYEE), { status: 403, rule: "ROLE_NOT_CREATABLE" }, "unknown actor role");
  });
});

describe("assertCanManageAccount: who may change which account (actor x role of the target)", () => {
  describe("SUPER_ADMIN: the people who administer - never the operational accounts", () => {
    for (const targetRole of [SUPER_ADMIN, ADMIN]) {
      test(`manages ${targetRole}, in ANY organization (or none)`, () => {
        allowed(() => permissions.assertCanManageAccount(actor[SUPER_ADMIN], target(targetRole, ORG)), `${targetRole} of ${ORG}`);
        allowed(() => permissions.assertCanManageAccount(actor[SUPER_ADMIN], target(targetRole, OTHER)), `${targetRole} of ${OTHER}`);
      });
    }
    for (const targetRole of [MANAGER, EMPLOYEE]) {
      test(`${targetRole}: the account does not exist for the platform (404 OPERATIONAL_ACCOUNT, the answer for an unknown id)`, () => {
        for (const organizationId of [ORG, OTHER]) {
          denied(() => permissions.assertCanManageAccount(actor[SUPER_ADMIN], target(targetRole, organizationId)), { status: 404, code: "NOT_FOUND", rule: "OPERATIONAL_ACCOUNT", message: "User not found" }, organizationId);
        }
      });
    }
    test("the message of the caller is used for the 404", () => {
      assert.equal(denied(() => permissions.assertCanManageAccount(actor[SUPER_ADMIN], target(EMPLOYEE), "Account not found"), { status: 404, rule: "OPERATIONAL_ACCOUNT", code: "NOT_FOUND" }).message, "Account not found");
    });
  });

  describe("ADMIN: MANAGER and EMPLOYEE accounts of its OWN organization, nothing else", () => {
    for (const targetRole of [MANAGER, EMPLOYEE]) {
      test(`${targetRole}: own organization allowed; another organization 404 CROSS_ORGANIZATION`, () => {
        allowed(() => permissions.assertCanManageAccount(actor[ADMIN], target(targetRole, ORG)));
        denied(() => permissions.assertCanManageAccount(actor[ADMIN], target(targetRole, OTHER)), { status: 404, code: "NOT_FOUND", rule: "CROSS_ORGANIZATION" });
      });
    }
    test("another ADMIN of its own organization is a privileged account: 403 PRIVILEGED_ACCOUNT (an ADMIN never manages an ADMIN)", () => {
      denied(() => permissions.assertCanManageAccount(actor[ADMIN], target(ADMIN, ORG)), { status: 403, rule: "PRIVILEGED_ACCOUNT" });
    });
    test("an ADMIN of another organization does not exist for it: 404 (the organization is checked first)", () => {
      denied(() => permissions.assertCanManageAccount(actor[ADMIN], target(ADMIN, OTHER)), { status: 404, rule: "CROSS_ORGANIZATION" });
    });
    test("a SUPER_ADMIN (no organization) does not exist for an ADMIN either: 404, never 403 'it exists but you may not'", () => {
      denied(() => permissions.assertCanManageAccount(actor[ADMIN], target(SUPER_ADMIN)), { status: 404, rule: "CROSS_ORGANIZATION" });
    });
  });

  describe("MANAGER and EMPLOYEE manage no account through this function (a manager's narrow right has its own check)", () => {
    for (const actorRole of [MANAGER, EMPLOYEE]) {
      for (const targetRole of ROLES) {
        test(`${actorRole} -> ${targetRole} of the same organization: 403 PRIVILEGED_ACCOUNT (or 404 when the target has no organization)`, () => {
          if (targetRole === SUPER_ADMIN) denied(() => permissions.assertCanManageAccount(actor[actorRole], target(targetRole)), { status: 404, rule: "CROSS_ORGANIZATION" });
          else denied(() => permissions.assertCanManageAccount(actor[actorRole], target(targetRole, ORG)), { status: 403, rule: "PRIVILEGED_ACCOUNT" });
        });
      }
      test(`${actorRole} -> another organization's account: 404 CROSS_ORGANIZATION`, () => {
        denied(() => permissions.assertCanManageAccount(actor[actorRole], target(EMPLOYEE, OTHER)), { status: 404, rule: "CROSS_ORGANIZATION" });
      });
    }
  });

  test("an unknown role of the actor is refused (never allowed by default)", () => {
    denied(() => permissions.assertCanManageAccount({ id: "x", role: "ROOT", organizationId: ORG }, target(EMPLOYEE, ORG)), { status: 403, rule: "PRIVILEGED_ACCOUNT" });
  });
});

describe("assertCanChangeRole: actor x current role x new role (the complete table)", () => {
  // Written from the rules, not from the code: no change is always fine; anything to or from SUPER_ADMIN is immutable; only an ADMIN changes roles, and only between MANAGER and EMPLOYEE.
  const expected = (actorRole, from, to) => {
    if (from === to) return "allowed";
    if (from === SUPER_ADMIN || to === SUPER_ADMIN) return "SUPER_ADMIN_ROLE_IMMUTABLE";
    if (actorRole !== ADMIN) return "ROLE_ELEVATION";
    return permissions.MEMBER_ROLES.includes(from) && permissions.MEMBER_ROLES.includes(to) ? "allowed" : "ROLE_ELEVATION";
  };

  for (const actorRole of ROLES) {
    for (const from of ROLES) {
      for (const to of ROLES) {
        const outcome = expected(actorRole, from, to);
        test(`${actorRole}: ${from} -> ${to}: ${outcome === "allowed" ? "allowed" : `refused (${outcome})`}`, () => {
          const call = () => permissions.assertCanChangeRole(actor[actorRole], target(from), to);
          if (outcome === "allowed") allowed(call);
          else denied(call, { status: 403, rule: outcome });
        });
      }
    }
  }

  test("the people the policy lets an ADMIN move are exactly the MANAGER <-> EMPLOYEE pair", () => {
    const moves = [];
    for (const from of ROLES) for (const to of ROLES) if (from !== to && expected(ADMIN, from, to) === "allowed") moves.push(`${from}->${to}`);
    assert.deepEqual(moves, ["MANAGER->EMPLOYEE", "EMPLOYEE->MANAGER"]);
  });
});

describe("assertManagerMayChangeStatusOf: the ONE thing a manager may do to somebody else", () => {
  const manager = actor[MANAGER];
  const status = (isActive) => ({ isActive });

  test("an EMPLOYEE of the manager's organization, with isActive as the only field: allowed (both directions)", () => {
    allowed(() => permissions.assertManagerMayChangeStatusOf(manager, target(EMPLOYEE), status(false)), "deactivate");
    allowed(() => permissions.assertManagerMayChangeStatusOf(manager, target(EMPLOYEE), status(true)), "activate");
  });

  test("only a MANAGER: every other role is refused first (403 NOT_A_MANAGER), even before the organization is looked at", () => {
    for (const role of [SUPER_ADMIN, ADMIN, EMPLOYEE]) {
      denied(() => permissions.assertManagerMayChangeStatusOf(actor[role], target(EMPLOYEE), status(false)), { status: 403, rule: "NOT_A_MANAGER" }, role);
      denied(() => permissions.assertManagerMayChangeStatusOf(actor[role], target(EMPLOYEE, OTHER), status(false)), { status: 403, rule: "NOT_A_MANAGER" }, `${role} / other organization`);
    }
    denied(() => permissions.assertManagerMayChangeStatusOf(undefined, target(EMPLOYEE), status(false)), { status: 403, rule: "NOT_A_MANAGER" }, "no actor");
  });

  test("another organization: 404 CROSS_ORGANIZATION - the answer for an unknown id (decided before anything else about the request)", () => {
    denied(() => permissions.assertManagerMayChangeStatusOf(manager, target(EMPLOYEE, OTHER), status(false)), { status: 404, code: "NOT_FOUND", rule: "CROSS_ORGANIZATION" });
    denied(() => permissions.assertManagerMayChangeStatusOf(manager, target(EMPLOYEE, OTHER), { name: "x" }), { status: 404, rule: "CROSS_ORGANIZATION" }, "even with a body that would be refused anyway");
    denied(() => permissions.assertManagerMayChangeStatusOf(manager, target(SUPER_ADMIN), status(false)), { status: 404, rule: "CROSS_ORGANIZATION" }, "a SUPER_ADMIN has no organization: it does not exist for a manager");
  });

  test("themselves: 400 INVALID_OPERATION SELF_MODIFICATION - a manager never changes their own status", () => {
    denied(() => permissions.assertManagerMayChangeStatusOf(manager, { id: manager.id, role: MANAGER, organizationId: ORG }, status(false)), { status: 400, code: "INVALID_OPERATION", rule: "SELF_MODIFICATION" });
    denied(() => permissions.assertManagerMayChangeStatusOf(manager, { id: manager.id, role: MANAGER, organizationId: ORG }, status(true)), { status: 400, code: "INVALID_OPERATION", rule: "SELF_MODIFICATION" });
  });

  test("anything but isActive alone is PRIVILEGE_ESCALATION: an empty body, an extra field, another field, every field that could move or promote somebody", () => {
    const bodies = [
      {},
      { name: "New Name" },
      { isActive: false, name: "New Name" },
      { isActive: false, role: ADMIN },
      { isActive: false, orgUnitId: "unit-9" },
      { isActive: false, email: "x@example.com" },
      { isActive: false, password: "Passw0rd-1" },
      { role: MANAGER },
      { orgUnitId: "unit-9" },
      { organizationId: OTHER },
      { isActive: false, organizationId: OTHER },
    ];
    for (const body of bodies) {
      denied(() => permissions.assertManagerMayChangeStatusOf(manager, target(EMPLOYEE), body), { status: 403, rule: "PRIVILEGE_ESCALATION" }, JSON.stringify(body));
    }
  });

  test("an account that is not an EMPLOYEE is refused (403 NOT_A_MANAGEABLE_ROLE): another manager, an ADMIN", () => {
    for (const role of [MANAGER, ADMIN]) {
      denied(() => permissions.assertManagerMayChangeStatusOf(manager, target(role), status(false)), { status: 403, rule: "NOT_A_MANAGEABLE_ROLE" }, role);
    }
  });

  test("the order of the decision is fixed: organization, then self, then the shape of the request, then the kind of account", () => {
    const self = { id: manager.id, role: MANAGER, organizationId: ORG };
    // self + a bad body: the self rule answers (400), not the escalation rule
    denied(() => permissions.assertManagerMayChangeStatusOf(manager, self, { name: "x" }), { status: 400, rule: "SELF_MODIFICATION" });
    // a bad body + a non-employee: the body rule answers
    denied(() => permissions.assertManagerMayChangeStatusOf(manager, target(MANAGER), { name: "x" }), { status: 403, rule: "PRIVILEGE_ESCALATION" });
    // another organization + everything else wrong: the organization answers
    denied(() => permissions.assertManagerMayChangeStatusOf(manager, { id: manager.id, role: ADMIN, organizationId: OTHER }, { name: "x" }), { status: 404, rule: "CROSS_ORGANIZATION" });
  });
});

describe("assertCanAssignManager and assertCanTransferEmployee: an ADMIN, in its own organization, never for itself", () => {
  test("assertCanAssignManager: an ADMIN, for somebody else of its organization", () => {
    allowed(() => permissions.assertCanAssignManager(actor[ADMIN], target(MANAGER)));
  });
  test("assertCanAssignManager: SUPER_ADMIN, MANAGER and EMPLOYEE are refused 403 NOT_AN_ORGANIZATION_ADMIN - the role is decided before the organization", () => {
    for (const role of [SUPER_ADMIN, MANAGER, EMPLOYEE]) {
      denied(() => permissions.assertCanAssignManager(actor[role], target(MANAGER)), { status: 403, rule: "NOT_AN_ORGANIZATION_ADMIN" }, role);
      denied(() => permissions.assertCanAssignManager(actor[role], target(MANAGER, OTHER)), { status: 403, rule: "NOT_AN_ORGANIZATION_ADMIN" }, `${role} / other organization`);
    }
  });
  test("assertCanAssignManager: another organization's manager does not exist for the ADMIN (404), and an ADMIN never changes their own assignment (400)", () => {
    denied(() => permissions.assertCanAssignManager(actor[ADMIN], target(MANAGER, OTHER)), { status: 404, code: "NOT_FOUND", rule: "CROSS_ORGANIZATION", message: "User not found" });
    denied(() => permissions.assertCanAssignManager(actor[ADMIN], { id: actor[ADMIN].id, role: ADMIN, organizationId: ORG }), { status: 400, code: "INVALID_OPERATION", rule: "SELF_MODIFICATION" });
  });

  test("assertCanTransferEmployee: an ADMIN, for an employee of its organization", () => {
    allowed(() => permissions.assertCanTransferEmployee(actor[ADMIN], target(EMPLOYEE)));
  });
  test("assertCanTransferEmployee: nobody else - not the platform identity, not a manager, not the employee themselves", () => {
    for (const role of [SUPER_ADMIN, MANAGER, EMPLOYEE]) {
      denied(() => permissions.assertCanTransferEmployee(actor[role], target(EMPLOYEE)), { status: 403, rule: "NOT_AN_ORGANIZATION_ADMIN" }, role);
    }
    denied(() => permissions.assertCanTransferEmployee(actor[EMPLOYEE], { id: actor[EMPLOYEE].id, role: EMPLOYEE, organizationId: ORG }), { status: 403, rule: "NOT_AN_ORGANIZATION_ADMIN" }, "an employee's own transfer");
  });
  test("assertCanTransferEmployee: an employee of another organization does not exist for the ADMIN (404)", () => {
    denied(() => permissions.assertCanTransferEmployee(actor[ADMIN], target(EMPLOYEE, OTHER)), { status: 404, rule: "CROSS_ORGANIZATION" });
  });
});

describe("assertCanReadTransfers: an ADMIN's organization, an EMPLOYEE's own history, nobody else's", () => {
  test("an ADMIN reads the history of an employee of its organization; another organization's does not exist for it (404)", () => {
    allowed(() => permissions.assertCanReadTransfers(actor[ADMIN], target(EMPLOYEE)));
    denied(() => permissions.assertCanReadTransfers(actor[ADMIN], target(EMPLOYEE, OTHER)), { status: 404, code: "NOT_FOUND", rule: "CROSS_ORGANIZATION" });
  });
  test("an EMPLOYEE reads their OWN history and nobody else's", () => {
    allowed(() => permissions.assertCanReadTransfers(actor[EMPLOYEE], { id: actor[EMPLOYEE].id }));
    denied(() => permissions.assertCanReadTransfers(actor[EMPLOYEE], target(EMPLOYEE)), { status: 403 }, "a colleague");
  });
  test("a MANAGER reads none - not even their own, not even of the people they manage; the platform identity none", () => {
    denied(() => permissions.assertCanReadTransfers(actor[MANAGER], { id: actor[MANAGER].id, role: MANAGER, organizationId: ORG }), { status: 403 }, "manager, own");
    denied(() => permissions.assertCanReadTransfers(actor[MANAGER], target(EMPLOYEE)), { status: 403 }, "manager, an employee");
    denied(() => permissions.assertCanReadTransfers(actor[SUPER_ADMIN], target(EMPLOYEE)), { status: 403 }, "SUPER_ADMIN");
    denied(() => permissions.assertCanReadTransfers(undefined, target(EMPLOYEE)), { status: 403 }, "no actor");
  });
  test("this refusal is NOT a recorded decision (no auditReason): it is the plain 403 of the route's own rule", () => {
    const error = denied(() => permissions.assertCanReadTransfers(actor[MANAGER], target(EMPLOYEE)), { status: 403 });
    assert.equal(permissions.isDenial(error), false);
  });
});

describe("attendance: who records it, who corrects it, who lists whose, who sees what was voided", () => {
  test("assertCanRecordAttendance: a MANAGER or an EMPLOYEE, for themselves; an ADMIN and the platform identity never", () => {
    for (const role of ROLES) {
      if (permissions.MEMBER_ROLES.includes(role)) allowed(() => permissions.assertCanRecordAttendance(actor[role]), role);
      else denied(() => permissions.assertCanRecordAttendance(actor[role]), { status: 403, rule: "NOT_A_MEMBER" }, role);
    }
    denied(() => permissions.assertCanRecordAttendance(undefined), { status: 403, rule: "NOT_A_MEMBER" }, "no actor");
  });

  test("assertCanCorrectAttendance: an ADMIN, in its own organization (another's session does not exist for it: 404 with the attendance message)", () => {
    allowed(() => permissions.assertCanCorrectAttendance(actor[ADMIN], { organizationId: ORG }));
    denied(() => permissions.assertCanCorrectAttendance(actor[ADMIN], { organizationId: OTHER }), { status: 404, code: "NOT_FOUND", rule: "CROSS_ORGANIZATION", message: "Attendance record not found" });
  });
  test("assertCanCorrectAttendance: not the platform identity, not a manager, not an employee - not even for their own session", () => {
    for (const role of [SUPER_ADMIN, MANAGER, EMPLOYEE]) {
      denied(() => permissions.assertCanCorrectAttendance(actor[role], { organizationId: ORG, userId: actor[role].id }), { status: 403, rule: "NOT_AN_ORGANIZATION_ADMIN" }, role);
    }
  });

  test("assertCanReadOwnSubscription: only an ADMIN, and it answers THEIR OWN organization scope (never a parameter); the platform identity, a manager and an employee are refused", () => {
    assert.deepEqual({ ...permissions.assertCanReadOwnSubscription(actor[ADMIN]) }, { organizationId: actor[ADMIN].organizationId });
    for (const role of [SUPER_ADMIN, MANAGER, EMPLOYEE]) {
      denied(() => permissions.assertCanReadOwnSubscription(actor[role]), { status: 403, rule: 'NOT_AN_ORGANIZATION_ADMIN' }, role);
    }
  });

  test("assertCanListTeamAttendance: an ADMIN and a MANAGER; an EMPLOYEE reads their own through /me, the platform identity reads none", () => {
    for (const role of ROLES) {
      if (role === ADMIN || role === MANAGER) allowed(() => permissions.assertCanListTeamAttendance(actor[role]), role);
      else denied(() => permissions.assertCanListTeamAttendance(actor[role]), { status: 403, rule: "NOT_ALLOWED_TO_LIST_ATTENDANCE" }, role);
    }
    denied(() => permissions.assertCanListTeamAttendance(undefined), { status: 403, rule: "NOT_ALLOWED_TO_LIST_ATTENDANCE" }, "no actor");
  });

  test("voidedAttendanceVisibility: ADMIN 'organization', EMPLOYEE 'own', MANAGER none (I2), SUPER_ADMIN none", () => {
    assert.equal(permissions.voidedAttendanceVisibility(actor[ADMIN]), "organization");
    assert.equal(permissions.voidedAttendanceVisibility(actor[EMPLOYEE]), "own");
    assert.equal(permissions.voidedAttendanceVisibility(actor[MANAGER]), null);
    assert.equal(permissions.voidedAttendanceVisibility(actor[SUPER_ADMIN]), null);
    for (const nobody of [undefined, null, {}, { role: "ROOT" }]) assert.equal(permissions.voidedAttendanceVisibility(nobody), null);
  });
});

describe("every refusal of the policy is a recorded DECISION with a stable rule name, and never explains itself to a stranger", () => {
  test("the rule names are upper-case identifiers (they go to the audit trail as 'reason', never a sentence and never the request)", () => {
    const calls = [
      () => permissions.organizationScope(actor[SUPER_ADMIN]),
      () => permissions.organizationScope({ role: ADMIN }),
      () => permissions.resolveOrganization(actor[ADMIN], OTHER),
      () => permissions.assertSameOrganization(actor[ADMIN], OTHER, "x"),
      () => permissions.assertPlatformAdmin(actor[ADMIN]),
      () => permissions.assertOrganizationAdmin(actor[MANAGER]),
      () => permissions.assertCanCreateRole(actor[ADMIN], ADMIN),
      () => permissions.assertCanCreateRole(actor[SUPER_ADMIN], EMPLOYEE),
      () => permissions.assertCanManageAccount(actor[SUPER_ADMIN], target(EMPLOYEE)),
      () => permissions.assertCanManageAccount(actor[ADMIN], target(ADMIN)),
      () => permissions.assertCanChangeRole(actor[ADMIN], target(MANAGER), ADMIN),
      () => permissions.assertCanChangeRole(actor[ADMIN], target(MANAGER), SUPER_ADMIN),
      () => permissions.assertManagerMayChangeStatusOf(actor[EMPLOYEE], target(EMPLOYEE), { isActive: false }),
      () => permissions.assertManagerMayChangeStatusOf(actor[MANAGER], target(MANAGER), { isActive: false }),
      () => permissions.assertCanAssignManager(actor[MANAGER], target(MANAGER)),
      () => permissions.assertCanTransferEmployee(actor[MANAGER], target(EMPLOYEE)),
      () => permissions.assertCanRecordAttendance(actor[ADMIN]),
      () => permissions.assertCanCorrectAttendance(actor[MANAGER], { organizationId: ORG }),
      () => permissions.assertCanListTeamAttendance(actor[EMPLOYEE]),
    ];
    for (const call of calls) {
      let error;
      try {
        call();
      } catch (err) {
        error = err;
      }
      assert.ok(error, `${call} must refuse`);
      assert.equal(permissions.isDenial(error), true, `${call}: a decision of the policy`);
      assert.match(error.auditReason, /^[A-Z][A-Z_]+$/, `${call}: the rule's name`);
      assert.ok([400, 403, 404].includes(error.status), `${call}: a client error, never a 500 (${error.status})`);
      // the message is for the caller: it must not leak ids, organizations or roles of somebody else
      assert.doesNotMatch(error.message, /org-[ab]|target-|sa-1|ad-1|mg-1|em-1|unit-\d/, `${call}: the message names nobody (${error.message})`);
    }
  });
});
