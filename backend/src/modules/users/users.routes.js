const router = require("express").Router();
const authenticate = require("../../middlewares/authenticate");
const { userLimiter } = require("../../middlewares/rateLimit");
const authorize = require("../../middlewares/authorize");
const { SUPER_ADMIN, ADMIN, MANAGER } = require("../../utils/permissions");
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
//   create / deactivate   a SUPER_ADMIN (the ADMIN accounts of any Organization) and an ADMIN (MANAGER and EMPLOYEE accounts of their own); never a MANAGER or an EMPLOYEE
//   list                  also a MANAGER (their subtree, and the other managers' account information); a SUPER_ADMIN is shown the ADMIN accounts only
//   read / update         every role reaches the service, which decides: anybody changes their own name and password, an administrator the accounts it manages, and a
//                         MANAGER activates or deactivates an EMPLOYEE of their unit subtree with { isActive } and nothing else
router.post(
  "/",
  authorize(SUPER_ADMIN, ADMIN),
  validate(createUserSchema),
  controller.create,
);
router.get(
  "/",
  authorize(SUPER_ADMIN, ADMIN, MANAGER),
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
  authorize(SUPER_ADMIN, ADMIN),
  validate(idParams, "params"),
  controller.deactivate,
);

module.exports = router;
