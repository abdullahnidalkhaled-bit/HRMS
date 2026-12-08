const asyncHandler = require("../../utils/asyncHandler");
const unitsService = require("./org-units.service");

const create = asyncHandler(async (req, res) => {
  res.status(201).json(await unitsService.createUnit(req.body));
});

const tree = asyncHandler(async (req, res) => {
  res.json(await unitsService.getTree(req.user));
});

const getOne = asyncHandler(async (req, res) => {
  res.json(await unitsService.getUnit(req.user, req.params.id));
});

const update = asyncHandler(async (req, res) => {
  res.json(await unitsService.updateUnit(req.params.id, req.body));
});

const remove = asyncHandler(async (req, res) => {
  await unitsService.deleteUnit(req.params.id);
  res.status(204).send();
});

module.exports = { create, tree, getOne, update, remove };
