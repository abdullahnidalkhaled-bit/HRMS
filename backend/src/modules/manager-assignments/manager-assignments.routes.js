const router = require("express").Router();
const authenticate = require("../../middlewares/authenticate");
const { userLimiter } = require("../../middlewares/rateLimit");
const authorize = require("../../middlewares/authorize");
const validate = require("../../middlewares/validate");
const { ADMIN_ROLES } = require("../../utils/permissions");
const controller = require("./manager-assignments.controller");
const { idParams, assignManagerSchema, listAssignmentsQuerySchema } = require("./manager-assignments.schemas");

// Only an administrator reaches any of this; which managers an ADMIN may touch (their own Organization's) is decided by the service (utils/permissions.js).
// A MANAGER or an EMPLOYEE is a 403 here: managers do not assign managers, and nobody changes their own assignment.
router.use(authenticate, userLimiter, authorize(...ADMIN_ROLES));

router.put("/:id/assignment", validate(idParams, "params"), validate(assignManagerSchema), controller.assign);
router.get("/:id/assignments", validate(idParams, "params"), validate(listAssignmentsQuerySchema, "query"), controller.list);

module.exports = router;
