const express = require("express");
const authenticate = require("../../middlewares/authenticate");
const { userLimiter } = require("../../middlewares/rateLimit");
const authorize = require("../../middlewares/authorize");
const validate = require("../../middlewares/validate");
const { SUPER_ADMIN } = require("../../utils/permissions");
const controller = require("./subscriptions.controller");
const {
  idParams,
  moduleParams,
  createPlanSchema,
  setSubscriptionSchema,
  setModuleSchema,
  exceptionSchema,
} = require("./subscriptions.schemas");

// Plans, subscriptions and modules are a PLATFORM matter: only a SUPER_ADMIN reaches any of this (an ADMIN does not even see their own Organization's plan here).
// Every route says so itself; the service says it again (permissions.assertPlatformAdmin).
const platform = [authenticate, userLimiter, authorize(SUPER_ADMIN)];

// /api/subscription-plans: the catalog of plans. A plan is created and then fixed: there is no update and no delete.
const plansRouter = express.Router();
plansRouter.use(...platform);
plansRouter.get("/", controller.listPlans);
plansRouter.post("/", validate(createPlanSchema), controller.createPlan);

// /api/organizations/:id/...: the plan and the modules of ONE Organization (a second router on the same prefix as the Organizations router, which only has "/" and "/:id").
// It has NO router-level middleware on purpose: it is mounted BEFORE the Organizations router, whose own router-level authenticate / rate limit would otherwise run a
// second time for the requests that fall through to it; each route carries its own, so a request is authenticated and counted exactly once either way.
const organizationRouter = express.Router();
organizationRouter.get("/:id/subscription", ...platform, validate(idParams, "params"), controller.getSubscription);
organizationRouter.put("/:id/subscription", ...platform, validate(idParams, "params"), validate(setSubscriptionSchema), controller.setSubscription);
organizationRouter.get("/:id/modules", ...platform, validate(idParams, "params"), controller.listModules);
organizationRouter.put("/:id/modules/:code", ...platform, validate(moduleParams, "params"), validate(setModuleSchema), controller.setModuleEnabled);
organizationRouter.post("/:id/modules/:code/exception", ...platform, validate(moduleParams, "params"), validate(exceptionSchema), controller.grantException);
organizationRouter.delete("/:id/modules/:code/exception", ...platform, validate(moduleParams, "params"), validate(exceptionSchema), controller.revokeException);

module.exports = { plansRouter, organizationRouter };
