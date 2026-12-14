const prisma = require("../../config/db");
const AppError = require("../../utils/AppError");
const audit = require("../../utils/audit");
const { hashPassword, verifyPassword } = require("../../utils/password");
const { getSubtreeIds, getVisibleUnitIds } = require("../../utils/orgTree");
const permissions = require("../../utils/permissions");
const { loadOrgUnit, unitForAccount, assertUnitActive } = require("../../utils/orgUnitAccess");
const managerAssignments = require("../../utils/managerAssignments");
const employeeTransfers = require("../../utils/employeeTransfers");
const { toPrisma, buildMeta } = require("../../utils/pagination");
const { HIERARCHY_LOCK } = require("../org-units/org-units.service"); // the lock every change of the hierarchy takes (exclusive); a manager's status change takes it SHARED

// passwordHash is never selected unless explicitly needed.
const USER_SELECT = {
  id: true,
  name: true,
  email: true,
  role: true,
  isActive: true,
  orgUnitId: true,
  mustChangePassword: true,
  createdAt: true,
  updatedAt: true,
};
// What the SERVICE needs to read: the Organization as well. It is not part of an answer, except to a SUPER_ADMIN (publicUser).
const INTERNAL_SELECT = { ...USER_SELECT, organizationId: true };

// A SUPER_ADMIN manages the ADMIN accounts of every Organization, so their answers say which one an account belongs to. To everybody else the API keeps
// hiding it, as it did before Phase 2: an ADMIN's own Organization is already known to them, and nobody else's is their business.
function publicUser(actor, user) {
  if (!user) return user;
  const { organizationId, ...visible } = user;
  return permissions.isSuperAdmin(actor) ? { ...visible, organizationId } : visible;
}

// What a MANAGER sees of ANOTHER manager of the Organization - in their own unit subtree or not (decision I6): the account information, nothing about
// where that manager works - not their unit, not their attendance, not when the account was made.
const limitedView = ({ id, name, email, role, isActive }) => ({ id, name, email, role, isActive });

// ADMIN and SUPER_ADMIN: the identities that administer accounts (a SUPER_ADMIN the ADMIN accounts, an ADMIN the MANAGER and EMPLOYEE accounts of their Organization).
const isAccountAdministrator = (actor) => permissions.isSuperAdmin(actor) || permissions.isOrganizationAdmin(actor);

// The fields only an administrator (SUPER_ADMIN, ADMIN) may change; everybody else changes their own name and password.
const ADMIN_ONLY_FIELDS = ["email", "role", "isActive", "orgUnitId"];
// Nobody changes these about THEMSELVES, whoever they are: a role, a status or a placement is granted or taken by someone else.
const SELF_LOCKED_FIELDS = ["role", "isActive", "orgUnitId"];

// ---- refusals of the policy are audited -----------------------------------------------------------------------
// A decision of utils/permissions.js (the error carries `auditReason`) goes to the audit trail before it is answered (utils/audit.js, guarded).
const audited = audit.guarded;

// ---- the last administrator of an Organization, the last SUPER_ADMIN of the system (SEC-6) --------------------
// "Is there another active admin?" followed by "remove this one" is a check-then-act: two admins deactivating each
// other at the same moment would both see the other one as "another admin" and both succeed, leaving none. Every
// change that can remove an administrator (role change, deactivation) takes ONE transaction-scoped advisory lock
// first, then re-reads the world through the transaction: the second request sees what the first one did. One lock for
// both kinds of administrator: these changes are rare, and one lock cannot be taken in two orders. PostgreSQL enforces
// both rules too (migration last_privileged_account_protection), whoever writes; this is the clear answer, and it is what
// keeps two requests from reaching that last line at all.
const ADMIN_LOCK = 71_540_203;

