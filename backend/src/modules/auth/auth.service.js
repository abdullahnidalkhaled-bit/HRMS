const crypto = require("node:crypto");
const prisma = require("../../config/db");
const { passwordReset } = require("../../config/env");
const { logger } = require("../../config/logger");
const AppError = require("../../utils/AppError");
const audit = require("../../utils/audit");
const mailer = require("../../utils/mailer");
const { hashPassword, needsRehash, verifyPassword } = require("../../utils/password");
const { effectiveModuleCodes } = require("../../utils/modules");
const { createToken } = require("../../utils/token");
const { describeError } = require("../../utils/safeError");

// A valid hash (made with today's cost) verified when the email does not exist, so the response time does not
// reveal which emails are registered. Created once, on first use.
let dummyHash;
const getDummyHash = () => {
  dummyHash ??= hashPassword(crypto.randomBytes(16).toString("hex")).catch((err) => {
    dummyHash = undefined; // an overloaded server must not poison it
    throw err;
  });
  return dummyHash;
};

// A hash made with the first (cheaper) format or cost is replaced by one with today's cost, now that the real
// password is at hand. Best effort: it never fails the login, and it only writes if the stored hash is still the one
// that was verified (a password change in between wins).
async function upgradeHash(user, password) {
  try {
    const fresh = await hashPassword(password);
    await prisma.user.updateMany({ where: { id: user.id, passwordHash: user.passwordHash }, data: { passwordHash: fresh } });
  } catch (err) {
    logger.warn({ err: describeError(err), userId: user.id }, "password hash upgrade skipped");
  }
}

async function login(email, password) {
  const user = await prisma.user.findUnique({ where: { email }, include: { organization: { select: { isActive: true } } } });

  const passwordOk = await verifyPassword(password, user ? user.passwordHash : await getDummyHash());
  // An inactive account and an account of a deactivated Organization are refused exactly like a wrong password.
  if (!user || !passwordOk || !user.isActive || (user.organization && !user.organization.isActive)) {
    throw new AppError(401, "INVALID_CREDENTIALS", "Invalid email or password");
  }

  if (needsRehash(user.passwordHash)) await upgradeHash(user, password);

  return {
    token: createToken(user),
    user: { id: user.id, name: user.name, email: user.email, role: user.role, mustChangePassword: user.mustChangePassword },
  };
}

// GET /api/auth/me: who the caller is, as the server knows it (`user` comes from the database, loaded by middlewares/authenticate.js), and what the caller's
// Organization allows them:
//   organization  { setupComplete } for somebody who belongs to an Organization (false: its first unit has not been created, and nothing but that works yet), null
//                 for the platform identity (SUPER_ADMIN), which belongs to none. The Organization's id and state are for the server's own use and are not returned
//   modules       the codes of the OPTIONAL modules that are available to the Organization (activated and entitled: utils/modules.js), sorted; [] for the platform
//                 identity. The core capabilities are not modules and are not listed. It is for the interface's navigation only: every operation checks it again
async function describeSession(user) {
  return {
    id: user.id,
    role: user.role,
    orgUnitId: user.orgUnitId,
    isActive: user.isActive,
    mustChangePassword: user.mustChangePassword,
    organization: user.organizationId ? { setupComplete: user.organizationSetupComplete === true } : null,
    modules: await effectiveModuleCodes(prisma, user.organizationId),
  };
}

// Logout = revoke every token of this user (there are no per-device sessions to pick from).
async function logout(userId) {
  await prisma.$transaction(async (tx) => {
    const before = await tx.user.findUnique({ where: { id: userId }, select: { id: true, organizationId: true } });
    if (!before) return;
    await tx.user.update({ where: { id: userId }, data: { tokenVersion: { increment: 1 } } });
    await audit.record(tx, { action: "SESSIONS_REVOKED", entity: "User", entityId: userId, organizationId: before.organizationId, subjectUserId: userId, after: { sessionsRevoked: true } });
  });
}

