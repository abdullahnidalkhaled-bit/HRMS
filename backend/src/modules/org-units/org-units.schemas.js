const { z } = require("zod");

const name = z.string().trim().min(1).max(100);
const parentId = z.string().uuid().nullable();

const idParams = z.object({ id: z.string().uuid() });

// organizationId matters for a SUPER_ADMIN creating a ROOT unit (they have no Organization of their own: they name it). For an ADMIN it
// must be their own Organization or absent; it is checked against the caller's own, never trusted. A child unit takes its parent's.
const organizationId = z.string().uuid();

const createUnitSchema = z
  .object({ name, parentId: parentId.optional(), organizationId: organizationId.optional() })
  .strict();

// GET /api/org-units/tree?organizationId=: a SUPER_ADMIN narrows the tree to one Organization; anybody else may only name their own.
const treeQuerySchema = z.object({ organizationId: organizationId.optional() });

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
