const AppError = require("./AppError");

// THE authorization rules of the system, in one place. Routes say WHICH ROLES may call an endpoint (middlewares/authorize.js, with the
// constants below); this file says what a role may do TO WHOM and WHERE. Services call it; nothing else decides these things, and nothing in a
// request (body, query, URL) is ever believed about who the caller is or which Organization they act in.
//
//   SUPER_ADMIN  a PLATFORM identity: no Organization, no unit, not an employee. Creates Organizations and their ADMIN accounts, manages those ADMIN
//                accounts, the subscription plans and the optional modules of every Organization. It has NO access to the operational data of any Organization
//                (units, employees, managers, attendance): organizationScope() refuses it, so a query can never be built for it, and an empty filter that
//                could mean "everything" does not exist.
//   ADMIN        one Organization, no unit. Everything operational in THAT Organization: MANAGER and EMPLOYEE accounts, units, assignments, transfers, all
//                attendance. Does not check in or out, and has no power over ADMIN or SUPER_ADMIN accounts.
//   MANAGER      one Organization, one unit. Checks in and out. Sees the people of the unit subtree (the other managers among them as account information
//                only), and may activate / deactivate the EMPLOYEES of that subtree - nothing else.
//   EMPLOYEE     one Organization, one unit. Checks in and out. Their own account and their own attendance.
const SUPER_ADMIN = "SUPER_ADMIN";
const ADMIN = "ADMIN";
const MANAGER = "MANAGER";
const EMPLOYEE = "EMPLOYEE";

const MEMBER_ROLES = [MANAGER, EMPLOYEE]; // belong to a unit, and are the only ones who record attendance
const ORGANIZATION_ROLES = [ADMIN, MANAGER, EMPLOYEE]; // belong to an Organization (everybody but the platform identity)

// Which roles an actor may CREATE, and whose accounts an actor may CHANGE (update, deactivate, re-activate).
//   - a SUPER_ADMIN creates and manages ADMIN accounts (and manages SUPER_ADMIN accounts: the first one comes from the bootstrap, README), and nothing
//     of the operational data: it never creates a MANAGER or an EMPLOYEE;
//   - nobody creates a SUPER_ADMIN through the API, and a role change to or from SUPER_ADMIN is refused below;
//   - an ADMIN creates and manages MANAGER and EMPLOYEE accounts of their own Organization only, never an ADMIN.
const CREATABLE_ROLES = {
  [SUPER_ADMIN]: [ADMIN],
  [ADMIN]: [MANAGER, EMPLOYEE],
};
const MANAGEABLE_ROLES = {
  [SUPER_ADMIN]: [SUPER_ADMIN, ADMIN],
  [ADMIN]: [MANAGER, EMPLOYEE],
};

// The approved rules that the Phase 2.0 report flagged as readings of the requirement text. Each is ONE constant here, so that a decision to read it
// differently changes exactly one line, and nothing else in the code has an opinion about it.
//   I1  A manager's team attendance: their own sessions, plus the sessions of the EMPLOYEES recorded in their subtree (not of other managers).
//   I2  A manager sees no voided session, their own included (an employee sees their own, an ADMIN every one of the Organization, a SUPER_ADMIN none).
//   The EMPLOYEES a manager may activate and deactivate (only those of their subtree; the rest is refused).
// I6 is NOT a constant: a manager sees the account information (id, name, email, role, isActive) of the OTHER managers of their own unit and of every unit below it, and of nobody
// else - the very scope of everything else a manager reads (utils/orgTree.js, getVisibleUnitIds), so there is no switch that could widen it.
const MANAGER_TEAM_ATTENDANCE_ROLES = [EMPLOYEE];
const MANAGER_SEES_VOIDED_ATTENDANCE = false;
const MANAGER_MANAGEABLE_ROLES = [EMPLOYEE];

const isSuperAdmin = (actor) => actor?.role === SUPER_ADMIN;
const isOrganizationAdmin = (actor) => actor?.role === ADMIN;

// A refusal that is a DECISION of the policy (not a malformed request). `auditReason` is a stable machine-readable name of the rule: the
// service that catches it writes it to the audit trail (utils/audit.js, recordDenied) before the answer goes out.
function deny(status, code, message, auditReason) {
  const error = new AppError(status, code, message);
  error.auditReason = auditReason;
  return error;
}
const isDenial = (err) => err instanceof AppError && typeof err.auditReason === "string";