// ---- password reset ---------------------------------------------------------------------------------------
const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Always resolves the same way: whether the e-mail exists, is inactive, or the mail could not be sent. The work is
// padded to a minimum duration so the response time does not reveal it either.
async function requestPasswordReset(email) {
  const work = (async () => {
    const user = await prisma.user.findUnique({
      where: { email },
      select: { id: true, name: true, email: true, isActive: true, organizationId: true, organization: { select: { isActive: true } } },
    });
    if (!user || !user.isActive || (user.organization && !user.organization.isActive)) return null;

    const token = crypto.randomBytes(32).toString("base64url"); // 256 bits: the mail carries it, the database never does
    const expiresAt = new Date(Date.now() + passwordReset.ttlMinutes * 60 * 1000);
    await prisma.$transaction(async (tx) => {
      await tx.passwordResetToken.deleteMany({ where: { userId: user.id } }); // a new request cancels the older ones
      await tx.passwordResetToken.create({ data: { userId: user.id, tokenHash: sha256(token), expiresAt } });
      await audit.record(tx, { action: "PASSWORD_RESET_REQUESTED", entity: "User", entityId: user.id, organizationId: user.organizationId, actorId: null, subjectUserId: user.id });
    });
    return { user, token };
  })().catch((err) => {
    logger.error({ err: describeError(err) }, "password reset request failed");
    return null;
  });

  const [issued] = await Promise.all([work, sleep(passwordReset.minResponseMs)]);
  if (issued) {
    // Started here but NOT awaited: a slow mail provider must not make the answer for an existing account slower than
    // the answer for an unknown one. The transport is called synchronously, so it has the message before we respond.
    mailer
      .sendPasswordReset({ to: issued.user.email, name: issued.user.name, token: issued.token })
      .catch((err) => logger.error({ err: describeError(err), userId: issued.user.id }, "password reset mail could not be sent"));
  }
}

const invalidResetToken = () => new AppError(400, "INVALID_RESET_TOKEN", "The reset link is invalid, expired or already used");

async function resetPassword(token, newPassword) {
  const tokenHash = sha256(token);

  // Cheap checks first: a wrong token must not make the server spend 200 ms of scrypt.
  const preliminary = await prisma.passwordResetToken.findUnique({
    where: { tokenHash },
    include: { user: { select: { isActive: true, organizationId: true, organization: { select: { isActive: true } } } } },
  });
  const { user: owner } = preliminary ?? {};
  if (!preliminary || preliminary.usedAt || preliminary.expiresAt <= new Date() || !owner.isActive || (owner.organization && !owner.organization.isActive)) {
    throw invalidResetToken();
  }

  const passwordHash = await hashPassword(newPassword); // slow: before the transaction

  await prisma.$transaction(async (tx) => {
    const now = new Date();
    // Single use: the token is claimed with a conditional update; of two simultaneous requests only one gets count 1.
    const claimed = await tx.passwordResetToken.updateMany({
      where: { id: preliminary.id, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    if (claimed.count !== 1) throw invalidResetToken();

    await tx.user.update({
      where: { id: preliminary.userId },
      data: { passwordHash, mustChangePassword: false, tokenVersion: { increment: 1 } }, // every session of the user ends
    });
    await tx.passwordResetToken.deleteMany({ where: { userId: preliminary.userId, id: { not: preliminary.id } } });
    await audit.record(tx, {
      action: "PASSWORD_RESET_COMPLETED",
      entity: "User",
      entityId: preliminary.userId,
      organizationId: owner.organizationId,
      actorId: preliminary.userId,
      subjectUserId: preliminary.userId,
      after: { passwordChanged: true, sessionsRevoked: true, mustChangePassword: false },
    });
  });
}

module.exports = { login, describeSession, logout, requestPasswordReset, resetPassword };
