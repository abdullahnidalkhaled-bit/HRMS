const asyncHandler = require("../../utils/asyncHandler");
const subscriptionsService = require("./subscriptions.service");

// The module catalog
const listCatalog = asyncHandler(async (req, res) => {
  res.json(await subscriptionsService.listCatalog(req.user));
});

const getCatalogModule = asyncHandler(async (req, res) => {
  res.json(await subscriptionsService.getCatalogModule(req.user, req.params.code));
});

const updateCatalogModule = asyncHandler(async (req, res) => {
  res.json(await subscriptionsService.updateCatalogModule(req.user, req.params.code, req.body));
});

// Plans
const listPlans = asyncHandler(async (req, res) => {
  res.json(await subscriptionsService.listPlans(req.user, req.query));
});

const getPlan = asyncHandler(async (req, res) => {
  res.json(await subscriptionsService.getPlan(req.user, req.params.id));
});

const createPlan = asyncHandler(async (req, res) => {
  res.status(201).json(await subscriptionsService.createPlan(req.user, req.body));
});

const updatePlan = asyncHandler(async (req, res) => {
  res.json(await subscriptionsService.updatePlan(req.user, req.params.id, req.body));
});

const setPlanModule = asyncHandler(async (req, res) => {
  res.json(await subscriptionsService.setPlanModule(req.user, req.params.id, req.params.code, req.body));
});

// The subscription of one Organization
const getSubscription = asyncHandler(async (req, res) => {
  res.json(await subscriptionsService.getSubscription(req.user, req.params.id));
});

const setSubscription = asyncHandler(async (req, res) => {
  res.json(await subscriptionsService.setSubscription(req.user, req.params.id, req.body));
});

const setSubscriptionStatus = asyncHandler(async (req, res) => {
  res.json(await subscriptionsService.setSubscriptionStatus(req.user, req.params.id, req.body));
});

const getSubscriptionHistory = asyncHandler(async (req, res) => {
  res.json(await subscriptionsService.getSubscriptionHistory(req.user, req.params.id, req.query));
});

// What an ADMIN may read about their own Organization
const getOwnSubscription = asyncHandler(async (req, res) => {
  res.json(await subscriptionsService.getOwnSubscription(req.user));
});

// The modules of one Organization
const listModules = asyncHandler(async (req, res) => {
  res.json(await subscriptionsService.listModules(req.user, req.params.id));
});

const setModuleEnabled = asyncHandler(async (req, res) => {
  res.json(await subscriptionsService.setModuleEnabled(req.user, req.params.id, req.params.code, req.body));
});

const getModuleHistory = asyncHandler(async (req, res) => {
  res.json(await subscriptionsService.getModuleHistory(req.user, req.params.id, req.params.code, req.query));
});

// Exceptions
const grantException = asyncHandler(async (req, res) => {
  res.status(201).json(await subscriptionsService.grantException(req.user, req.params.id, req.params.code, req.body));
});

const revokeException = asyncHandler(async (req, res) => {
  res.json(await subscriptionsService.revokeException(req.user, req.params.id, req.params.code, req.body));
});

const listExceptions = asyncHandler(async (req, res) => {
  res.json(await subscriptionsService.listExceptions(req.user, req.params.id, req.params.code, req.query));
});

module.exports = {
  listCatalog,
  getCatalogModule,
  updateCatalogModule,
  listPlans,
  getPlan,
  createPlan,
  updatePlan,
  setPlanModule,
  getSubscription,
  setSubscription,
  setSubscriptionStatus,
  getSubscriptionHistory,
  getOwnSubscription,
  listModules,
  setModuleEnabled,
  getModuleHistory,
  grantException,
  revokeException,
  listExceptions,
};
