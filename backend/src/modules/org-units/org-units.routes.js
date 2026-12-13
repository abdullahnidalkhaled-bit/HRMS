const router = require("express").Router();
const authenticate = require("../../middlewares/authenticate");
const { userLimiter } = require("../../middlewares/rateLimit");
const authorize = require("../../middlewares/authorize");
const { ADMIN, MANAGER, EMPLOYEE } = require("../../utils/permissions");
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

// The units are the operational structure of ONE Organization: the platform identity (SUPER_ADMIN) has no part in them - it does not create, change, delete or even
// read a unit (403) - and what the others see of them is decided by the service (utils/permissions.js, utils/orgTree.js).
router.get("/tree", authorize(ADMIN, MANAGER, EMPLOYEE), validate(treeQuerySchema, "query"), controller.tree); // must stay before '/:id'
router.get("/:id", authorize(ADMIN, MANAGER, EMPLOYEE), validate(idParams, "params"), controller.getOne);
// the managers of a unit: the administrator, and a manager for the units of their own subtree (an employee: 403)
router.get("/:id/managers", authorize(ADMIN, MANAGER), validate(idParams, "params"), validate(managersQuerySchema, "query"), controller.managers);
// Only the ADMIN of the Organization creates and restructures its units (the first one, while the Organization is being set up, completes the setup).
router.post(
  "/",
  authorize(ADMIN),
  validate(createUnitSchema),
  controller.create,
);
router.patch(
  "/:id",
  authorize(ADMIN),
  validate(idParams, "params"),
  validate(updateUnitSchema),
  controller.update,
);
router.delete(
  "/:id",
  authorize(ADMIN),
  validate(idParams, "params"),
  controller.remove,
);

module.exports = router;
