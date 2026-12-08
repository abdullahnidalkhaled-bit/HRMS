const { z } = require("zod");

const name = z.string().trim().min(1).max(100);
const parentId = z.string().uuid().nullable();

const idParams = z.object({ id: z.string().uuid() });

const createUnitSchema = z
  .object({ name, parentId: parentId.optional() })
  .strict();

const updateUnitSchema = z
  .object({ name, parentId })
  .partial()
  .strict()
  .refine(
    (data) => Object.keys(data).length > 0,
    "At least one field is required",
  );

module.exports = { idParams, createUnitSchema, updateUnitSchema };
