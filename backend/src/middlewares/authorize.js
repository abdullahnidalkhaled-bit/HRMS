const AppError = require("../utils/AppError");

// Usage: router.get('/', authenticate, authorize('ADMIN', 'MANAGER'), handler)
module.exports =
  (...allowedRoles) =>
  (req, res, next) => {
    if (!allowedRoles.includes(req.user.role)) {
      return next(
        new AppError(403, "FORBIDDEN", "You are not allowed to do this"),
      );
    }
    next();
  };