// Where an actor may read or write: a filter for Prisma `where` clauses. EVERYBODY is confined to their own Organization, and the SUPER_ADMIN has none: it is
// a platform identity, so there is no scope to return - and returning an empty one (which a query reads as "everything") is exactly the mistake this
// function exists to make impossible. A caller that reaches it with a SUPER_ADMIN gets a 403, never a filter. (A non-SUPER_ADMIN without an Organization
// cannot exist - the database refuses it - and is refused here as well rather than matched against NULL.)
function organizationScope(actor) {
  if (isSuperAdmin(actor)) {
    throw deny(403, "FORBIDDEN", "You are not allowed to do this", "PLATFORM_IDENTITY");
  }
  if (!actor?.organizationId) throw deny(403, "FORBIDDEN", "You are not allowed to do this", "NO_ORGANIZATION");
  return { organizationId: actor.organizationId };
}

// The Organization an operation is about, when the request may name one (`requested`: from a body or a query, never trusted): the caller's own. Naming
// another one is refused, naming their own is harmless. A SUPER_ADMIN is refused (organizationScope): the operations that a SUPER_ADMIN may do TO an
// Organization name it in the URL and are decided by assertPlatformAdmin, not here.
function resolveOrganization(actor, requested) {
  const own = organizationScope(actor).organizationId;
  if (requested !== undefined && requested !== null && requested !== own) {
    throw deny(403, "FORBIDDEN", "You can only act within your own organization", "CROSS_ORGANIZATION");
  }
  return own;
}

// A resource that belongs to another Organization does not exist, as far as the caller is concerned: the answer is the same 404 as for an id
// that was never used, so ids of other Organizations cannot be probed. A SUPER_ADMIN is refused by organizationScope.
function assertSameOrganization(actor, resourceOrganizationId, notFoundMessage) {
  if (resourceOrganizationId !== organizationScope(actor).organizationId) {
    throw deny(404, "NOT_FOUND", notFoundMessage, "CROSS_ORGANIZATION");
  }
}

// The operations that only the platform identity does: Organizations, ADMIN accounts, subscription plans, modules and exceptions.
function assertPlatformAdmin(actor) {
  if (!isSuperAdmin(actor)) {
    throw deny(403, "FORBIDDEN", "Only a super administrator can do this", "NOT_A_PLATFORM_ADMIN");
  }
}

// The operations that only the administrator of an Organization does: units, assignments, transfers, corrections, every user of the Organization.
function assertOrganizationAdmin(actor) {
  if (!isOrganizationAdmin(actor)) {
    throw deny(403, "FORBIDDEN", "You are not allowed to do this", "NOT_AN_ORGANIZATION_ADMIN");
  }
}

function assertCanCreateRole(actor, role) {
  if (!(CREATABLE_ROLES[actor?.role] ?? []).includes(role)) {
    const message =
      role === SUPER_ADMIN
        ? "SUPER_ADMIN accounts cannot be created through the API"
        : role === ADMIN
          ? "Only a SUPER_ADMIN can create ADMIN accounts"
          : "You are not allowed to create this account";
    throw deny(403, "FORBIDDEN", message, role === ADMIN || role === SUPER_ADMIN ? "PRIVILEGED_ACCOUNT_CREATION" : "ROLE_NOT_CREATABLE");
  }
}

// Whether `actor` may change the account `target` ({ id, role, organizationId }) at all (ADMIN and SUPER_ADMIN; a MANAGER's narrow right to activate and
// deactivate an employee of their subtree has its own check in the users service, which needs the hierarchy). Not for changes to oneself: those have
// their own rules (a user changes their own name and password, never their own role, status or placement).
//   ADMIN        MANAGER and EMPLOYEE accounts of their own Organization; the account of another Organization does not exist for them (404)
//   SUPER_ADMIN  ADMIN and SUPER_ADMIN accounts, in any Organization - the platform manages the people who administer; never a MANAGER or an EMPLOYEE
function assertCanManageAccount(actor, target, notFoundMessage = "User not found") {
  if (isSuperAdmin(actor)) {
    if (!MANAGEABLE_ROLES[SUPER_ADMIN].includes(target.role)) {
      // the account of an Organization's operations is not a platform matter: to the platform it is not even there
      throw deny(404, "NOT_FOUND", notFoundMessage, "OPERATIONAL_ACCOUNT");
    }
    return;
  }
  assertSameOrganization(actor, target.organizationId, notFoundMessage);
  if (!(MANAGEABLE_ROLES[actor?.role] ?? []).includes(target.role)) {
    throw deny(403, "FORBIDDEN", "You are not allowed to update this user", "PRIVILEGED_ACCOUNT");
  }
}

