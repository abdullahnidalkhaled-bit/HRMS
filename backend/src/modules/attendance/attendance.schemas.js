const { z } = require("zod");

const isRealDate = (value) => {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
};

const dateString = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use format YYYY-MM-DD")
  .refine(isRealDate, "Invalid date");

const idParams = z.object({ id: z.string().uuid() });

// Admin correction: the new check-out (an ISO 8601 instant WITH an offset, so there is no guessing
// about time zones) and why it is being changed. Unknown fields are rejected.
const correctAttendanceSchema = z
  .object({
    checkOutAt: z.iso.datetime({ offset: true }).transform((value) => new Date(value)),
    reason: z.string().trim().min(3, "Reason must be at least 3 characters").max(500),
  })
  .strict();

const listAttendanceQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    from: dateString.optional(),
    to: dateString.optional(),
    userId: z.string().uuid().optional(),
    organizationId: z.string().uuid().optional(), // accepted for compatibility, never believed: it must be the caller's own Organization (403 otherwise)
    // Voided sessions (accidental check-outs) are left out of every list. Asking for them is honoured only for who may see them (utils/permissions.js,
    // voidedAttendanceVisibility: an ADMIN, every one of the Organization; an EMPLOYEE, their own in /me); for everybody else it is ignored.
    includeVoided: z
      .enum(["true", "false"])
      .transform((v) => v === "true")
      .optional(),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, {
    message: '"from" must not be after "to"',
    path: ["from"],
  });

module.exports = { idParams, correctAttendanceSchema, listAttendanceQuerySchema };