const lockAdmins = (tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock(${ADMIN_LOCK})`;

const removesActiveAdmin = (target, data) =>
  target.role === permissions.ADMIN &&
  target.isActive &&
  ((data.role !== undefined && data.role !== permissions.ADMIN) || data.isActive === false);

const removesActiveSuperAdmin = (target, data) =>
  target.role === permissions.SUPER_ADMIN && target.isActive && ((data.role !== undefined && data.role !== permissions.SUPER_ADMIN) || data.isActive === false);

// The administrator who sends the request may have been deactivated, or lost their role, while it was waiting for the lock. Only a
// SUPER_ADMIN removes an administrator (utils/permissions.js), so that is what must still be true.
async function assertActorStillSuperAdmin(tx, actorId) {
  const actor = await tx.user.findUnique({ where: { id: actorId }, select: { role: true, isActive: true } });
  if (!actor || !actor.isActive || actor.role !== permissions.SUPER_ADMIN) {
    throw new AppError(401, "UNAUTHENTICATED", "Invalid or expired token");
  }
}

async function assertAnotherActiveAdmin(tx, actorId, target) {
  await assertActorStillSuperAdmin(tx, actorId);
  const others = await tx.user.count({
    where: { role: permissions.ADMIN, isActive: true, organizationId: target.organizationId, id: { not: target.id } },
  });
  if (others === 0) {
    throw new AppError(409, "LAST_ADMIN", "At least one active administrator must remain");
  }
}

async function assertAnotherActiveSuperAdmin(tx, actorId, target) {
  await assertActorStillSuperAdmin(tx, actorId);
  const others = await tx.user.count({ where: { role: permissions.SUPER_ADMIN, isActive: true, id: { not: target.id } } });
  if (others === 0) {
    throw new AppError(409, "LAST_SUPER_ADMIN", "At least one active super administrator must remain");
  }
}

// loadOrgUnit, unitForAccount and assertUnitActive: utils/orgUnitAccess.js (shared with the manager assignment of Phase 3).

// The role / organization / unit rule of the approved model: a SUPER_ADMIN and an ADMIN have no unit; an ACTIVE MANAGER or EMPLOYEE has
// one. An inactive legacy account without a unit may stay as it is, but it cannot be re-activated without one. PostgreSQL enforces the
// same rule (CHECK "User_role_organization_unit_check"); this answers with a clear 400 instead of a database error. The existing
// code INVALID_ORG_UNIT is reused on purpose: clients already show it on the unit field.
function assertUnitRules({ role, isActive, orgUnitId }) {
  if (role === permissions.SUPER_ADMIN && orgUnitId) {
    throw new AppError(400, "INVALID_ORG_UNIT", "A SUPER_ADMIN does not belong to an organizational unit");
  }
  if (role === permissions.ADMIN && orgUnitId) {
    throw new AppError(400, "INVALID_ORG_UNIT", "An ADMIN does not belong to an organizational unit");
  }
  if (permissions.MEMBER_ROLES.includes(role) && isActive && !orgUnitId) {
    throw new AppError(400, "INVALID_ORG_UNIT", "An active MANAGER or EMPLOYEE must belong to an organizational unit");
  }
}

// What a change would make of the user: the current values, overridden by the fields of the change.
function resultingState(target, update) {
  return {
    role: update.role ?? target.role,
    isActive: update.isActive ?? target.isActive,
    orgUnitId: "orgUnitId" in update ? update.orgUnitId : target.orgUnitId,
  };
}

// WHO may read ONE account, and HOW MUCH of it ("full" or "limited"). Anyone sees themselves. A SUPER_ADMIN sees the accounts it manages (ADMIN, SUPER_ADMIN): an
// operational account - a MANAGER, an EMPLOYEE - does not exist for the platform identity (404). An ADMIN sees everyone in their Organization. A MANAGER sees the
// people of their unit subtree, and the account information of every other MANAGER of the Organization (I6: "limited"). An EMPLOYEE sees only themselves. A user of
// ANOTHER Organization does not exist for anybody (404, the answer for an unknown id: ids cannot be probed); a user of the caller's own Organization that they may not
// see is a 403, as it was in Phase 1.
async function assertCanView(actor, target) {
  if (actor.id === target.id) return "full";
  if (permissions.isSuperAdmin(actor)) {
    permissions.assertCanManageAccount(actor, target); // 404 for an operational account
    return "full";
  }
  permissions.assertSameOrganization(actor, target.organizationId, "User not found");
  if (actor.role === permissions.ADMIN) return "full";
  if (actor.role === permissions.MANAGER) {
    // I6: ANOTHER manager - of the caller's own subtree or of any other branch - is the account information and nothing more (id, name, email, role, isActive): not their unit, not
    // when the account was made, not whether it must change its password. The people of the subtree who are not managers are shown in full.
    if (target.role === permissions.MANAGER) {
      if (permissions.MANAGER_SEES_ALL_MANAGERS) return "limited";
    } else if (target.orgUnitId && (await getVisibleUnitIds(actor)).includes(target.orgUnitId)) {
      return "full";
    }
  }
  throw new AppError(403, "FORBIDDEN", "You are not allowed to view this user");
}

async function createUser(actor, data) {
  const denied = { action: "USER_CREATE_DENIED", entityId: actor.id }; // the account does not exist yet: the entity is the caller

  const { unit, organizationId } = await audited(actor, denied, async () => {
    permissions.assertCanCreateRole(actor, data.role);
    if (permissions.isSuperAdmin(actor)) {
      // The platform creates ADMIN accounts (assertCanCreateRole: nothing else), for an Organization it NAMES - there is no Organization to infer, and the one
      // named is only believed after it is found to exist (in the transaction below). An ADMIN has no unit: a unit given is refused by assertUnitRules.
      if (!data.organizationId) throw new AppError(400, "INVALID_ORGANIZATION", "organizationId is required to create an ADMIN");
      return { unit: null, organizationId: data.organizationId };
    }
    // The Organization of everybody else is their own: the one named in the body, if any, must be it (never believed).
    const requested = permissions.resolveOrganization(actor, data.organizationId);
    const loaded = await loadOrgUnit(data.orgUnitId);
    // a unit of another Organization than the caller's is refused
    return { unit: unitForAccount(actor, loaded, requested), organizationId: requested };
  });
  assertUnitRules({ role: data.role, isActive: true, orgUnitId: unit ? unit.id : (data.orgUnitId ?? null) });

  // The account belongs to the Organization of its unit; an ADMIN, who has no unit, to the one the SUPER_ADMIN named.
  const accountOrganizationId = unit ? unit.organizationId : organizationId;
  if (!accountOrganizationId) {
    throw new AppError(400, "INVALID_ORGANIZATION", "organizationId is required to create an ADMIN");
  }

  const { password, organizationId: _named, ...rest } = data;
  const passwordHash = await hashPassword(password); // slow: done BEFORE the transaction is opened

  // duplicate email -> Prisma P2002 -> 409 in errorHandler
  return prisma.$transaction(async (tx) => {
    if (!unit) {
      const exists = await tx.organization.findUnique({ where: { id: accountOrganizationId }, select: { id: true } });
      if (!exists) throw new AppError(400, "INVALID_ORGANIZATION", "Organization does not exist");
    }
    if (unit) await assertUnitActive(tx, unit.id); // the early check above read a snapshot; this one is made under the unit's lock
    // A new MANAGER is a manager assignment: PostgreSQL records it (initial assignment) in the statement below; the transaction says who did it.
    if (data.role === permissions.MANAGER) await managerAssignments.setAssignmentContext(tx, actor.id, null);
    // A new EMPLOYEE is an initial placement in a unit (Phase 4): the same, for the employee unit history.
    if (data.role === permissions.EMPLOYEE) await employeeTransfers.setTransferContext(tx, actor.id, null);
    const user = await tx.user.create({
      data: {
        ...rest,
        organizationId: accountOrganizationId,
        passwordHash,
        // An administrator's password was chosen by someone else: its owner replaces it at the first login.
        mustChangePassword: data.role === permissions.ADMIN,
      },
      select: INTERNAL_SELECT,
    });
    await audit.record(tx, {
      action: "USER_CREATED",
      entity: "User",
      entityId: user.id,
      organizationId: user.organizationId,
      subjectUserId: user.id,
      after: user,
    });
    if (user.role === permissions.MANAGER) await managerAssignments.auditNewAssignment(tx, user.id, null);
    if (user.role === permissions.EMPLOYEE) await employeeTransfers.auditNewTransfer(tx, user.id, null);
    return publicUser(actor, user);
  });
}

// SUPER_ADMIN: the ADMIN accounts (every Organization, or the one they narrow it to): never an operational account, so the filter on the role is not theirs to
// remove. ADMIN: everyone in their Organization. MANAGER: themselves, the people of their unit subtree and - for each other MANAGER of the Organization - the
// account information only (I6). EMPLOYEE: refused (the route says the same). Everybody but the platform identity is confined to their own Organization.
async function listUsers(actor, query) {
  if (![permissions.SUPER_ADMIN, permissions.ADMIN, permissions.MANAGER].includes(actor?.role)) {
    throw new AppError(403, "FORBIDDEN", "You are not allowed to do this");
  }
  const conditions = [];
  let visible = null; // a MANAGER's own subtree: the people in it are shown in full - other managers excepted (I6: they are always the limited view)

  if (permissions.isSuperAdmin(actor)) {
    conditions.push({ role: permissions.ADMIN });
    if (query.organizationId) conditions.push({ organizationId: query.organizationId });
  } else {
    conditions.push({ organizationId: permissions.resolveOrganization(actor, query.organizationId) });
  }

  if (actor.role === permissions.MANAGER) {
    visible = await getVisibleUnitIds(actor);
    conditions.push({
      OR: [{ id: actor.id }, { orgUnitId: { in: visible } }, ...(permissions.MANAGER_SEES_ALL_MANAGERS ? [{ role: permissions.MANAGER }] : [])],
    });
    // The other managers are in the list, so a filter by unit must not become a way to learn which unit they work in.
    if (query.orgUnitId && !visible.includes(query.orgUnitId)) conditions.push({ id: { in: [] } });
  }
  if (query.orgUnitId) conditions.push({ orgUnitId: query.orgUnitId });
  if (query.role) conditions.push({ role: query.role });
  if (query.isActive !== undefined)
    conditions.push({ isActive: query.isActive });
  if (query.search) {
    conditions.push({
      OR: [
        { name: { contains: query.search, mode: "insensitive" } },
        { email: { contains: query.search, mode: "insensitive" } },
      ],
    });
  }

  // The page and its total do not need to come from one snapshot: two independent reads, in parallel.
  const where = { AND: conditions };
  const [data, total] = await Promise.all([
    prisma.user.findMany({
      where,
      select: INTERNAL_SELECT,
      orderBy: { createdAt: "desc" },
      ...toPrisma(query),
    }),
    prisma.user.count({ where }),
  ]);

  const inSubtree = (user) => user.id === actor.id || (user.orgUnitId !== null && visible.includes(user.orgUnitId));
  const isOtherManager = (user) => user.id !== actor.id && user.role === permissions.MANAGER; // I6: the limited view, in the subtree or not
  return {
    data: data.map((user) => (visible && (isOtherManager(user) || !inSubtree(user)) ? limitedView(user) : publicUser(actor, user))),
    meta: buildMeta(query, total),
  };
}

async function getUser(actor, id) {
  const user = await prisma.user.findUnique({
    where: { id },
    select: INTERNAL_SELECT,
  });
  if (!user) throw new AppError(404, "NOT_FOUND", "User not found");
  const view = await assertCanView(actor, user);
  return view === "limited" ? limitedView(user) : publicUser(actor, user);
}

// Every distinct sensitive thing a change does gets its own audit row (all written in the transaction of the change).
function auditActions(target, update, isSelf) {
  const actions = [];
  if (update.name !== undefined && update.name !== target.name) actions.push("USER_RENAMED");
  if (update.email !== undefined && update.email !== target.email) actions.push("USER_EMAIL_CHANGED");
  if (update.role !== undefined && update.role !== target.role) actions.push("USER_ROLE_CHANGED");
  if (update.isActive !== undefined && update.isActive !== target.isActive) {
    actions.push(update.isActive ? "USER_ACTIVATED" : "USER_DEACTIVATED");
  }
  if (update.orgUnitId !== undefined && update.orgUnitId !== target.orgUnitId) actions.push("USER_ORG_UNIT_CHANGED");
  if (update.passwordHash !== undefined) actions.push(isSelf ? "USER_PASSWORD_CHANGED" : "USER_PASSWORD_RESET_BY_ADMIN");
  return actions;
}

// WHO MAY CHANGE WHAT, about one account: a pure decision, taken on the row as it is NOW (it is taken twice - before the slow work,
// and again inside the transaction on the row it re-reads - so a role changed in between cannot be used against the rule).
function authorizeUpdate(actor, target, data, isSelf) {
  if (!isSelf) {
    if (!isAccountAdministrator(actor)) {
      throw permissions.deny(403, "FORBIDDEN", "You are not allowed to update this user", "NOT_AN_ADMINISTRATOR");
    }
    // another Organization's account does not exist for an ADMIN, and an operational account does not exist for a SUPER_ADMIN; a privileged account is not
    // an ADMIN's to change
    permissions.assertCanManageAccount(actor, target);
  }
  // Privilege escalation guard: non-administrators can only change their own name and password.
  if (!isAccountAdministrator(actor) && ADMIN_ONLY_FIELDS.some((field) => field in data)) {
    throw permissions.deny(403, "FORBIDDEN", "You can only update your name and password", "PRIVILEGE_ESCALATION");
  }
  // Prevents an administrator from locking themselves out - or placing or promoting themselves.
  if (isSelf && SELF_LOCKED_FIELDS.some((field) => field in data)) {
    throw permissions.deny(400, "INVALID_OPERATION", "You cannot change your own role, active status or unit", "SELF_MODIFICATION");
  }
  if (data.role !== undefined) permissions.assertCanChangeRole(actor, target, data.role);
}

// A MANAGER activates or deactivates an EMPLOYEE of their unit subtree - PATCH /api/users/:id with isActive as the ONLY field - and nothing else about anybody else.
// The shape of the request and the kind of account are decided by the policy (permissions.assertManagerMayChangeStatusOf); whether the employee is really in the
// manager's subtree cannot be decided on a read that is already out of date: the hierarchy, the employee's unit and the manager's own unit all change under a
// running request. So the decision is taken INSIDE ONE TRANSACTION, on rows this transaction holds locks on, in a fixed order:
//   1. the hierarchy lock, SHARED (every move, creation and deactivation of a unit takes it exclusively: none can happen while this runs);
//   2. the employee's unit row, FOR SHARE (the pair of the lock a unit's deactivation takes: whichever comes first, the other waits and then sees its result);
//   3. the manager's own row, FOR SHARE (a promotion, a demotion, a deactivation or a move of the manager waits for this transaction);
//   4. the employee's row, FOR NO KEY UPDATE (a transfer, a change of role or another status change of the employee waits, or this waits for it);
// then the policy decides on what was read AFTER the locks: the manager is still an active MANAGER, the employee is still an EMPLOYEE of the same Organization in the
// unit that was locked, that unit is in the subtree computed NOW from the manager's CURRENT unit, and it is active (for an activation and a deactivation alike).
// Units first, then accounts, is the order of every operation that puts an account into a unit (utils/orgUnitAccess.js), so none of them can wait for another in a circle.
// A refusal is a decision of the policy: it is audited (guarded) after the transaction has rolled back.
function changeEmployeeStatusAsManager(actor, id, data, denied) {
  return audited(actor, denied, () =>
    prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(${HIERARCHY_LOCK})`;

      const peek = await tx.user.findUnique({ where: { id }, select: { orgUnitId: true } });
      if (!peek) throw new AppError(404, "NOT_FOUND", "User not found");
      const [unit] = peek.orgUnitId
        ? await tx.$queryRaw`SELECT "id", "isActive" FROM "OrgUnit" WHERE "id" = ${peek.orgUnitId} FOR SHARE`
        : [];

      const [actorRow] = await tx.$queryRaw`SELECT "id", "role", "isActive", "organizationId", "orgUnitId" FROM "User" WHERE "id" = ${actor.id} FOR SHARE`;
      if (!actorRow || !actorRow.isActive) throw new AppError(401, "UNAUTHENTICATED", "Invalid or expired token");
      if (actorRow.role !== permissions.MANAGER) {
        throw permissions.deny(403, "FORBIDDEN", "You are not allowed to update this user", "NOT_A_MANAGER");
      }

      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${id} FOR NO KEY UPDATE`;
      const target = await tx.user.findUnique({ where: { id }, select: INTERNAL_SELECT });
      if (!target) throw new AppError(404, "NOT_FOUND", "User not found");

      // the Organization is the one of the manager's ROW (read under the lock), not the token's
      permissions.assertSameOrganization(actorRow, target.organizationId, "User not found");
      if (actorRow.id === target.id) {
        throw permissions.deny(400, "INVALID_OPERATION", "You cannot change your own role, active status or unit", "SELF_MODIFICATION");
      }
      if (!permissions.MANAGER_MANAGEABLE_ROLES.includes(target.role)) {
        throw permissions.deny(403, "FORBIDDEN", "A manager can only activate or deactivate an employee", "NOT_A_MANAGEABLE_ROLE");
      }
      const outOfScope = () =>
        permissions.deny(403, "FORBIDDEN", "You are not allowed to manage this user: they are outside your unit", "OUTSIDE_MANAGEMENT_SCOPE");
      // still in the unit that was locked (an employee moved in the meantime is not the one this transaction protects), and that unit is in the subtree NOW
      if (!actorRow.orgUnitId || !target.orgUnitId || target.orgUnitId !== peek.orgUnitId || !unit) throw outOfScope();
      const subtree = await getSubtreeIds(actorRow.orgUnitId, tx);
      if (!subtree.includes(target.orgUnitId)) throw outOfScope();
      // in scope: only now is it said that the unit is not active (a manager must not learn that of a unit that is not theirs)
      if (!unit.isActive) {
        throw permissions.deny(400, "INVALID_ORG_UNIT", "The unit of this user is not active: the account cannot be changed until the user is moved to an active unit", "UNIT_INACTIVE");
      }

      if (target.isActive === data.isActive) return publicUser(actor, target); // nothing to change: nothing written, nothing audited

      const revokesSessions = data.isActive === false;
      const updated = await tx.user.update({
        where: { id },
        data: { isActive: data.isActive, ...(revokesSessions ? { tokenVersion: { increment: 1 } } : {}) },
        select: INTERNAL_SELECT,
      });
      await audit.record(tx, {
        action: data.isActive ? "USER_ACTIVATED" : "USER_DEACTIVATED",
        entity: "User",
        entityId: id,
        organizationId: target.organizationId,
        subjectUserId: id,
        before: target,
        after: { ...updated, sessionsRevoked: revokesSessions || undefined },
      });
      return publicUser(actor, updated);
    }),
  );
}

async function updateUser(actor, id, data) {
  const target = await prisma.user.findUnique({
    where: { id },
    select: { ...INTERNAL_SELECT, passwordHash: true },
  });
  if (!target) {
    // An EMPLOYEE is refused for every id that is not their own: one that exists in another Organization and one that does not exist get the SAME answer, so the status cannot be
    // used to probe ids. (No audit row: there is no subject to attach it to.) Everybody else: 404.
    const mayNeitherAdministerNorManageAccounts = !isAccountAdministrator(actor) && actor.role !== permissions.MANAGER;
    if (mayNeitherAdministerNorManageAccounts) {
      throw permissions.deny(403, "FORBIDDEN", "You are not allowed to update this user", "NOT_AN_ADMINISTRATOR");
    }
    throw new AppError(404, "NOT_FOUND", "User not found");
  }

  const isSelf = actor.id === id;
  const denied = { action: "USER_UPDATE_DENIED", entityId: id, subjectUserId: id };
  if (!isSelf && actor.role === permissions.MANAGER) {
    // The one thing a manager may do to somebody else. What the request and the kind of account allow is decided first (and audited when refused).
    await audited(actor, denied, () => permissions.assertManagerMayChangeStatusOf(actor, target, data));
    return changeEmployeeStatusAsManager(actor, id, data, denied);
  }
  await audited(actor, denied, () => authorizeUpdate(actor, target, data, isSelf));

  const update = {};
  if (data.name !== undefined) update.name = data.name;
  if (data.email !== undefined) update.email = data.email;
  if (data.role !== undefined) update.role = data.role;
  if (data.isActive !== undefined) update.isActive = data.isActive;
  if ("orgUnitId" in data) {
    // a unit of another Organization is refused (PostgreSQL refuses it too: composite foreign key "User_unit_same_organization_fkey")
    await audited(actor, denied, async () => unitForAccount(actor, await loadOrgUnit(data.orgUnitId), target.organizationId));
    update.orgUnitId = data.orgUnitId;
  }
  assertUnitRules(resultingState(target, update)); // before the slow password hash below
  if (data.password !== undefined) {
    // Changing your own password requires proving you know the current one.
    if (isSelf) {
      const ok =
        data.currentPassword &&
        (await verifyPassword(data.currentPassword, target.passwordHash));
      if (!ok)
        throw new AppError(
          400,
          "INVALID_CURRENT_PASSWORD",
          "Current password is missing or incorrect",
        );
    }
    update.passwordHash = await hashPassword(data.password); // slow: before the transaction
    // A password chosen by an administrator must be replaced by its owner; one chosen by its owner is final.
    update.mustChangePassword = !isSelf;
  }

  if (Object.keys(update).length === 0) {
    throw new AppError(400, "VALIDATION_ERROR", "Nothing to update");
  }

  return applyUserChange(actor, id, update, isSelf, (fresh) => authorizeUpdate(actor, fresh, data, isSelf));
}

// One transaction: lock (when an administrator might disappear), re-read, verify, update, revoke tokens, audit.
// `recheck(row)` is the policy decision, taken again on the row this transaction reads.
async function applyUserChange(actor, id, update, isSelf, recheck) {
  const mayRemoveAdmin = update.role !== undefined || update.isActive === false;

  return prisma.$transaction(async (tx) => {
    if (mayRemoveAdmin) await lockAdmins(tx);

    const target = await tx.user.findUnique({ where: { id }, select: INTERNAL_SELECT });
    if (!target) throw new AppError(404, "NOT_FOUND", "User not found");
    recheck(target);
    const state = resultingState(target, update);
    assertUnitRules(state); // against the row as it is NOW (it may have changed since the early check)
    // An ACTIVE user ENTERS a unit by being moved into it or by being re-activated while still belonging to it (a former employee of a
    // unit that was deactivated since). Either way the unit must be active, under its lock. A user who stays where they are is not
    // checked: an unrelated change (a rename) must not fail because of where they already are.
    const entersUnit =
      state.isActive &&
      state.orgUnitId &&
      ((update.orgUnitId !== undefined && update.orgUnitId !== target.orgUnitId) || (update.isActive === true && !target.isActive));
    if (entersUnit) {
      await assertUnitActive(tx, state.orgUnitId, update.orgUnitId === undefined ? "The unit of this user has been deactivated: assign the user to an active unit" : undefined);
    }
    if (removesActiveAdmin(target, update)) await assertAnotherActiveAdmin(tx, actor.id, target);
    if (removesActiveSuperAdmin(target, update)) await assertAnotherActiveSuperAdmin(tx, actor.id, target);

    // Tokens issued before a password change, a role change or a deactivation must stop working at once.
    const revokesSessions =
      update.passwordHash !== undefined ||
      (update.role !== undefined && update.role !== target.role) ||
      (update.isActive === false && target.isActive);
    const data = { ...update, ...(revokesSessions ? { tokenVersion: { increment: 1 } } : {}) };
    const { passwordHash, ...visibleChanges } = update;

    // A MANAGER whose unit changes - a promotion to MANAGER, a move, a legacy inactive manager given a unit - is a manager assignment: PostgreSQL records it in
    // the statement below (and only when the unit REALLY changes); the transaction says who did it, and audits the row that comes out of it.
    const tracksAssignment = state.role === permissions.MANAGER && state.orgUnitId && (update.role !== undefined || update.orgUnitId !== undefined);
    let previousAssignment = null;
    if (tracksAssignment) {
      await managerAssignments.setAssignmentContext(tx, actor.id, null);
      previousAssignment = await managerAssignments.latestAssignment(tx, id);
    }

    // An EMPLOYEE whose unit changes - a transfer through this endpoint, an account given the role of EMPLOYEE (a demoted manager) - is recorded the same way, in
    // the employee unit history (Phase 4; the dedicated endpoint POST /api/users/:id/transfer does the same with a reason).
    const tracksTransfer = state.role === permissions.EMPLOYEE && state.orgUnitId && (update.role !== undefined || update.orgUnitId !== undefined);
    let previousTransfer = null;
    if (tracksTransfer) {
      await employeeTransfers.setTransferContext(tx, actor.id, null);
      previousTransfer = await employeeTransfers.latestTransfer(tx, id);
    }

    const updated = await tx.user.update({ where: { id }, data, select: INTERNAL_SELECT });

    if (tracksAssignment) await managerAssignments.auditNewAssignment(tx, id, previousAssignment?.id ?? null);
    if (tracksTransfer) await employeeTransfers.auditNewTransfer(tx, id, previousTransfer?.id ?? null);
    for (const action of auditActions(target, update, isSelf)) {
      await audit.record(tx, {
        action,
        entity: "User",
        entityId: id,
        organizationId: target.organizationId,
        subjectUserId: id,
        before: target,
        after: { ...updated, ...visibleChanges, passwordChanged: passwordHash !== undefined || undefined, sessionsRevoked: revokesSessions || undefined },
      });
    }
    return publicUser(actor, updated);
  });
}

// "Delete" = deactivate. Users with attendance history are never physically deleted. What a deactivation does NOT do: it never touches
// anybody else - the employees of a deactivated manager's unit stay exactly where they are, in the same unit, active.
async function deactivateUser(actor, id) {
  if (actor.id === id)
    throw new AppError(
      400,
      "INVALID_OPERATION",
      "You cannot deactivate yourself",
    );
  const target = await prisma.user.findUnique({ where: { id }, select: { id: true, role: true, organizationId: true } });
  if (!target) throw new AppError(404, "NOT_FOUND", "User not found");
  const recheck = (fresh) => permissions.assertCanManageAccount(actor, fresh);
  await audited(actor, { action: "USER_DEACTIVATE_DENIED", entityId: id, subjectUserId: id }, () => recheck(target));
  return applyUserChange(actor, id, { isActive: false }, false, recheck);
}

module.exports = { createUser, listUsers, getUser, updateUser, deactivateUser };
