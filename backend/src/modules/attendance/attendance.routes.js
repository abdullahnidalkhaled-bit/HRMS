const router = require("express").Router();
const authenticate = require("../../middlewares/authenticate");
const { userLimiter } = require("../../middlewares/rateLimit");
const authorize = require("../../middlewares/authorize");
const { ADMIN_ROLES, MANAGER, MEMBER_ROLES } = require("../../utils/permissions");
const validate = require("../../middlewares/validate");
const controller = require("./attendance.controller");
const {
  idParams,
  correctAttendanceSchema,
  listAttendanceQuerySchema,
} = require("./attendance.schemas");

router.use(authenticate, userLimiter);

// Attendance is recorded by the people who work in a unit - MANAGER and EMPLOYEE - and by nobody else: a SUPER_ADMIN and an ADMIN do not
// check in or out (403), whatever they send. The rule is here, in the backend, not in a hidden button.
router.post("/check-in", authorize(...MEMBER_ROLES), controller.checkIn);
router.post("/check-out", authorize(...MEMBER_ROLES), controller.checkOut);
router.get(
  "/me",
  validate(listAttendanceQuerySchema, "query"),
  controller.listMine,
);
router.get(
  "/",
  authorize(...ADMIN_ROLES, MANAGER),
  validate(listAttendanceQuerySchema, "query"),
  controller.listTeam,
);
router.patch(
  "/:id",
  authorize(...ADMIN_ROLES),
  validate(idParams, "params"),
  validate(correctAttendanceSchema),
  controller.correct,
);

module.exports = router;
