const router = require("express").Router();
const authenticate = require("../../middlewares/authenticate");
const { userLimiter } = require("../../middlewares/rateLimit");
const authorize = require("../../middlewares/authorize");
const requireModule = require("../../middlewares/requireModule");
const { ADMIN, MANAGER, MEMBER_ROLES } = require("../../utils/permissions");
const { ATTENDANCE } = require("../../utils/modules");
const validate = require("../../middlewares/validate");
const controller = require("./attendance.controller");
const {
  idParams,
  correctAttendanceSchema,
  listAttendanceQuerySchema,
} = require("./attendance.schemas");

router.use(authenticate, userLimiter);

// Attendance is an OPTIONAL module: for an Organization without it every route below answers 403 MODULE_NOT_AVAILABLE, historical reads included (the data is kept; the
// cleanup job is not a request and is not gated). The role is checked first, so a caller who may not use a route is told so and not about modules.
const attendanceModule = requireModule(ATTENDANCE);

// Attendance is recorded by the people who work in a unit - MANAGER and EMPLOYEE - and by nobody else: a SUPER_ADMIN and an ADMIN do not
// check in or out (403), whatever they send. The rule is here, in the backend, not in a hidden button.
router.post("/check-in", authorize(...MEMBER_ROLES), attendanceModule, controller.checkIn);
router.post("/check-out", authorize(...MEMBER_ROLES), attendanceModule, controller.checkOut);
// Your own attendance: a MANAGER or an EMPLOYEE. An ADMIN and a SUPER_ADMIN have none (403).
router.get(
  "/me",
  authorize(...MEMBER_ROLES),
  attendanceModule,
  validate(listAttendanceQuerySchema, "query"),
  controller.listMine,
);
// The attendance of others: an ADMIN (the whole Organization) and a MANAGER (their scope). A SUPER_ADMIN has no access to any Organization's attendance (403).
router.get(
  "/",
  authorize(ADMIN, MANAGER),
  attendanceModule,
  validate(listAttendanceQuerySchema, "query"),
  controller.listTeam,
);
router.patch(
  "/:id",
  authorize(ADMIN),
  attendanceModule,
  validate(idParams, "params"),
  validate(correctAttendanceSchema),
  controller.correct,
);

module.exports = router;
