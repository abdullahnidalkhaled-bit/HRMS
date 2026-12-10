const asyncHandler = require("../../utils/asyncHandler");
const service = require("./employee-transfers.service");

const transfer = asyncHandler(async (req, res) => {
  res.json(await service.transferEmployee(req.user, req.params.id, req.body));
});

const list = asyncHandler(async (req, res) => {
  res.json(await service.listTransfers(req.user, req.params.id, req.query));
});

module.exports = { transfer, list };
