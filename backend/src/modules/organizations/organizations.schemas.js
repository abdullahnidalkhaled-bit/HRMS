const { z } = require("zod");
const { emailField, passwordPolicy } = require("../users/users.schemas");

const idParams = z.object({ id: z.string().uuid() });
const name = z.string().trim().min(2).max(100);

// An Organization is born complete: the database requires at least one unit (and an ACTIVE Organization an active one), and the approved
// rule says it always has an active ADMIN. So the request carries the NAME of its first unit - chosen by the SUPER_ADMIN: the system never
// invents a placeholder unit - and its first administrator, who must replace the given password at the first login.
const createOrganizationSchema = z
  .object({
    name,
    unitName: z.string().trim().min(1).max(100),
    admin: z.object({ name, email: emailField, password: passwordPolicy }).strict(),
  })
  .strict();

const updateOrganizationSchema = z
  .object({ name, isActive: z.boolean() })
  .partial()
  .strict()
  .refine((data) => Object.keys(data).length > 0, "At least one field is required");

const listOrganizationsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  isActive: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
  search: z.string().trim().max(100).optional(),
});

module.exports = { idParams, createOrganizationSchema, updateOrganizationSchema, listOrganizationsQuerySchema };
