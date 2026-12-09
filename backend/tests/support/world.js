// The same small organisation for every authorization / hierarchy test, inside ONE Organization (the installation's):
//
//   HQ          (the first unit of the Organization)
//   `-- Sales   (manager, employee, peer)
//   Ops         (outsider, outsiderManager)
//   Empty       (nobody, no children: safe to delete)
//
// admin has no unit (an ADMIN never has one). With { passwords: true } everyone can really log in with PASSWORD
// (scrypt makes that slower, so it is only used by the tests that need it).
const h = require("./db");

const PASSWORD = "Passw0rd-1";

async function seedWorld({ passwords = false } = {}) {
  // The Organization and its first unit (HQ) in one transaction: the database requires a unit from the moment an Organization exists.
  const { organization, unit: hq } = await h.createOrganization("Default Organization", "HQ");
  h.ctx.organizationId = organization.id;
  h.ctx.mainUnit = hq;

  const unit = (name, parentId = null) => h.createOrgUnit({ organizationId: organization.id, name, parentId });
  const sales = await unit("Sales", hq.id);
  const ops = await unit("Ops");
  const empty = await unit("Empty");

  const opts = passwords ? { password: PASSWORD } : {};
  return {
    organization,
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
