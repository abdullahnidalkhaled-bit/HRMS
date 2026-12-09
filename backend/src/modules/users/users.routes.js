const router = require("express").Router();
const authenticate = require("../../middlewares/authenticate");
const { userLimiter } = require("../../middlewares/rateLimit");
const authorize = require("../../middlewares/authorize");
const { ADMIN_ROLES, MANAGER } = require("../../utils/permissions");
const validate = require("../../middlewares/validate");
const controller = require("./users.controller");
const {
  idParams,
  createUserSchema,
  updateUserSchema,
  listUsersQuerySchema,
} = require("./users.schemas");

router.use(authenticate, userLimiter);

// Who may call an endpoint is decided here; what they may do to whom, and in which Organization, by the service (utils/permissions.js).
router.post(
  "/",
  authorize(...ADMIN_ROLES),
  validate(createUserSchema),
  controller.create,
);
router.get(
  "/",
  authorize(...ADMIN_ROLES, MANAGER),
  validate(listUsersQuerySchema, "query"),
  controller.list,
);
router.get("/:id", validate(idParams, "params"), controller.getOne);
router.patch(
  "/:id",
  validate(idParams, "params"),
  validate(updateUserSchema),
  controller.update,
);
router.delete(
  "/:id",
  authorize(...ADMIN_ROLES),
  validate(idParams, "params"),
  controller.deactivate,
);

module.exports = router;
