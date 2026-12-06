const router = require("express").Router();
const authenticate = require("../../middlewares/authenticate");
const { userLimiter } = require("../../middlewares/rateLimit");
const authorize = require("../../middlewares/authorize");
const validate = require("../../middlewares/validate");
const controller = require("./users.controller");
const {
  idParams,
  createUserSchema,
  updateUserSchema,
  listUsersQuerySchema,
} = require("./users.schemas");

router.use(authenticate, userLimiter);

router.post(
  "/",
  authorize("ADMIN", "MANAGER", "EMPLOYEE"),
  validate(createUserSchema),
  controller.create,
);
router.get(
  "/",
  authorize("ADMIN", "MANAGER"),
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
  authorize("ADMIN"),
  validate(idParams, "params"),
  controller.deactivate,
);

module.exports = router;