// A change of role. SUPER_ADMIN is never granted or taken away through the API, and the platform never moves a person between roles (an ADMIN stays
// an ADMIN: the Organization's invariants depend on it); an ADMIN moves people between MANAGER and EMPLOYEE only (never to or from ADMIN: that would be
// granting or removing a privilege they do not hold the right to grant).
function assertCanChangeRole(actor, target, newRole) {
  if (newRole === target.role) return;
  if (newRole === SUPER_ADMIN || target.role === SUPER_ADMIN) {
    throw deny(403, "FORBIDDEN", "The SUPER_ADMIN role cannot be granted or removed through the API", "SUPER_ADMIN_ROLE_IMMUTABLE");
  }
  if (!isOrganizationAdmin(actor)) {
    throw deny(403, "FORBIDDEN", "Only an administrator of the organization can change a role", "ROLE_ELEVATION");
  }
  if (!MEMBER_ROLES.includes(newRole) || !MEMBER_ROLES.includes(target.role)) {
    throw deny(403, "FORBIDDEN", "Only a SUPER_ADMIN can grant or remove the ADMIN role", "ROLE_ELEVATION");
  }
}

// What a MANAGER may do to an account (Phase 10): activate or deactivate an EMPLOYEE of their unit subtree, by PATCH /api/users/:id with isActive as the ONLY
// field. This is the part that does not need the hierarchy: the shape of the request and the kind of account. Whether the employee is really in the
// subtree is decided by the service inside its transaction (the hierarchy can change under a request), and nobody ever does this to themselves.
function assertManagerMayChangeStatusOf(actor, target, data) {
  if (actor?.role !== MANAGER) {
    throw deny(403, "FORBIDDEN", "You are not allowed to update this user", "NOT_A_MANAGER");
  }
  assertSameOrganization(actor, target.organizationId, "User not found");
  if (actor.id === target.id) {
    throw deny(400, "INVALID_OPERATION", "You cannot change your own role, active status or unit", "SELF_MODIFICATION");
  }
  const fields = Object.keys(data);
  if (fields.length !== 1 || fields[0] !== "isActive") {
    throw deny(403, "FORBIDDEN", "A manager can only activate or deactivate an employee", "PRIVILEGE_ESCALATION");
  }
  if (!MANAGER_MANAGEABLE_ROLES.includes(target.role)) {
    throw deny(403, "FORBIDDEN", "A manager can only activate or deactivate an employee", "NOT_A_MANAGEABLE_ROLE");
  }
}

// Who may put a MANAGER into a unit, or change it: an ADMIN, in their own Organization - the manager of another Organization does not exist for them
// (404) - and nobody else, and nobody for themselves (an administrator never changes their own placement). A refusal is a decision of the policy:
// the caller audits it.
function assertCanAssignManager(actor, target) {
  assertOrganizationAdmin(actor);
  assertSameOrganization(actor, target.organizationId, "User not found");
  if (actor.id === target.id) {
    throw deny(400, "INVALID_OPERATION", "You cannot change your own assignment", "SELF_MODIFICATION");
  }
}

// Who may move an EMPLOYEE to another unit of their Organization: an ADMIN, in their own - the employee of another Organization does not exist for them
// (404) - and nobody else: a MANAGER, an EMPLOYEE or the platform identity never initiates or performs a transfer (the route refuses them; this is the same
// rule for a caller that gets past it). Which accounts CAN be transferred (only active EMPLOYEEs) and which units are valid are not authorization: the
// service decides them. A refusal is a decision of the policy: the caller audits it.
function assertCanTransferEmployee(actor, target) {
  assertOrganizationAdmin(actor);
  assertSameOrganization(actor, target.organizationId, "User not found");
}

