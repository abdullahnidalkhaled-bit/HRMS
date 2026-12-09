const prisma = require("../../config/db");
const AppError = require("../../utils/AppError");
const audit = require("../../utils/audit");
const { hashPassword } = require("../../utils/password");
const { emailField, passwordPolicy } = require("../users/users.schemas");

// THE FIRST SUPER_ADMIN. There is no registration endpoint, and no HTTP route at all that can create a SUPER_ADMIN: the root account is made
// by an operator who has access to the server and to the database, with a credential the operator supplies (prisma/bootstrap-super-admin.js
// reads it from the environment; README, "SUPER_ADMIN bootstrap"). This is the function behind that script.
//
// What it guarantees:
//   - it creates a SUPER_ADMIN only while NONE exists (any, active or not): a second run is refused with ALREADY_BOOTSTRAPPED and changes
//     nothing. Of several runs at the same moment exactly one wins: they take ONE transaction-scoped advisory lock, and the second sees the
//     first one's committed row when it counts.
//   - the credential is checked against the password policy of the system AND a longer minimum: this account can do everything.
//   - the password is hashed with the same scrypt scheme as every other (utils/password.js) and the account must replace it at its first
//     login (mustChangePassword): the operator's credential is a one-time key, and middlewares/authenticate.js allows nothing else until it was.
//   - nothing secret leaves it: not in the result, not in an error (every message is written here, and none contains the e-mail address or the
//     password), not in the audit row (its allowlist has no password field, and the hash is not selected).
const BOOTSTRAP_LOCK = 71_540_205; // advisory lock key: distinct from the administrator lock (…203) and the hierarchy lock (…210)
const MIN_PASSWORD_LENGTH = 12;

function validated({ name, email, password }) {
  const checkedEmail = emailField.safeParse(email);
  if (!checkedEmail.success) {
    throw new AppError(400, "VALIDATION_ERROR", "The bootstrap e-mail address is not a valid e-mail address");
  }
  const checkedPassword = passwordPolicy.safeParse(password);
  const rules = checkedPassword.success ? [] : checkedPassword.error.issues.map((issue) => issue.message);
  if (typeof password === "string" && password.length < MIN_PASSWORD_LENGTH) rules.push(`Password must be at least ${MIN_PASSWORD_LENGTH} characters for the first SUPER_ADMIN`);
  if (rules.length > 0) {
    throw new AppError(400, "VALIDATION_ERROR", `The bootstrap password does not meet the password policy (${rules.join("; ")})`);
  }
  const displayName = String(name ?? "Super Administrator").trim();
  if (displayName.length < 2 || displayName.length > 100) {
    throw new AppError(400, "VALIDATION_ERROR", "The bootstrap name must have 2 to 100 characters");
  }
  return { name: displayName, email: checkedEmail.data, password };
}

// `client` is the Prisma client to use (the application's, or another one of the same role: the tests run several at once).
async function bootstrapSuperAdmin(input, client = prisma) {
  const { name, email, password } = validated(input);
  const passwordHash = await hashPassword(password); // slow: before the transaction, so the lock is held only briefly

  try {
    return await client.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${BOOTSTRAP_LOCK})`;
      if ((await tx.user.count({ where: { role: "SUPER_ADMIN" } })) > 0) {
        throw new AppError(409, "ALREADY_BOOTSTRAPPED", "A SUPER_ADMIN already exists: nothing was changed");
      }
      const user = await tx.user.create({
        data: { name, email, passwordHash, role: "SUPER_ADMIN", mustChangePassword: true }, // no Organization, no unit: the database insists
        select: { id: true, name: true, email: true, role: true, isActive: true, mustChangePassword: true },
      });
      await audit.record(tx, { action: "SUPER_ADMIN_BOOTSTRAPPED", entity: "User", entityId: user.id, actorId: null, subjectUserId: user.id, after: user });
      return user;
    });
  } catch (err) {
    // The e-mail address belongs to another account. Said without repeating it.
    if (err.code === "P2002") throw new AppError(409, "EMAIL_IN_USE", "That e-mail address already belongs to an account: nothing was changed");
    throw err;
  }
}

module.exports = { bootstrapSuperAdmin, BOOTSTRAP_LOCK, MIN_PASSWORD_LENGTH };
