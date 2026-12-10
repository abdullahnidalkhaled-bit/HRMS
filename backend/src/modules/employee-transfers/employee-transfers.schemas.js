const { z } = require("zod");

const idParams = z.object({ id: z.string().uuid() });

// What the request may say: which unit, and why. The Organization is NEVER part of it - it is the employee's, read from the database - and neither is who the
// actor is or when the transfer takes effect (the database clock). Unknown fields are refused.
const transferEmployeeSchema = z
  .object({
    orgUnitId: z.string().uuid(),
    reason: z.string().trim().min(3, "Reason must be at least 3 characters").max(500).optional(),
  })
  .strict();

const listTransfersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

module.exports = { idParams, transferEmployeeSchema, listTransfersQuerySchema };
