const AppError = require("./AppError");

// THE authorization rules of the system, in one place. Routes say WHICH ROLES may call an endpoint (middlewares/authorize.js, with the
// groups below); this file says what a role may do TO WHOM and WHERE. Services call it; nothing else decides these things, and nothing in a
// request (body, query, URL) is ever believed about who the caller is or which Organization they act in.
//
//   SUPER_ADMIN  system-wide: no Organization, no unit. Creates Organizations and ADMIN accounts; manages every account.
//   ADMIN        one Organization, no unit. Manages MANAGER and EMPLOYEE accounts and the units of THAT Organization, nothing else.
//   MANAGER      one Organization, one unit. Sees the people of their unit subtree. Manages nothing.
//   EMPLOYEE     one Organization, one unit. Their own data and their own attendance.
const SUPER_ADMIN = "SUPER_ADMIN";
const ADMIN = "ADMIN";
const MANAGER = "MANAGER";
const EMPLOYEE = "EMPLOYEE";

const ADMIN_ROLES = [SUPER_ADMIN, ADMIN]; // may administer accounts and organizational resources
const MEMBER_ROLES = [MANAGER, EMPLOYEE]; // belong to a unit, and are the only ones who record attendance

// Which roles an actor may CREATE, and whose accounts an actor may CHANGE (update, deactivate, re-activate).
//   - only a SUPER_ADMIN creates or manages ADMIN accounts;
//   - nobody creates a SUPER_ADMIN through the API: the first one comes from the bootstrap (README, "SUPER_ADMIN bootstrap"), and a role
//     change to or from SUPER_ADMIN is refused below;
//   - an ADMIN manages MANAGER and EMPLOYEE accounts of their own Organization only.
const CREATABLE_ROLES = {
  [SUPER_ADMIN]: [ADMIN, MANAGER, EMPLOYEE],
  [ADMIN]: [MANAGER, EMPLOYEE],
};
const MANAGEABLE_ROLES = {
  [SUPER_ADMIN]: [SUPER_ADMIN, ADMIN, MANAGER, EMPLOYEE],
  [ADMIN]: [MANAGER, EMPLOYEE],
};

const isSuperAdmin = (actor) => actor?.role === SUPER_ADMIN;
const isAdministrator = (actor) => ADMIN_ROLES.includes(actor?.role);

// A refusal that is a DECISION of the policy (not a malformed request). `auditReason` is a stable machine-readable name of the rule: the
// service that catches it writes it to the audit trail (utils/audit.js, recordDenied) before the answer goes out.
function deny(status, code, message, auditReason) {
  const error = new AppError(status, code, message);
  error.auditReason = auditReason;
  return error;
}
const isDenial = (err) => err instanceof AppError && typeof err.auditReason === "string";

// Where an actor may read or write: a filter for Prisma `where` clauses. Everybody but a SUPER_ADMIN is confined to their own
// Organization; a non-SUPER_ADMIN without one cannot exist (the database refuses it), so it is refused here as well rather than
// matched against NULL.
function organizationScope(actor) {
  if (isSuperAdmin(actor)) return {};
  if (!actor?.organizationId) throw deny(403, "FORBIDDEN", "You are not allowed to do this", "NO_ORGANIZATION");
  return { organizationId: actor.organizationId };
}

// The Organization an operation is about, when the request may name one (`requested`: from a body or a query, never trusted).
//   SUPER_ADMIN   whatever they name (null when they name none: the caller decides whether that is acceptable)
//   everybody else  their own Organization; naming another one is refused, naming their own is harmless
function resolveOrganization(actor, requested) {
  if (isSuperAdmin(actor)) return requested ?? null;
  const own = organizationScope(actor).organizationId;
  if (requested !== undefined && requested !== null && requested !== own) {
    throw deny(403, "FORBIDDEN", "You can only act within your own organization", "CROSS_ORGANIZATION");
  }
  return own;
}

// A resource that belongs to another Organization does not exist, as far as an ADMIN is concerned: the answer is the same 404 as for
// an id that was never used, so ids of other Organizations cannot be probed.
function assertSameOrganization(actor, resourceOrganizationId, notFoundMessage) {
  if (isSuperAdmin(actor)) return;
  if (resourceOrganizationId !== organizationScope(actor).organizationId) {
    throw deny(404, "NOT_FOUND", notFoundMessage, "CROSS_ORGANIZATION");
  }
}

function assertCanCreateRole(actor, role) {
  if (!(CREATABLE_ROLES[actor.role] ?? []).includes(role)) {
    const message =
      role === SUPER_ADMIN
        ? "SUPER_ADMIN accounts cannot be created through the API"
        : role === ADMIN
          ? "Only a SUPER_ADMIN can create ADMIN accounts"
          : "You are not allowed to create this account";
    throw deny(403, "FORBIDDEN", message, role === ADMIN || role === SUPER_ADMIN ? "PRIVILEGED_ACCOUNT_CREATION" : "ROLE_NOT_CREATABLE");
  }
}

// Whether `actor` may change the account `target` ({ id, role, organizationId }) at all. Not for changes to oneself: those have their own
// rules (a user changes their own name and password, never their own role, status or placement).
function assertCanManageAccount(actor, target, notFoundMessage = "User not found") {
  assertSameOrganization(actor, target.organizationId, notFoundMessage);
  if (!(MANAGEABLE_ROLES[actor.role] ?? []).includes(target.role)) {
    throw deny(403, "FORBIDDEN", "You are not allowed to update this user", "PRIVILEGED_ACCOUNT");
  }
}

