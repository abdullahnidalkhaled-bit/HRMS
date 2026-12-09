const asyncHandler = require("../../utils/asyncHandler");
const usersService = require("./users.service");

const create = asyncHandler(async (req, res) => {
  res.status(201).json(await usersService.createUser(req.user, req.body));
});

const list = asyncHandler(async (req, res) => {
  res.json(await usersService.listUsers(req.user, req.query));
});

const getOne = asyncHandler(async (req, res) => {
  res.json(await usersService.getUser(req.user, req.params.id));
});

const update = asyncHandler(async (req, res) => {
  res.json(await usersService.updateUser(req.user, req.params.id, req.body));
});

const deactivate = asyncHandler(async (req, res) => {
  res.json(await usersService.deactivateUser(req.user, req.params.id));
});

module.exports = { create, list, getOne, update, deactivate };
