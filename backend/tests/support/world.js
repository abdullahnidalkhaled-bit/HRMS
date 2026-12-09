// The same small organisation for every authorization / hierarchy test, inside ONE Organization (the installation's):
//
//   HQ          (the first unit of the Organization)
//   `-- Sales   (manager, employee, peer)
//   Ops         (outsider, outsiderManager)
//   Empty       (nobody, no children: safe to delete)
//
// admin has no unit (an ADMIN never has one); superAdmin has neither a unit nor an Organization (Phase 2). seedOtherOrganization() adds a
// SECOND Organization with its own people, for the isolation tests. With { passwords: true } everyone can really log in with PASSWORD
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
    superAdmin: await h.createUser("SUPER_ADMIN", null, opts),
    manager: await h.createUser("MANAGER", sales.id, opts),
    employee: await h.createUser("EMPLOYEE", sales.id, opts),
    peer: await h.createUser("EMPLOYEE", sales.id, opts),
    outsider: await h.createUser("EMPLOYEE", ops.id, opts),
    outsiderManager: await h.createUser("MANAGER", ops.id, opts),
  };
}

// A SECOND, independent Organization (Phase 2): "Other Organization" with its own units (Other HQ > Other Team), its own ADMIN, MANAGER and
// EMPLOYEE, and one extra ADMIN so that its administrators can be removed one at a time. Nothing in it is reachable from the first one.
async function seedOtherOrganization({ passwords = false } = {}) {
  const { organization, unit: root } = await h.createOrganization("Other Organization", "Other HQ");
  const team = await h.createOrgUnit({ organizationId: organization.id, name: "Other Team", parentId: root.id });
  const opts = passwords ? { password: PASSWORD } : {};
  return {
    organization,
    units: { root, team },
    admin: await h.createUser("ADMIN", null, { ...opts, organizationId: organization.id }),
    secondAdmin: await h.createUser("ADMIN", null, { ...opts, organizationId: organization.id }),
    manager: await h.createUser("MANAGER", team.id, opts),
    employee: await h.createUser("EMPLOYEE", team.id, opts),
  };
}

module.exports = { PASSWORD, seedWorld, seedOtherOrganization };
