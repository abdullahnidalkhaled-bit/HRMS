// The same small organisation for every authorization / hierarchy test:
//
//   HQ
//   `-- Sales   (manager, employee, peer)
//   Ops         (outsider, outsiderManager)
//   Empty       (nobody, no children: safe to delete)
//
// admin has no unit. With { passwords: true } everyone can really log in with PASSWORD
// (scrypt makes that slower, so it is only used by the tests that need it).
const h = require("./db");

const PASSWORD = "Passw0rd-1";

async function seedWorld({ passwords = false } = {}) {
  const { prisma } = h.ctx;
  const hq = await prisma.orgUnit.create({ data: { name: "HQ" } });
  const sales = await prisma.orgUnit.create({ data: { name: "Sales", parentId: hq.id } });
  const ops = await prisma.orgUnit.create({ data: { name: "Ops" } });
  const empty = await prisma.orgUnit.create({ data: { name: "Empty" } });

  const opts = passwords ? { password: PASSWORD } : {};
  return {
    units: { hq, sales, ops, empty },
    admin: await h.createUser("ADMIN", null, opts),
    manager: await h.createUser("MANAGER", sales.id, opts),
    employee: await h.createUser("EMPLOYEE", sales.id, opts),
    peer: await h.createUser("EMPLOYEE", sales.id, opts),
    outsider: await h.createUser("EMPLOYEE", ops.id, opts),
    outsiderManager: await h.createUser("MANAGER", ops.id, opts),
  };
}

module.exports = { PASSWORD, seedWorld };
