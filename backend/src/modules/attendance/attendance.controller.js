const asyncHandler = require("../../utils/asyncHandler");
const attendanceService = require("./attendance.service");

// Check-in and check-out are about the CALLER and nobody else: the service takes the authenticated user, there is no id in the request to name another employee.
const checkIn = asyncHandler(async (req, res) => {
  res.status(201).json(await attendanceService.checkIn(req.user));
});

const checkOut = asyncHandler(async (req, res) => {
  res.json(await attendanceService.checkOut(req.user));
});

const correct = asyncHandler(async (req, res) => {
  res.json(await attendanceService.correctAttendance(req.user, req.params.id, req.body));
});

const listMine = asyncHandler(async (req, res) => {
  res.json(await attendanceService.listMine(req.user, req.query));
});

const listTeam = asyncHandler(async (req, res) => {
  res.json(await attendanceService.listTeam(req.user, req.query));
});

module.exports = { checkIn, checkOut, correct, listMine, listTeam };
