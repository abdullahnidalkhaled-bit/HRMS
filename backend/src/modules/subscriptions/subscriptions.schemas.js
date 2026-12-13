const { z } = require("zod");

const CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/; // the CHECKs of "Module" and "SubscriptionPlan": upper case, digits, underscore

const code = z.string().regex(CODE_PATTERN, "Use upper case letters, digits and underscores, starting with a letter (2 to 64 characters)");
const reason = z.string().trim().min(3, "Reason must be at least 3 characters").max(500);

const idParams = z.object({ id: z.string().uuid() });
const moduleParams = z.object({ id: z.string().uuid(), code });

// A plan is FIXED when it is created (no update, no delete): to change what an Organization gets, it is moved to another plan. It may include no module at all.
const createPlanSchema = z
  .object({
    code,
    name: z.string().trim().min(2).max(100),
    description: z.string().trim().min(1).max(500).optional(),
    moduleCodes: z.array(code).max(50),
  })
  .strict();

// `null` = the Organization has no plan. The key itself is required: an empty body is a mistake, not "no plan".
const setSubscriptionSchema = z.object({ planId: z.string().uuid().nullable() }).strict();

// Activating or deactivating a module of one Organization. Only a SUPER_ADMIN does it; assigning a plan never does.
const setModuleSchema = z.object({ isEnabled: z.boolean() }).strict();

// An exception grants ENTITLEMENT (the module is available although the plan lacks it) and activates nothing; revoking it ends the entitlement. Both say why.
const exceptionSchema = z.object({ reason }).strict();

module.exports = { idParams, moduleParams, createPlanSchema, setSubscriptionSchema, setModuleSchema, exceptionSchema };
