const asyncHandler = require("../../utils/asyncHandler");
const unitsService = require("./org-units.service");

const create = asyncHandler(async (req, res) => {
  res.status(201).json(await unitsService.createUnit(req.user, req.body));
});

const tree = asyncHandler(async (req, res) => {
  res.json(await unitsService.getTree(req.user, req.query));
});

const getOne = asyncHandler(async (req, res) => {
  res.json(await unitsService.getUnit(req.user, req.params.id));
});

const managers = asyncHandler(async (req, res) => {
  res.json(await unitsService.listUnitManagers(req.user, req.params.id, req.query));
});

const update = asyncHandler(async (req, res) => {
  res.json(await unitsService.updateUnit(req.user, req.params.id, req.body));
});

const remove = asyncHandler(async (req, res) => {
  await unitsService.deleteUnit(req.user, req.params.id);
  res.status(204).send();
});

module.exports = { create, tree, getOne, managers, update, remove };
