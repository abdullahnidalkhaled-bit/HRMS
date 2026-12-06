const router = require("express").Router();
const authenticate = require("../../middlewares/authenticate");
const { userLimiter } = require("../../middlewares/rateLimit");
const authorize = require("../../middlewares/authorize");
const validate = require("../../middlewares/validate");
const controller = require("./attendance.controller");
const {
  idParams,
  correctAttendanceSchema,
  listAttendanceQuerySchema,
} = require("./attendance.schemas");

router.use(authenticate, userLimiter);

router.post("/check-in", controller.checkIn);
router.post("/check-out", controller.checkOut);
router.get(
  "/me",
  validate(listAttendanceQuerySchema, "query"),
  controller.listMine,
);
router.get(
  "/",
  authorize("ADMIN", "MANAGER"),
  validate(listAttendanceQuerySchema, "query"),
  controller.listTeam,
);
router.patch(
  "/:id",
  authorize("ADMIN"),
  validate(idParams, "params"),
  validate(correctAttendanceSchema),
  controller.correct,
);

module.exports = router;
