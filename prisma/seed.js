// Creates the first ADMIN. Run once (safe to run again): node prisma/seed.js
//
// It applies the SAME rules as creating a user through the API: the e-mail address is trimmed and lower-cased (so the
// administrator can log in with it), and the password must meet the password policy. A weak or missing password stops
// the seed with an explanation and a non-zero exit code. Neither the password nor its hash is ever printed.
require("dotenv").config();

async function main() {
  // required here, not at the top, so a configuration error (no JWT_SECRET...) is reported like any other failure
  const prisma = require("../src/config/db");
  const { hashPassword } = require("../src/utils/password");
  const { emailField, passwordPolicy } = require("../src/modules/users/users.schemas");

  try {
    if (!process.env.SEED_ADMIN_EMAIL || !process.env.SEED_ADMIN_PASSWORD) {
      throw new Error("Set SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD in .env");
    }

    const email = emailField.safeParse(process.env.SEED_ADMIN_EMAIL);
    if (!email.success) throw new Error("SEED_ADMIN_EMAIL is not a valid e-mail address");

    const password = passwordPolicy.safeParse(process.env.SEED_ADMIN_PASSWORD);
    if (!password.success) {
      const rules = password.error.issues.map((issue) => issue.message).join("; ");
      throw new Error(`SEED_ADMIN_PASSWORD does not meet the password policy (${rules})`);
    }

    const admin = await prisma.user.upsert({
      where: { email: email.data },
      update: {},
      create: {
        name: "Admin",
        email: email.data,
        passwordHash: await hashPassword(password.data),
        role: "ADMIN",
      },
      select: { role: true },
    });
    if (admin.role !== "ADMIN") {
      throw new Error(`${email.data} already exists and is not an administrator: choose another SEED_ADMIN_EMAIL`);
    }
    console.log(`Admin ready: ${email.data}`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(`Seed failed: ${err.message}`);
  process.exitCode = 1;
});
