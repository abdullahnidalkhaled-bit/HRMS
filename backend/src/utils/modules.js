
// The optional modules of the system. The CORE capabilities - accounts, organization units, manager assignments (and the transfers and histories that belong to them) -
// are always available to an Organization and are not modules: they have no row and no code here. Only an optional module can be unavailable.
const ATTENDANCE = "ATTENDANCE";

// "Is this module available to this Organization?" has ONE definition, the SQL function "organization_module_effective" (the module is ACTIVATED for the Organization AND
// the Organization is ENTITLED to it: its plan includes it, or an active exception grants it). The database repeats it for a new attendance session (trigger
// "Attendance_new_session_module_enabled"). `db` is the Prisma client or a transaction client, so the check can be part of the transaction that depends on it: in a
// transaction a concurrent change of the module is seen by the next statement (READ COMMITTED), which is what makes "re-check under the transaction" meaningful.
async function isModuleEffective(db, organizationId, code) {
  if (!organizationId) return false;
  const [row] = await db.$queryRaw`SELECT "organization_module_effective"(${organizationId}, ${code}) AS "effective"`;
  return row.effective === true;
}

// The codes of every optional module that is available to the Organization, sorted. [] for no Organization (the platform identity) or for none.
async function effectiveModuleCodes(db, organizationId) {
  if (!organizationId) return [];
  const rows = await db.$queryRaw`SELECT m."code" FROM "Module" m WHERE "organization_module_effective"(${organizationId}, m."code") ORDER BY m."code"`;
  return rows.map((row) => row.code);
}

module.exports = { ATTENDANCE, isModuleEffective, effectiveModuleCodes };
