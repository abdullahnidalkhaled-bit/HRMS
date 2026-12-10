const router = require("express").Router();
const authenticate = require("../../middlewares/authenticate");
const { userLimiter } = require("../../middlewares/rateLimit");
const authorize = require("../../middlewares/authorize");
const validate = require("../../middlewares/validate");
const { ADMIN_ROLES, EMPLOYEE } = require("../../utils/permissions");
const controller = require("./employee-transfers.controller");
const { idParams, transferEmployeeSchema, listTransfersQuerySchema } = require("./employee-transfers.schemas");

// These two routes live under /api/users/:id/..., next to the routes of the users module, and this router is mounted BEFORE that one (app.js). It therefore has NO
// router-level middleware: everything is per route, so that the requests it does not handle pass on to the users router untouched (and are not authenticated or
// rate-limited twice).
//
// Who may call an endpoint is decided here; what they may do to whom, and in which Organization, by the service (utils/permissions.js).
//   transfer   administrators only: a MANAGER or an EMPLOYEE never initiates a transfer (403)
//   transfers  administrators, and an EMPLOYEE for their OWN history (the service refuses the rest); a MANAGER has no access (403)
router.post("/:id/transfer", authenticate, userLimiter, authorize(...ADMIN_ROLES), validate(idParams, "params"), validate(transferEmployeeSchema), controller.transfer);
router.get("/:id/transfers", authenticate, userLimiter, authorize(...ADMIN_ROLES, EMPLOYEE), validate(idParams, "params"), validate(listTransfersQuerySchema, "query"), controller.list);

module.exports = router;
