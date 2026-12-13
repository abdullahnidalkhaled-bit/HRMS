const asyncHandler = require("../../utils/asyncHandler");
const subscriptionsService = require("./subscriptions.service");

const listPlans = asyncHandler(async (req, res) => {
  res.json(await subscriptionsService.listPlans(req.user));
});

const createPlan = asyncHandler(async (req, res) => {
  res.status(201).json(await subscriptionsService.createPlan(req.user, req.body));
});

const getSubscription = asyncHandler(async (req, res) => {
  res.json(await subscriptionsService.getSubscription(req.user, req.params.id));
});

const setSubscription = asyncHandler(async (req, res) => {
  res.json(await subscriptionsService.setSubscription(req.user, req.params.id, req.body));
});

const listModules = asyncHandler(async (req, res) => {
  res.json(await subscriptionsService.listModules(req.user, req.params.id));
});

const setModuleEnabled = asyncHandler(async (req, res) => {
  res.json(await subscriptionsService.setModuleEnabled(req.user, req.params.id, req.params.code, req.body));
});

const grantException = asyncHandler(async (req, res) => {
  res.status(201).json(await subscriptionsService.grantException(req.user, req.params.id, req.params.code, req.body));
});

const revokeException = asyncHandler(async (req, res) => {
  res.json(await subscriptionsService.revokeException(req.user, req.params.id, req.params.code, req.body));
});

module.exports = { listPlans, createPlan, getSubscription, setSubscription, listModules, setModuleEnabled, grantException, revokeException };
