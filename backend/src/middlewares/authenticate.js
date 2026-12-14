const prisma = require("../config/db");
const AppError = require("../utils/AppError");
const asyncHandler = require("../utils/asyncHandler");
const requestContext = require("../utils/requestContext");
const { verifyToken } = require("../utils/token");

const requestPath = (req) => req.originalUrl.split("?")[0].replace(/\/+$/, "");

// While a user MUST change their password (an administrator set it), only these requests are allowed:
// reading who they are, logging out, and changing their own password.
function allowedWhilePasswordChangeIsRequired(req, userId) {
  const path = requestPath(req);
  if (req.method === "GET" && path === "/api/auth/me") return true;
  if (req.method === "POST" && path === "/api/auth/logout") return true;
  return req.method === "PATCH" && path === `/api/users/${userId}`;
}

// While the ORGANIZATION has not completed its setup (its first ADMIN was created by a SUPER_ADMIN; the setup is complete when that ADMIN has created the first
// unit), nothing of the normal application works - for anybody in it. What does: reading who you are, logging out, changing your own name and password, looking
// at the (empty) tree of units and creating the first unit (org-units.service.js allows only a ROOT unit while the setup is pending, and completes the setup in the
// same transaction). Everything else - users, managers, attendance, the other unit operations - is refused here, before any route or service is reached. A path
// that is not EXACTLY one of these (a different spelling included) is refused: the list fails closed.
function allowedWhileSetupIsPending(req, userId) {
  const path = requestPath(req);
  if (req.method === "GET" && (path === "/api/auth/me" || path === "/api/org-units/tree")) return true;
  if (req.method === "POST" && (path === "/api/auth/logout" || path === "/api/org-units")) return true;
  return req.method === "PATCH" && path === `/api/users/${userId}`;
}

module.exports = asyncHandler(async (req, res, next) => {
  const header = req.headers.authorization || "";
  const [scheme, token] = header.split(" ");

  const payload = scheme === "Bearer" ? verifyToken(token) : null;
  if (!payload)
    throw new AppError(401, "UNAUTHENTICATED", "Invalid or expired token");
  // A subject that is not text, or holds a NUL character (which PostgreSQL text cannot), is no user's id: an invalid token like any other - a 401 - not a lookup that fails
  // inside the database. (Only a token signed with the secret gets this far; the NUL guard of the request cannot see a claim of a token.)
  if (typeof payload.sub !== "string" || payload.sub.includes("\u0000"))
    throw new AppError(401, "UNAUTHENTICATED", "Invalid or expired token");

  // Load the user on every request so role changes, deactivation and revocation apply immediately. The role, the Organization and the
  // unit of the caller come from HERE, from the database, never from the token's claims or from anything else the client sent.
  // ONE query: the Organization's state is part of the same statement (a LEFT JOIN, so a SUPER_ADMIN, who belongs to none, is found too), and an inactive Organization
  // is a condition of the lookup: a user of a DEACTIVATED Organization is "not found" exactly like a user that does not exist. The same statement says whether the
  // Organization has completed its setup ("setupCompletedAt" is NULL until its first unit exists), which is what the onboarding gate below needs.
  const [user] = await prisma.$queryRaw`
    SELECT u."id", u."role"::text AS "role", u."organizationId", u."orgUnitId", u."isActive", u."tokenVersion", u."mustChangePassword", o."setupCompletedAt"
      FROM "User" u LEFT JOIN "Organization" o ON o."id" = u."organizationId"
     WHERE u."id" = ${String(payload.sub)} AND (u."organizationId" IS NULL OR o."isActive")`;
  // The token version is what makes tokens revocable: a password change, a reset, a role change, a deactivation or
  // a logout raises it, and every token issued before carries the old number. The people of a DEACTIVATED Organization are locked out
  // the same way (the same answer: nothing tells the caller which of the reasons it was).
  if (!user || !user.isActive || user.tokenVersion !== payload.tv) {
    throw new AppError(401, "UNAUTHENTICATED", "Invalid or expired token");
  }

  if (user.mustChangePassword && !allowedWhilePasswordChangeIsRequired(req, user.id)) {
    throw new AppError(403, "PASSWORD_CHANGE_REQUIRED", "You must change your password before doing anything else");
  }

  // Not applicable to the platform identity (no Organization): it counts as complete.
  const organizationSetupComplete = user.organizationId === null || user.setupCompletedAt !== null;
  if (!organizationSetupComplete && !allowedWhileSetupIsPending(req, user.id)) {
    throw new AppError(403, "ORGANIZATION_SETUP_REQUIRED", "Your organization has not completed its setup: create its first unit");
  }

  requestContext.setActor(user.id);
  // organizationId is for the server's own use (utils/permissions.js scopes every query with it); GET /api/auth/me does not return it.
  req.user = {
    id: user.id,
    role: user.role,
    organizationId: user.organizationId,
    orgUnitId: user.orgUnitId,
    isActive: user.isActive,
    mustChangePassword: user.mustChangePassword,
    organizationSetupComplete,
  };
  next();
});
