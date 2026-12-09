// A LEGACY installation: the database as it was before Phase 1 (only the first five migrations applied), filled with data shaped like
// the real installation that the Phase 0 audit examined:
//
//   12 users   1 ADMIN (no unit) - 2 MANAGERs (1 active in a unit, 1 INACTIVE without a unit) - 9 EMPLOYEEs: 3 active and
//              1 inactive in a unit, 5 INACTIVE without a unit      => 6 inactive MANAGER / EMPLOYEE accounts without a unit
//    4 units   2 roots (HQ, Ops), 2 children (Sales under HQ, Support under Ops)
//   28 sessions 6 user-days with MORE than one session (2, 2, 2, 2, 3 and one day with 9), 8 single sessions, 3 of them open;
//              one auto-closed session and one corrected session among the duplicates
//  102 audit rows
//
// Everything is written with raw SQL: the Prisma client of the test process is generated from the NEW schema and cannot write
// to the old one. No personal data: every name and e-mail address is synthetic.
const crypto = require("node:crypto");
const h = require("./db");

const BASELINE = "20261206121332_attendance_user_indexes_and_work_date";

const D1 = "2026-12-01";
const D2 = "2026-12-02";
const D3 = "2026-12-03";
const D4 = "2026-12-04";

const uuid = () => crypto.randomUUID();
const at = (day, time) => `${day} ${time}`;

async function insertUnit(name, parentId) {
  const id = uuid();
  await h.exec(`INSERT INTO "OrgUnit" ("id", "name", "parentId", "updatedAt") VALUES ($1, $2, $3, (now() AT TIME ZONE 'UTC'))`, id, name, parentId);
  return id;
}

async function insertUser(role, name, orgUnitId, isActive) {
  const id = uuid();
  const email = `legacy-${id.slice(0, 8)}@hr.test`;
  await h.exec(
    `INSERT INTO "User" ("id", "name", "email", "passwordHash", "role", "orgUnitId", "isActive", "updatedAt")
     VALUES ($1, $2, $3, 'not-a-real-hash', $4::"Role", $5, $6, (now() AT TIME ZONE 'UTC'))`,
    id,
    name,
    email,
    role,
    orgUnitId,
    isActive,
  );
  return id;
}

// checkOut = null for an open session. `workDate` is the UTC date of the check-in (the installation's time zone was UTC).
async function insertSession(userId, checkIn, checkOut, { autoClosed = false, corrected = false } = {}) {
  const id = uuid();
  await h.exec(
    `INSERT INTO "Attendance" ("id", "userId", "workDate", "checkInAt", "checkOutAt", "autoClosed", "correctedAt", "createdAt")
     VALUES ($1, $2, ($3::timestamp)::date, $3::timestamp, $4::timestamp, $5, $6::timestamp, $3::timestamp)`,
    id,
    userId,
    checkIn,
    checkOut,
    autoClosed,
    corrected ? checkOut : null,
  );
  return id;
}