// A change of role. SUPER_ADMIN is never granted or taken away through the API; an ADMIN moves people between MANAGER and EMPLOYEE only
// (never to or from ADMIN: that would be granting or removing a privilege they do not hold the right to grant).
function assertCanChangeRole(actor, target, newRole) {
  if (newRole === target.role) return;
  if (newRole === SUPER_ADMIN || target.role === SUPER_ADMIN) {
    throw deny(403, "FORBIDDEN", "The SUPER_ADMIN role cannot be granted or removed through the API", "SUPER_ADMIN_ROLE_IMMUTABLE");
  }
  if (isSuperAdmin(actor)) return;
  if (!MEMBER_ROLES.includes(newRole) || !MEMBER_ROLES.includes(target.role)) {
    throw deny(403, "FORBIDDEN", "Only a SUPER_ADMIN can grant or remove the ADMIN role", "ROLE_ELEVATION");
  }
}

// Who may put a MANAGER into a unit, or change it (Phase 3): a SUPER_ADMIN in any Organization, an ADMIN in their own - the manager of another Organization
// does not exist for them (404) - and nobody else, and nobody for themselves (an administrator never changes their own placement; a MANAGER never reaches
// the route). A refusal is a decision of the policy: the caller audits it.
function assertCanAssignManager(actor, target) {
  if (!isAdministrator(actor)) {
    throw deny(403, "FORBIDDEN", "You are not allowed to assign managers", "NOT_AN_ADMINISTRATOR");
  }
  assertSameOrganization(actor, target.organizationId, "User not found");
  if (actor.id === target.id) {
    throw deny(400, "INVALID_OPERATION", "You cannot change your own assignment", "SELF_MODIFICATION");
  }
}

// Who may move an EMPLOYEE to another unit of their Organization (Phase 4): a SUPER_ADMIN in any Organization, an ADMIN in their own - the employee of another
// Organization does not exist for them (404) - and nobody else: a MANAGER or an EMPLOYEE never initiates or performs a transfer (the route refuses them; this is
// the same rule for a caller that gets past it). Which accounts CAN be transferred (only active EMPLOYEEs) and which units are valid are not authorization: the
// service decides them. A refusal is a decision of the policy: the caller audits it.
function assertCanTransferEmployee(actor, target) {
  if (!isAdministrator(actor)) {
    throw deny(403, "FORBIDDEN", "You are not allowed to transfer employees", "NOT_AN_ADMINISTRATOR");
  }
  assertSameOrganization(actor, target.organizationId, "User not found");
}

// Who may read an employee's TRANSFER HISTORY (Phase 4): a SUPER_ADMIN anyone's, an ADMIN their Organization's (another's does not exist for them), an EMPLOYEE their
// OWN and nobody else's. A MANAGER none, not even of the people they manage: no policy grants it, so none is assumed. `target` needs its id (and, for an
// administrator, its organizationId), so a caller who is not an administrator can be refused BEFORE anything about the target is looked up.
function assertCanReadTransfers(actor, target) {
  if (isAdministrator(actor)) {
    assertSameOrganization(actor, target.organizationId, "User not found");
    return;
  }
  if (actor?.role === EMPLOYEE && actor.id === target.id) return;
  throw new AppError(403, "FORBIDDEN", "You are not allowed to view this transfer history");
}

// Who may RECORD attendance (Phase 5): a MANAGER or an EMPLOYEE, for themselves, and nobody else - an ADMIN and a SUPER_ADMIN do not check in or out. (The route says the
// same with its roles; this is the rule for a caller that gets past it, and the one the database repeats for a new session.) Nobody records attendance for somebody else:
// the operations take the caller as the employee, there is no id to name. A refusal is a decision of the policy: the caller audits it.
function assertCanRecordAttendance(actor) {
  if (!MEMBER_ROLES.includes(actor?.role)) {
    throw deny(403, "FORBIDDEN", "Only a manager or an employee records attendance", "NOT_A_MEMBER");
  }
}

// Who may CORRECT an attendance session (Phase 5): a SUPER_ADMIN, in any Organization; an ADMIN, in their own - the session of another Organization does not exist for them
// (404, the answer for an unknown id) - and nobody else: not a MANAGER, not an EMPLOYEE, not even for their own sessions. `session` needs the Organization it was recorded in.
function assertCanCorrectAttendance(actor, session) {
  if (!isAdministrator(actor)) {
    throw deny(403, "FORBIDDEN", "You are not allowed to correct attendance", "NOT_AN_ADMINISTRATOR");
  }
  assertSameOrganization(actor, session.organizationId, "Attendance record not found");
}

module.exports = {
  SUPER_ADMIN,
  ADMIN,
  MANAGER,
  EMPLOYEE,
  ADMIN_ROLES,
  MEMBER_ROLES,
  isSuperAdmin,
  isAdministrator,
  isDenial,
  deny,
  organizationScope,
  resolveOrganization,
  assertSameOrganization,
  assertCanCreateRole,
  assertCanManageAccount,
  assertCanChangeRole,
  assertCanAssignManager,
  assertCanTransferEmployee,
  assertCanRecordAttendance,
  assertCanCorrectAttendance,
  assertCanReadTransfers,
};
