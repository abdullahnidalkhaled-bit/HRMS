const prisma = require("../../config/db");
const AppError = require("../../utils/AppError");
const audit = require("../../utils/audit");
const { hashPassword, verifyPassword } = require("../../utils/password");
const { getVisibleUnitIds } = require("../../utils/orgTree");
const { getInstallationOrganizationId } = require("../../utils/organization");
const { toPrisma, buildMeta } = require("../../utils/pagination");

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

const ADMIN_ONLY_FIELDS = ["email", "role", "isActive", "orgUnitId"];

// ---- the last administrator (SEC-6) -------------------------------------------------------------------
// "Is there another active admin?" followed by "remove this one" is a check-then-act: two admins deactivating each
// other at the same moment would both see the other one as "another admin" and both succeed, leaving none. Every
// change that can remove an administrator (role change, deactivation) takes ONE transaction-scoped advisory lock
// first, then re-reads the world through the transaction: the second request sees what the first one did.
const ADMIN_LOCK = 71_540_203;

const lockAdmins = (tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock(${ADMIN_LOCK})`;

const removesActiveAdmin = (target, data) =>
  target.role === "ADMIN" &&
  target.isActive &&
  ((data.role !== undefined && data.role !== "ADMIN") || data.isActive === false);

async function assertAnotherActiveAdmin(tx, actorId, target) {
  // The admin who sends this request may have been deactivated while the request was waiting for the lock.
  const actor = await tx.user.findUnique({ where: { id: actorId }, select: { role: true, isActive: true } });
  if (!actor || !actor.isActive || actor.role !== "ADMIN") {
    throw new AppError(401, "UNAUTHENTICATED", "Invalid or expired token");
  }
  const others = await tx.user.count({ where: { role: "ADMIN", isActive: true, id: { not: target.id } } });
  if (others === 0) {
    throw new AppError(409, "LAST_ADMIN", "At least one active administrator must remain");
  }
}

// The unit with its Organization, or null when no unit is given. A unit that does not exist is a 400 - and so is a DEACTIVATED one
// (DELETE /api/org-units/:id): to this API it is gone, nobody can be assigned to it.
async function loadOrgUnit(orgUnitId) {
  if (!orgUnitId) return null;
  const unit = await prisma.orgUnit.findFirst({
    where: { id: orgUnitId, isActive: true },
    select: { id: true, organizationId: true },
  });
  if (!unit)
    throw new AppError(
      400,
      "INVALID_ORG_UNIT",
      "Organizational unit does not exist",
    );
  return unit;
}

// The role / organization / unit rule of the approved model: an ADMIN has no unit; an ACTIVE MANAGER or EMPLOYEE has one. An
// inactive legacy account without a unit may stay as it is, but it cannot be re-activated without one. PostgreSQL enforces the
// same rule (CHECK "User_role_organization_unit_check"); this answers with a clear 400 instead of a database error. The existing
// code INVALID_ORG_UNIT is reused on purpose: clients already show it on the unit field.
function assertUnitRules({ role, isActive, orgUnitId }) {
  if (role === "ADMIN" && orgUnitId) {
    throw new AppError(400, "INVALID_ORG_UNIT", "An ADMIN does not belong to an organizational unit");
  }
  if ((role === "MANAGER" || role === "EMPLOYEE") && isActive && !orgUnitId) {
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

// ADMIN sees everyone, anyone sees themselves, MANAGER sees users inside their unit tree.
async function canView(actor, target) {
  if (actor.role === "ADMIN" || actor.id === target.id) return true;
  if (actor.role === "MANAGER" && target.orgUnitId) {
    const visible = await getVisibleUnitIds(actor);
    return visible.includes(target.orgUnitId);
  }
  return false;
}

async function createUser(data) {
  const unit = await loadOrgUnit(data.orgUnitId);
  assertUnitRules({ role: data.role, isActive: true, orgUnitId: unit?.id ?? null });
  // The user belongs to the Organization of the unit; without a unit (an ADMIN) it is the installation's Organization
  // (Phase 1: there is exactly one, see utils/organization.js).
  const organizationId = unit ? unit.organizationId : await getInstallationOrganizationId();
  const { password, ...rest } = data;
  const passwordHash = await hashPassword(password); // slow: done BEFORE the transaction is opened

  // duplicate email -> Prisma P2002 -> 409 in errorHandler
  return prisma.$transaction(async (tx) => {
    const user = await tx.user.create({ data: { ...rest, organizationId, passwordHash }, select: USER_SELECT });
    await audit.record(tx, { action: "USER_CREATED", entity: "User", entityId: user.id, subjectUserId: user.id, after: user });
    return user;
  });
}

async function listUsers(actor, query) {
  const conditions = [];

  if (actor.role === "MANAGER") {
    const visible = await getVisibleUnitIds(actor);
    conditions.push({ OR: [{ id: actor.id }, { orgUnitId: { in: visible } }] });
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
      select: USER_SELECT,
      orderBy: { createdAt: "desc" },
      ...toPrisma(query),
    }),
    prisma.user.count({ where }),
  ]);

  return { data, meta: buildMeta(query, total) };
}

async function getUser(actor, id) {
  const user = await prisma.user.findUnique({
    where: { id },
    select: USER_SELECT,
  });
  if (!user) throw new AppError(404, "NOT_FOUND", "User not found");
  if (!(await canView(actor, user)))
    throw new AppError(
      403,
      "FORBIDDEN",
      "You are not allowed to view this user",
    );
  return user;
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

async function updateUser(actor, id, data) {
  const target = await prisma.user.findUnique({
    where: { id },
    select: { ...USER_SELECT, passwordHash: true, organizationId: true },
  });
  if (!target) throw new AppError(404, "NOT_FOUND", "User not found");

  const isAdmin = actor.role === "ADMIN";
  const isSelf = actor.id === id;

  if (!isAdmin && !isSelf) {
    throw new AppError(
      403,
      "FORBIDDEN",
      "You are not allowed to update this user",
    );
  }
  // Privilege escalation guard: non-admins can only change their own name and password.
  if (!isAdmin && ADMIN_ONLY_FIELDS.some((field) => field in data)) {
    throw new AppError(
      403,
      "FORBIDDEN",
      "You can only update your name and password",
    );
  }
  // Prevents an admin from locking themselves (and possibly everyone) out.
  if (isAdmin && isSelf && ("role" in data || "isActive" in data)) {
    throw new AppError(
      400,
      "INVALID_OPERATION",
      "You cannot change your own role or active status",
    );
  }

  const update = {};
  if (data.name !== undefined) update.name = data.name;
  if (data.email !== undefined) update.email = data.email;
  if (data.role !== undefined) update.role = data.role;
  if (data.isActive !== undefined) update.isActive = data.isActive;
  if ("orgUnitId" in data) {
    const unit = await loadOrgUnit(data.orgUnitId);
    // PostgreSQL refuses it too (composite foreign key "User_unit_same_organization_fkey"); this is the clear answer.
    if (unit && unit.organizationId !== target.organizationId) {
      throw new AppError(400, "INVALID_ORG_UNIT", "The unit belongs to another organization");
    }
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

  return applyUserChange(actor, id, update, isSelf);
}

// One transaction: lock (when an admin might disappear), re-read, verify, update, revoke tokens, audit.
async function applyUserChange(actor, id, update, isSelf) {
  const mayRemoveAdmin = update.role !== undefined || update.isActive === false;

  return prisma.$transaction(async (tx) => {
    if (mayRemoveAdmin) await lockAdmins(tx);

    const target = await tx.user.findUnique({ where: { id }, select: USER_SELECT });
    if (!target) throw new AppError(404, "NOT_FOUND", "User not found");
    assertUnitRules(resultingState(target, update)); // against the row as it is NOW (it may have changed since the early check)
    if (removesActiveAdmin(target, update)) await assertAnotherActiveAdmin(tx, actor.id, target);

    // Tokens issued before a password change, a role change or a deactivation must stop working at once.
    const revokesSessions =
      update.passwordHash !== undefined ||
      (update.role !== undefined && update.role !== target.role) ||
      (update.isActive === false && target.isActive);
    const data = { ...update, ...(revokesSessions ? { tokenVersion: { increment: 1 } } : {}) };
    const { passwordHash, ...visibleChanges } = update;

    const updated = await tx.user.update({ where: { id }, data, select: USER_SELECT });

    for (const action of auditActions(target, update, isSelf)) {
      await audit.record(tx, {
        action,
        entity: "User",
        entityId: id,
        subjectUserId: id,
        before: target,
        after: { ...updated, ...visibleChanges, passwordChanged: passwordHash !== undefined || undefined, sessionsRevoked: revokesSessions || undefined },
      });
    }
    return updated;
  });
}

// "Delete" = deactivate. Users with attendance history are never physically deleted.
async function deactivateUser(actor, id) {
  if (actor.id === id)
    throw new AppError(
      400,
      "INVALID_OPERATION",
      "You cannot deactivate yourself",
    );
  const exists = await prisma.user.findUnique({ where: { id }, select: { id: true } });
  if (!exists) throw new AppError(404, "NOT_FOUND", "User not found");
  return applyUserChange(actor, id, { isActive: false }, false);
}

module.exports = { createUser, listUsers, getUser, updateUser, deactivateUser };
