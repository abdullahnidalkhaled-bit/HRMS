// Creates the FIRST SUPER_ADMIN of an installation. Run once, by an operator, on the server:
//
//   BOOTSTRAP_SUPER_ADMIN_EMAIL=root@company.example BOOTSTRAP_SUPER_ADMIN_PASSWORD='<one-time credential>' npm run bootstrap:super-admin
//
// It refuses to do anything when a SUPER_ADMIN already exists (exit code 2, nothing changed), so it cannot be used later to add another or to
// reset one. The password is the operator's ONE-TIME CREDENTIAL: it must meet the password policy and be at least 12 characters long, the
// account is created with "must change password", and the first thing its owner does is to replace it (nothing else works until then).
// Pass it in the environment of THIS command; do not keep it in .env or in shell history, and unset it afterwards.
//
// Neither the password nor its hash is ever printed or logged, and no message of this script repeats the e-mail address of an account that
// could not be created. Exit codes: 0 created, 1 failure (nothing created), 2 a SUPER_ADMIN already exists (nothing changed).
//
// It uses the application's own database connection (DATABASE_URL, the restricted application role), like the seed: it needs no more.
// NEVER run it against a production database without a backup and the owner's approval (README, "SUPER_ADMIN bootstrap").
require("dotenv").config();

async function main() {
  // required here, not at the top, so a configuration error (no JWT_SECRET...) is reported like any other failure
  const prisma = require("../src/config/db");
  const { bootstrapSuperAdmin } = require("../src/modules/auth/bootstrap.service");

  try {
    const email = process.env.BOOTSTRAP_SUPER_ADMIN_EMAIL;
    const password = process.env.BOOTSTRAP_SUPER_ADMIN_PASSWORD;
    if (!email || !password) {
      throw new Error("Set BOOTSTRAP_SUPER_ADMIN_EMAIL and BOOTSTRAP_SUPER_ADMIN_PASSWORD in the environment of this command");
    }
    const created = await bootstrapSuperAdmin({ name: process.env.BOOTSTRAP_SUPER_ADMIN_NAME || undefined, email, password }, prisma);
    console.log(`SUPER_ADMIN created: ${created.email}`);
    console.log("It must change its password at the first login. Remove BOOTSTRAP_SUPER_ADMIN_PASSWORD from the environment and from every file now.");
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  // Only what WE wrote is printed: an AppError, or this script's own Error. Anything else (a driver, Prisma) may quote the failing query, which
  // holds the e-mail address and the password hash - for those, only the kind of failure is said.
  const ours = err && (err.name === "AppError" || err.name === "Error") && !err.code?.toString().startsWith("P");
  console.error(`Bootstrap failed: ${ours ? err.message : `an unexpected error (${err?.name ?? "unknown"}${err?.code ? ` ${err.code}` : ""}); nothing was printed that could hold a credential`}`);
  process.exitCode = err?.code === "ALREADY_BOOTSTRAPPED" ? 2 : 1;
});
