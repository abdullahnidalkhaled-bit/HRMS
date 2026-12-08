const router = require("express").Router();
const authenticate = require("../../middlewares/authenticate");
const { userLimiter } = require("../../middlewares/rateLimit");
const authorize = require("../../middlewares/authorize");
const validate = require("../../middlewares/validate");
const controller = require("./org-units.controller");
const {
  idParams,
  createUnitSchema,
  updateUnitSchema,
} = require("./org-units.schemas");

router.use(authenticate, userLimiter);

router.get("/tree", controller.tree); // must stay before '/:id'
router.get("/:id", validate(idParams, "params"), controller.getOne);
router.post(
  "/",
  authorize("ADMIN"),
  validate(createUnitSchema),
  controller.create,
);
router.patch(
  "/:id",
  authorize("ADMIN"),
  validate(idParams, "params"),
  validate(updateUnitSchema),
  controller.update,
);
router.delete(
  "/:id",
  authorize("ADMIN"),
  validate(idParams, "params"),
  controller.remove,
);

module.exports = router;
