const express = require("express");
const authenticate = require("../../middlewares/authenticate");
const { userLimiter } = require("../../middlewares/rateLimit");
const authorize = require("../../middlewares/authorize");
const validate = require("../../middlewares/validate");
const { SUPER_ADMIN, ADMIN } = require("../../utils/permissions");
const controller = require("./subscriptions.controller");
const {
  idParams,
  moduleParams,
  catalogParams,
  updateModuleSchema,
  createPlanSchema,
  updatePlanSchema,
  planModuleSchema,
  listPlansQuerySchema,
  setSubscriptionSchema,
  subscriptionStatusSchema,
  historyQuerySchema,
  setModuleSchema,
  exceptionSchema,
  exceptionsQuerySchema,
} = require("./subscriptions.schemas");

// The module catalog, the plans, the subscriptions and the modules of the Organizations are a PLATFORM matter: only a SUPER_ADMIN reaches any of this (an ADMIN does not even see their
// own Organization's plan through these routes: GET /api/subscription is theirs). Every route says so itself; the service says it again (permissions.assertPlatformAdmin).
const platform = [authenticate, userLimiter, authorize(SUPER_ADMIN)];

// /api/modules: the catalog of OPTIONAL modules. A module is not created through the API (the catalog is managed by releases) and its code never changes; a SUPER_ADMIN renames,
// describes, offers or withdraws it.
const modulesRouter = express.Router();
modulesRouter.use(...platform);
modulesRouter.get("/", controller.listCatalog);
modulesRouter.get("/:code", validate(catalogParams, "params"), controller.getCatalogModule);
modulesRouter.patch("/:code", validate(catalogParams, "params"), validate(updateModuleSchema), controller.updateCatalogModule);

// /api/subscription-plans: the catalog of plans. A plan is created, described, offered or withdrawn, and its entitlements (the modules it includes) are switched on and off; it is
// never deleted, and its code never changes.
const plansRouter = express.Router();
plansRouter.use(...platform);
plansRouter.get("/", validate(listPlansQuerySchema, "query"), controller.listPlans);
plansRouter.post("/", validate(createPlanSchema), controller.createPlan);
plansRouter.get("/:id", validate(idParams, "params"), controller.getPlan);
plansRouter.patch("/:id", validate(idParams, "params"), validate(updatePlanSchema), controller.updatePlan);
plansRouter.put("/:id/modules/:code", validate(moduleParams, "params"), validate(planModuleSchema), controller.setPlanModule);

// /api/organizations/:id/...: the plan and the modules of ONE Organization (a second router on the same prefix as the Organizations router, which only has "/" and "/:id").
// It has NO router-level middleware on purpose: it is mounted BEFORE the Organizations router, whose own router-level authenticate / rate limit would otherwise run a
// second time for the requests that fall through to it; each route carries its own, so a request is authenticated and counted exactly once either way.
const organizationRouter = express.Router();
organizationRouter.get("/:id/subscription", ...platform, validate(idParams, "params"), controller.getSubscription);
organizationRouter.put("/:id/subscription", ...platform, validate(idParams, "params"), validate(setSubscriptionSchema), controller.setSubscription);
organizationRouter.patch("/:id/subscription", ...platform, validate(idParams, "params"), validate(subscriptionStatusSchema), controller.setSubscriptionStatus);
organizationRouter.get("/:id/subscription/history", ...platform, validate(idParams, "params"), validate(historyQuerySchema, "query"), controller.getSubscriptionHistory);
organizationRouter.get("/:id/modules", ...platform, validate(idParams, "params"), controller.listModules);
organizationRouter.put("/:id/modules/:code", ...platform, validate(moduleParams, "params"), validate(setModuleSchema), controller.setModuleEnabled);
organizationRouter.get("/:id/modules/:code/history", ...platform, validate(moduleParams, "params"), validate(historyQuerySchema, "query"), controller.getModuleHistory);
organizationRouter.get("/:id/modules/:code/exceptions", ...platform, validate(moduleParams, "params"), validate(exceptionsQuerySchema, "query"), controller.listExceptions);
organizationRouter.post("/:id/modules/:code/exception", ...platform, validate(moduleParams, "params"), validate(exceptionSchema), controller.grantException);
organizationRouter.delete("/:id/modules/:code/exception", ...platform, validate(moduleParams, "params"), validate(exceptionSchema), controller.revokeException);

// /api/subscription: what an ADMIN may READ about THEIR OWN Organization (read only; the Organization is the authenticated user's, never a parameter). A SUPER_ADMIN, a MANAGER and an
// EMPLOYEE are refused: the platform uses the explicit routes above, and nobody else administers or reads subscriptions.
const ownRouter = express.Router();
ownRouter.get("/", authenticate, userLimiter, authorize(ADMIN), controller.getOwnSubscription);

module.exports = { modulesRouter, plansRouter, organizationRouter, ownRouter };
