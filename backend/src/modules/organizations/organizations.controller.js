const asyncHandler = require("../../utils/asyncHandler");
const organizationsService = require("./organizations.service");

const create = asyncHandler(async (req, res) => {
  res.status(201).json(await organizationsService.createOrganization(req.user, req.body));
});

const list = asyncHandler(async (req, res) => {
  res.json(await organizationsService.listOrganizations(req.query));
});

const getOne = asyncHandler(async (req, res) => {
  res.json(await organizationsService.getOrganization(req.params.id));
});

const update = asyncHandler(async (req, res) => {
  res.json(await organizationsService.updateOrganization(req.user, req.params.id, req.body));
});

const deactivate = asyncHandler(async (req, res) => {
  res.json(await organizationsService.deactivateOrganization(req.user, req.params.id));
});

module.exports = { create, list, getOne, update, deactivate };
