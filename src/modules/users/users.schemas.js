const { z } = require("zod");

const role = z.enum(["ADMIN", "MANAGER", "EMPLOYEE"]);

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

const createUserSchema = z
  .object({
    name,
    email,
    password,
    role: role.default("EMPLOYEE"),
    orgUnitId: orgUnitId.optional(),
  })
  .strict();

// Which fields each actor may really change is decided in the service.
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
