const prisma = require("../config/db");
const AppError = require("../utils/AppError");
const asyncHandler = require("../utils/asyncHandler");
const requestContext = require("../utils/requestContext");
const { verifyToken } = require("../utils/token");

// While a user MUST change their password (an administrator set it), only these requests are allowed:
// reading who they are, logging out, and changing their own password.
function allowedWhilePasswordChangeIsRequired(req, userId) {
  const path = req.originalUrl.split("?")[0].replace(/\/+$/, "");
  if (req.method === "GET" && path === "/api/auth/me") return true;
  if (req.method === "POST" && path === "/api/auth/logout") return true;
  return req.method === "PATCH" && path === `/api/users/${userId}`;
}

module.exports = asyncHandler(async (req, res, next) => {
  const header = req.headers.authorization || "";
  const [scheme, token] = header.split(" ");

  const payload = scheme === "Bearer" ? verifyToken(token) : null;
  if (!payload)
    throw new AppError(401, "UNAUTHENTICATED", "Invalid or expired token");

  // Load the user on every request so role changes, deactivation and revocation apply immediately.
  const user = await prisma.user.findUnique({
    where: { id: payload.sub },
    select: { id: true, role: true, orgUnitId: true, isActive: true, tokenVersion: true, mustChangePassword: true },
  });
  // The token version is what makes tokens revocable: a password change, a reset, a role change, a deactivation or
  // a logout raises it, and every token issued before carries the old number.
  if (!user || !user.isActive || user.tokenVersion !== payload.tv) {
    throw new AppError(401, "UNAUTHENTICATED", "Invalid or expired token");
  }

  if (user.mustChangePassword && !allowedWhilePasswordChangeIsRequired(req, user.id)) {
    throw new AppError(403, "PASSWORD_CHANGE_REQUIRED", "You must change your password before doing anything else");
  }

  requestContext.setActor(user.id);
  req.user = { id: user.id, role: user.role, orgUnitId: user.orgUnitId, isActive: user.isActive, mustChangePassword: user.mustChangePassword };
  next();
});
