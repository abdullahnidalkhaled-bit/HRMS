const router = require("express").Router();
const authenticate = require("../../middlewares/authenticate");
const { userLimiter } = require("../../middlewares/rateLimit");
const authorize = require("../../middlewares/authorize");
const validate = require("../../middlewares/validate");
const { SUPER_ADMIN } = require("../../utils/permissions");
const controller = require("./organizations.controller");
const {
  idParams,
  createOrganizationSchema,
  updateOrganizationSchema,
  listOrganizationsQuerySchema,
} = require("./organizations.schemas");

// Organizations are a system-level resource: only a SUPER_ADMIN reaches any of this. An ADMIN does not even see their own Organization here.
router.use(authenticate, userLimiter, authorize(SUPER_ADMIN));

router.post("/", validate(createOrganizationSchema), controller.create);
router.get("/", validate(listOrganizationsQuerySchema, "query"), controller.list);
router.get("/:id", validate(idParams, "params"), controller.getOne);
router.patch("/:id", validate(idParams, "params"), validate(updateOrganizationSchema), controller.update);
router.delete("/:id", validate(idParams, "params"), controller.deactivate);

module.exports = router;