async function seedLegacyInstallation() {
  const hq = await insertUnit("HQ", null);
  const sales = await insertUnit("Sales", hq);
  const ops = await insertUnit("Ops", null);
  const support = await insertUnit("Support", ops);

  const admin = await insertUser("ADMIN", "Legacy Admin", null, true);
  const manager = await insertUser("MANAGER", "Legacy Manager", sales, true);
  const inactiveManager = await insertUser("MANAGER", "Legacy Inactive Manager", null, false);
  const e1 = await insertUser("EMPLOYEE", "Legacy Employee 1", sales, true);
  const e2 = await insertUser("EMPLOYEE", "Legacy Employee 2", sales, true);
  const e3 = await insertUser("EMPLOYEE", "Legacy Employee 3", support, true);
  const inactiveWithUnit = await insertUser("EMPLOYEE", "Legacy Inactive Employee With Unit", ops, false);
  const inactiveNoUnit = [];
  for (let n = 1; n <= 5; n += 1) inactiveNoUnit.push(await insertUser("EMPLOYEE", `Legacy Inactive Employee ${n}`, null, false));

  // 9 sessions of one employee on one day (the largest duplicated user-day of the real installation)
  const nine = [];
  for (let n = 0; n < 9; n += 1) {
    const hour = String(n * 2).padStart(2, "0");
    nine.push(await insertSession(e1, at(D1, `${hour}:30:00`), at(D1, `${String(n * 2 + 1).padStart(2, "0")}:30:00`)));
  }
  await insertSession(e1, at(D2, "09:00:00"), at(D2, "10:00:00"));
  await insertSession(e1, at(D2, "12:00:00"), at(D2, "13:00:00"));
  await insertSession(e2, at(D1, "09:00:00"), at(D1, "10:00:00"));
  await insertSession(e2, at(D1, "12:00:00"), at(D1, "13:00:00"));
  await insertSession(e2, at(D2, "08:00:00"), at(D2, "09:00:00"));
  const autoClosedSession = await insertSession(e2, at(D2, "10:00:00"), at(D2, "18:00:00"), { autoClosed: true });
  const correctedSession = await insertSession(e2, at(D2, "19:00:00"), at(D2, "20:00:00"), { corrected: true });
  await insertSession(e3, at(D1, "09:00:00"), at(D1, "10:00:00"));
  await insertSession(e3, at(D1, "12:00:00"), at(D1, "13:00:00"));
  await insertSession(manager, at(D1, "09:00:00"), at(D1, "10:00:00"));
  await insertSession(manager, at(D1, "12:00:00"), at(D1, "13:00:00"));
  // 8 single-session user-days, 3 of them still open
  await insertSession(e3, at(D2, "09:00:00"), at(D2, "10:00:00"));
  await insertSession(manager, at(D2, "09:00:00"), at(D2, "10:00:00"));
  await insertSession(manager, at(D3, "09:00:00"), at(D3, "10:00:00"));
  await insertSession(e1, at(D3, "09:00:00"), null);
  await insertSession(e2, at(D3, "09:00:00"), null);
  await insertSession(e3, at(D3, "09:00:00"), null);
  await insertSession(e1, at(D4, "09:00:00"), at(D4, "10:00:00"));
  await insertSession(e2, at(D4, "09:00:00"), at(D4, "10:00:00"));

  await h.exec(
    `INSERT INTO "AuditLog" ("id", "actorId", "subjectUserId", "action", "entity", "entityId", "before", "after", "requestId", "createdAt")
     SELECT gen_random_uuid()::text, $1, $2, 'LEGACY_ACTION_' || (g % 5), 'User', $2, '{"a":1}'::jsonb, '{"a":2}'::jsonb, 'legacy-request-' || g, (now() AT TIME ZONE 'UTC')
       FROM generate_series(1, 102) g`,
    admin,
    e1,
  );

  return {
    units: { hq, sales, ops, support },
    users: { admin, manager, inactiveManager, e1, e2, e3, inactiveWithUnit, inactiveNoUnit },
    nineSessions: nine,
    autoClosedSession,
    correctedSession,
    expected: {
      users: 12,
      units: 4,
      rootUnits: 2,
      sessions: 28,
      openSessions: 3,
      duplicatedUserDays: 6,
      largestDuplicatedUserDay: 9,
      exemptSessions: 8 + 1 + 1 + 2 + 1 + 1, // (n - 1) for each duplicated user-day: 9, 2, 2, 3, 2, 2
      inactiveWithoutUnit: 6,
      audit: 102,
    },
  };
}

// A hash of every HISTORICAL column of the four tables (the columns that existed before Phase 1), in a stable order. The same
// query before and after the migration must give the same hashes: that is the proof that no historical business value changed.
const fingerprintSql = {
  users: `SELECT "id", "name", "email", "passwordHash", "role", "isActive", "orgUnitId", "tokenVersion", "mustChangePassword", "createdAt", "updatedAt" FROM "User"`,
  units: `SELECT "id", "name", "parentId", "createdAt", "updatedAt" FROM "OrgUnit"`,
  attendance: `SELECT "id", "userId", "workDate", "checkInAt", "checkOutAt", "autoClosed", "correctedAt", "createdAt" FROM "Attendance"`,
  audit: `SELECT "id", "actorId", "subjectUserId", "action", "entity", "entityId", "before", "after", "reason", "requestId", "createdAt" FROM "AuditLog"`,
};

async function fingerprint() {
  const result = {};
  for (const [name, query] of Object.entries(fingerprintSql)) {
    const [row] = await h.sql(`SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY t."id"), '')) AS hash, count(*)::int AS n FROM (${query}) t`);
    result[name] = { hash: row.hash, count: row.n };
  }
  return result;
}

module.exports = { BASELINE, D1, D2, D3, D4, seedLegacyInstallation, fingerprint, insertUser, insertUnit, insertSession };
