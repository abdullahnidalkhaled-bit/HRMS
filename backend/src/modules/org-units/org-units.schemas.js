const { z } = require("zod");

const name = z.string().trim().min(1).max(100);
const parentId = z.string().uuid().nullable();

const idParams = z.object({ id: z.string().uuid() });

// Units belong to the Organization of the ADMIN who creates them, read from the database: the request has no organizationId (a field that names one is
// refused, strictly), because there is no Organization for anybody to name. A child unit takes its parent's, a root unit the caller's.
const createUnitSchema = z.object({ name, parentId: parentId.optional() }).strict();

// GET /api/org-units/tree takes no parameter: everybody sees the units of their own Organization (an ADMIN all of them, a MANAGER their subtree, an EMPLOYEE their unit).
const treeQuerySchema = z.object({}).strict();

const updateUnitSchema = z
  .object({ name, parentId })
  .partial()
  .strict()
  .refine(
    (data) => Object.keys(data).length > 0,
    "At least one field is required",
  );

// GET /api/org-units/:id/managers
const managersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  isActive: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
});

module.exports = { idParams, createUnitSchema, updateUnitSchema, treeQuerySchema, managersQuerySchema };