// Who may read an employee's TRANSFER HISTORY: an ADMIN their Organization's (another's does not exist for them), an EMPLOYEE their OWN and nobody else's. A
// MANAGER none, not even of the people they manage, and the platform identity none: no policy grants it, so none is assumed. `target` needs its id (and,
// for an administrator, its organizationId), so a caller who is not an administrator can be refused BEFORE anything about the target is looked up.
function assertCanReadTransfers(actor, target) {
  if (isOrganizationAdmin(actor)) {
    assertSameOrganization(actor, target.organizationId, "User not found");
    return;
  }
  if (actor?.role === EMPLOYEE && actor.id === target.id) return;
  throw new AppError(403, "FORBIDDEN", "You are not allowed to view this transfer history");
}

// Who may RECORD attendance: a MANAGER or an EMPLOYEE, for themselves, and nobody else - an ADMIN and a SUPER_ADMIN do not check in or out. (The route says the
// same with its roles; this is the rule for a caller that gets past it, and the one the database repeats for a new session.) Nobody records attendance for somebody else:
// the operations take the caller as the employee, there is no id to name. A refusal is a decision of the policy: the caller audits it.
function assertCanRecordAttendance(actor) {
  if (!MEMBER_ROLES.includes(actor?.role)) {
    throw deny(403, "FORBIDDEN", "Only a manager or an employee records attendance", "NOT_A_MEMBER");
  }
}

// Who may CORRECT an attendance session: an ADMIN, in their own Organization - the session of another Organization does not exist for them (404, the
// answer for an unknown id) - and nobody else: not a SUPER_ADMIN, not a MANAGER, not an EMPLOYEE, not even for their own sessions. `session` needs the
// Organization it was recorded in.
function assertCanCorrectAttendance(actor, session) {
  assertOrganizationAdmin(actor);
  assertSameOrganization(actor, session.organizationId, "Attendance record not found");
}

// Who may read the attendance of OTHER people (GET /api/attendance): an ADMIN - every session of the Organization - and a MANAGER - the sessions their
// scope allows (MANAGER_TEAM_ATTENDANCE_ROLES in their subtree, and their own). Nobody else; an EMPLOYEE reads their own through GET /api/attendance/me.
function assertCanListTeamAttendance(actor) {
  if (!isOrganizationAdmin(actor) && actor?.role !== MANAGER) {
    throw deny(403, "FORBIDDEN", "You are not allowed to view attendance", "NOT_ALLOWED_TO_LIST_ATTENDANCE");
  }
}

// What an ADMIN may READ about the subscription and the modules of THEIR OWN Organization (GET /api/subscription), and nothing else: the Organization is the one of the authenticated user
// (organizationScope), never a parameter. Reading is all: the plan, the activation and the exceptions are changed by a SUPER_ADMIN only (assertPlatformAdmin). Answers the scope.
function assertCanReadOwnSubscription(actor) {
  assertOrganizationAdmin(actor);
  return organizationScope(actor);
}

// Who may see VOIDED sessions (accidental check-outs), and how far: an ADMIN every one of their Organization, an EMPLOYEE their own, a MANAGER none
// (MANAGER_SEES_VOIDED_ATTENDANCE, interpretation I2), the platform identity none. Returns "organization", "own" or null.
function voidedAttendanceVisibility(actor) {
  if (isOrganizationAdmin(actor)) return "organization";
  if (actor?.role === EMPLOYEE) return "own";
  if (actor?.role === MANAGER && MANAGER_SEES_VOIDED_ATTENDANCE) return "own";
  return null;
}

module.exports = {
  SUPER_ADMIN,
  ADMIN,
  MANAGER,
  EMPLOYEE,
  MEMBER_ROLES,
  ORGANIZATION_ROLES,
  MANAGER_TEAM_ATTENDANCE_ROLES,
  MANAGER_MANAGEABLE_ROLES,
  isSuperAdmin,
  isOrganizationAdmin,
  isDenial,
  deny,
  organizationScope,
  resolveOrganization,
  assertSameOrganization,
  assertPlatformAdmin,
  assertOrganizationAdmin,
  assertCanCreateRole,
  assertCanManageAccount,
  assertCanChangeRole,
  assertManagerMayChangeStatusOf,
  assertCanAssignManager,
  assertCanTransferEmployee,
  assertCanRecordAttendance,
  assertCanCorrectAttendance,
  assertCanReadTransfers,
  assertCanListTeamAttendance,
  assertCanReadOwnSubscription,
  voidedAttendanceVisibility,
};
