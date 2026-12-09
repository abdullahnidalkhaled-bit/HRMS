const { z } = require("zod");

// All four roles are valid VALUES here, on purpose: whether a caller may grant one is a decision of the policy (utils/permissions.js),
// which answers 403 and writes the attempt to the audit trail. A schema that left SUPER_ADMIN out would answer a plain 400 and hide it.
const role = z.enum(["SUPER_ADMIN", "ADMIN", "MANAGER", "EMPLOYEE"]);

const password = z
  .string()
  .min(8, "Password must be at least 8 characters")
  .max(128)
  .regex(/[A-Za-z]/, "Password must contain a letter")
  .regex(/\d/, "Password must contain a digit");

const name = z.string().trim().min(2).max(100);
const email = z.string().trim().toLowerCase().email().max(254);
const orgUnitId = z.string().uuid().nullable();

const idParams = z.object({ id: z.string().uuid() });

// organizationId is accepted when an account is CREATED, and means something for a SUPER_ADMIN only: the Organization of a new ADMIN. For
// everybody else it must be their own Organization (or absent): it is checked against the caller's own, never trusted. It is NOT a field
// of the update schema: an account never changes Organization through the API.
const createUserSchema = z
  .object({
    name,
    email,
    password,
    role: role.default("EMPLOYEE"),
    orgUnitId: orgUnitId.optional(),
    organizationId: z.string().uuid().optional(),
  })
  .strict();

// Which fields each actor may really change is decided in the service. Unknown fields - organizationId among them - are refused (400), so
// they cannot reach a protected column.
const updateUserSchema = z
  .object({
    name,
    email,
    password,
    currentPassword: z.string().max(128),
    role,
    isActive: z.boolean(),
    orgUnitId,
  })
  .partial()
  .strict()
  .refine(
    (data) => Object.keys(data).length > 0,
    "At least one field is required",
  );

const listUsersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  orgUnitId: z.string().uuid().optional(),
  role: role.optional(),
  isActive: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
  search: z.string().trim().max(100).optional(),
  organizationId: z.string().uuid().optional(), // a SUPER_ADMIN narrows the list to one Organization; for anybody else it must be their own
});

module.exports = {
  // the same rules for every way a password or an e-mail address enters the system (API, password reset, seed)
  passwordPolicy: password,
  emailField: email,
  idParams,
  createUserSchema,
  updateUserSchema,
  listUsersQuerySchema,
};
