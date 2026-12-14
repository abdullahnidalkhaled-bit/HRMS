const { z } = require("zod");

const CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/; // the CHECKs of "Module" and "SubscriptionPlan": upper case, digits, underscore

const code = z.string().regex(CODE_PATTERN, "Use upper case letters, digits and underscores, starting with a letter (2 to 64 characters)");
const reason = z.string().trim().min(3, "Reason must be at least 3 characters").max(500);
const name = z.string().trim().min(2).max(100);
const description = z.string().trim().min(1).max(500);

const idParams = z.object({ id: z.string().uuid() });
const moduleParams = z.object({ id: z.string().uuid(), code });
const catalogParams = z.object({ code });

const page = z.coerce.number().int().min(1).default(1);
const limit = z.coerce.number().int().min(1).max(100).default(20);
const booleanQuery = z.enum(["true", "false"]).transform((value) => value === "true");
const atLeastOne = [(data) => Object.keys(data).length > 0, "At least one field is required"];

// ---- the module catalog ----------------------------------------------------------------------------------------------------------------------
// A module is NOT created through the API (the catalog is managed by releases: a module that no code enforces would promise something nothing delivers) and its code never
// changes. A SUPER_ADMIN changes how it is shown and whether it is offered at all: a module that is not active is available to nobody, at once.
const updateModuleSchema = z
  .object({ name, description: description.nullable(), isActive: z.boolean() })
  .partial()
  .strict()
  .refine(...atLeastOne);

// ---- plans -----------------------------------------------------------------------------------------------------------------------------------
// A plan describes entitlements and activates nothing. It may include no module at all; its modules must exist in the catalog and be active.
const createPlanSchema = z
  .object({
    code,
    name,
    description: description.optional(),
    moduleCodes: z.array(code).max(50),
  })
  .strict();

// The code never changes. A plan that is not active cannot be assigned any more; the organizations already on it keep what it entitles them to until they are moved.
const updatePlanSchema = z
  .object({ name, description: description.nullable(), isActive: z.boolean() })
  .partial()
  .strict()
  .refine(...atLeastOne);

// One entitlement of a plan: included (on) or not (off). It is switched, never deleted, and takes effect at once for every organization on the plan.
const planModuleSchema = z.object({ isIncluded: z.boolean() }).strict();

const listPlansQuerySchema = z.object({ page, limit, isActive: booleanQuery.optional() });

// ---- the subscription of one Organization -----------------------------------------------------------------------------------------------------
// `null` = the Organization has no plan. The key itself is required: an empty body is a mistake, not "no plan".
const setSubscriptionSchema = z.object({ planId: z.string().uuid().nullable() }).strict();

// Suspending a subscription makes every optional module unavailable to the Organization at once (nothing is deleted); reactivating brings back what its activations and
// entitlements say. There is no other state: no cancellation, no renewal, no expiry.
const subscriptionStatusSchema = z.object({ status: z.enum(["ACTIVE", "SUSPENDED"]), reason }).strict();

const historyQuerySchema = z.object({ page, limit });

// ---- the modules of one Organization ----------------------------------------------------------------------------------------------------------
// Activating or deactivating a module of one Organization. Only a SUPER_ADMIN does it; assigning a plan never does; activating needs the organization's entitlement.
const setModuleSchema = z.object({ isEnabled: z.boolean() }).strict();

// An exception grants ENTITLEMENT (the module is available although the plan lacks it) and activates nothing; revoking it ends the entitlement. Both say why.
const exceptionSchema = z.object({ reason }).strict();

const exceptionsQuerySchema = z.object({ page, limit, status: z.enum(["active", "all"]).default("all") });

module.exports = {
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
};
