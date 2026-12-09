const router = require("express").Router();
const authenticate = require("../../middlewares/authenticate");
const { userLimiter } = require("../../middlewares/rateLimit");
const authorize = require("../../middlewares/authorize");
const { ADMIN_ROLES, MANAGER } = require("../../utils/permissions");
const validate = require("../../middlewares/validate");
const controller = require("./org-units.controller");
const {
  idParams,
  createUnitSchema,
  updateUnitSchema,
  treeQuerySchema,
  managersQuerySchema,
} = require("./org-units.schemas");

router.use(authenticate, userLimiter);

router.get("/tree", validate(treeQuerySchema, "query"), controller.tree); // must stay before '/:id'
router.get("/:id", validate(idParams, "params"), controller.getOne);
// the managers of a unit: administrators, and a manager for the units of their own subtree (an employee: 403)
router.get("/:id/managers", authorize(...ADMIN_ROLES, MANAGER), validate(idParams, "params"), validate(managersQuerySchema, "query"), controller.managers);
// Who may call is decided here; which Organization they may act in, by the service (utils/permissions.js).
router.post(
  "/",
  authorize(...ADMIN_ROLES),
  validate(createUnitSchema),
  controller.create,
);
router.patch(
  "/:id",
  authorize(...ADMIN_ROLES),
  validate(idParams, "params"),
  validate(updateUnitSchema),
  controller.update,
);
router.delete(
  "/:id",
  authorize(...ADMIN_ROLES),
  validate(idParams, "params"),
  controller.remove,
);

module.exports = router;
