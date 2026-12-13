const { z } = require("zod");
const { emailField, passwordPolicy } = require("../users/users.schemas");

const idParams = z.object({ id: z.string().uuid() });
const name = z.string().trim().min(2).max(100);

// An Organization is born IN SETUP: it has its name and its first ADMIN (who must replace the given password at the first login), and NO unit - units are
// the business of that ADMIN, never of the platform identity, and the system never invents a placeholder one. The first unit the ADMIN creates completes the
// setup. A unit name in this request is therefore refused (strict): there is nothing here for it to mean.
const createOrganizationSchema = z
  .object({
    name,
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
  // true: the Organizations whose setup is complete; false: those still being set up (their first ADMIN has not created the first unit yet)
  setupComplete: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
});

module.exports = { idParams, createOrganizationSchema, updateOrganizationSchema, listOrganizationsQuerySchema };
