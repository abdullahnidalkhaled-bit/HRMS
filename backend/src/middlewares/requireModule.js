const prisma = require("../config/db");
const AppError = require("../utils/AppError");
const asyncHandler = require("../utils/asyncHandler");
const { assertModuleAvailable } = require("../utils/modules");

// Usage: router.get('/', authenticate, authorize('ADMIN'), requireModule('ATTENDANCE'), handler)
//
// An OPTIONAL module (utils/modules.js) that is not available to the caller's Organization blocks EVERY operation of its routes - historical reads
// included - with 403 MODULE_NOT_AVAILABLE. Whether it is available is decided by the database (the SQL function "organization_module_effective": the module is
// activated for the Organization AND the Organization is entitled to it), from the Organization of the AUTHENTICATED user, never from anything the request
// says. Put it AFTER authorize(): a role that may not call the route is told so (403 FORBIDDEN), not about modules. The data is never touched by it: nothing is
// deleted when a module becomes unavailable, and the cleanup jobs (which are not requests) keep running.
module.exports = (code) =>
  asyncHandler(async (req, res, next) => {
    const organizationId = req.user?.organizationId;
    if (!organizationId) throw new AppError(403, "FORBIDDEN", "You are not allowed to do this");
    // Fails CLOSED (utils/modules.js): not available -> 403 MODULE_NOT_AVAILABLE; the lookup itself failing -> the failure is logged safely and answered 500, never access.
    await assertModuleAvailable(prisma, organizationId, code);
    next();
  });
