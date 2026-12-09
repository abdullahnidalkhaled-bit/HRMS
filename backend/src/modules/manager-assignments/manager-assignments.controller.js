const asyncHandler = require("../../utils/asyncHandler");
const service = require("./manager-assignments.service");

const assign = asyncHandler(async (req, res) => {
  res.json(await service.assignManager(req.user, req.params.id, req.body));
});

const list = asyncHandler(async (req, res) => {
  res.json(await service.listAssignments(req.user, req.params.id, req.query));
});

module.exports = { assign, list };
