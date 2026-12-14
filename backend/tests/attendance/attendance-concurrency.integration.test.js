// ATTENDANCE UNDER REAL CONCURRENCY: every scenario fires its requests at the same moment through the real application (HTTP, one database connection per request), repeats the race
// several times with a small random jitter, and after EVERY round checks the invariants of the data and of the audit trail. What each scenario may answer is written down per scenario:
// anything else - above all a 500, a request that does not finish, a deadlock - fails the test. Needs TEST_DATABASE_URL (see README, "Testing").
//
//   a  two check-ins at once                         one 201, the others 409 ALREADY_CHECKED_IN
//   b  two check-outs at once                        one 200, the others 409 NOT_CHECKED_IN (closed - or voided - exactly once)
//   c  a check-in at the same moment as the check-out of a session of the PREVIOUS work date
//   d  the accidental check-out at the same moment as the retry
//   e  two retries after a void; the second short session is ordinary; the third check-in is refused (many users in parallel)
//   f  an admin correction against the employee's check-out / check-in / another correction
//   g  every operation against a SUPER_ADMIN who switches the Attendance module off
//   h  the lists, read all the time while the sessions change
//
// The invariants, checked after every round (verify()): at most one open session per user; no two sessions that count overlap; no negative duration; one non-voided session and at most one
// voided session per user and work date; a voided session is closed and never corrected; every API-made session has exactly one ATTENDANCE_CHECKED_IN, a closed one exactly one closing
// event (CHECKED_OUT, VOIDED or AUTO_CLOSED) unless an administrator closed it (then ATTENDANCE_CORRECTED), VOIDED events and voided sessions are the same set, and no audit row names a
// session that does not exist or something that did not happen.
const { describe, test, before, after, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { sleep } = require("../support/concurrency");
const { seedWorld, seedOtherOrganization } = require("../support/world");
const { ageOpenSession } = require("./attendance-support");

const ROUNDS = 8; // the cheap scenarios
const REQUEST_LIMIT_MS = 15_000; // a request that takes longer is a hang (a deadlock would be resolved by PostgreSQL after one second)
const TEST_TIMEOUT_MS = 240_000;
const THRESHOLD_SECONDS = 10; // the accidental check-out threshold: the default, never changed here

const EVENT = { in: "ATTENDANCE_CHECKED_IN", out: "ATTENDANCE_CHECKED_OUT", void: "ATTENDANCE_VOIDED", auto: "ATTENDANCE_AUTO_CLOSED", fix: "ATTENDANCE_CORRECTED" };
const CLOSING = [EVENT.out, EVENT.void, EVENT.auto];

// A fixed-offset zone in which the local clock reads `hour`:xx right now. Most scenarios run in a zone where it is midday (so that a test that lasts a few minutes never crosses the
// midnight that moves the work date); scenario c needs a zone in which it is the small hours (so that a session that began five hours ago belongs to the PREVIOUS work date).
function zoneAtLocalHour(hour, at = new Date()) {
  let east = (hour - at.getUTCHours() + 24) % 24; // hours east of UTC that put the local clock at `hour`
  if (east > 14) east -= 24;
  if (east === 0) return "UTC";
  return `Etc/GMT${east > 0 ? "-" : "+"}${Math.abs(east)}`; // the sign of the Etc/GMT zones is inverted
}

const rand = (max) => Math.floor(Math.random() * max);

// ---- what happened, per test --------------------------------------------------------------------------------------------------------------------------
let scenario = "";
let observed = new Map(); // "check-in: 409:ALREADY_CHECKED_IN" -> how many times it was answered
let problems = []; // a 5xx or a request that did not finish, wherever it happened
let slowest = 0;

const outcomeOf = (res) => (res.status < 400 ? String(res.status) : `${res.status}:${res.code}`);

// ONE request. Never throws for an HTTP error; a request that does not finish in time is answered as { status: "TIMEOUT" } and recorded.
async function send(op, user, method, route, body) {
  const started = Date.now();
  let timer;
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ status: "TIMEOUT", body: {} }), REQUEST_LIMIT_MS);
  });
  let res;
  try {
    res = await Promise.race([h.req(user, method, route, body), timedOut]);
  } finally {
    clearTimeout(timer);
  }
  const result = { status: res.status, code: res.body?.error?.code ?? "", body: res.body, ms: Date.now() - started };
  slowest = Math.max(slowest, result.ms);
  const key = `${op}: ${outcomeOf(result)}`;
  observed.set(key, (observed.get(key) ?? 0) + 1);
  if (result.status === "TIMEOUT" || result.status >= 500) problems.push(`${scenario} ${op}: ${result.status} ${result.code} ${JSON.stringify(result.body)}`);
  return result;
}

const checkIn = (user) => send("check-in", user, "post", "/api/attendance/check-in");
const checkOut = (user) => send("check-out", user, "post", "/api/attendance/check-out");
const correct = (admin, sessionId, at, reason = "concurrency test") => send("correction", admin, "patch", `/api/attendance/${sessionId}`, { checkOutAt: at.toISOString(), reason });
const read = (op, user, route) => send(op, user, "get", route);

// Starts every task at (nearly) the same moment: most after a random delay of a few milliseconds, a part of them at once. The answers come back in the order of the tasks.
const race = (tasks, spreadMs = 12) =>
  Promise.all(
    tasks.map(async (task) => {
      if (Math.random() >= 0.35) await sleep(rand(spreadMs));
      return task();
    }),
  );

function expectOutcome(res, allowed, what) {
  assert.notEqual(res.status, "TIMEOUT", `${what}: the request did not finish within ${REQUEST_LIMIT_MS} ms`);
  assert.ok(res.status < 500, `${what}: answered ${res.status} ${JSON.stringify(res.body)}`);
  assert.ok(allowed.includes(outcomeOf(res)), `${what}: answered ${outcomeOf(res)}, allowed: ${allowed.join(" | ")} - ${JSON.stringify(res.body)}`);
}

const makeUsers = (count, role = "EMPLOYEE", unitId = null) => Promise.all(Array.from({ length: count }, () => h.createUser(role, unitId)));
const auditActions = async (sessionId) => (await h.sql(`SELECT "action" FROM "AuditLog" WHERE "entity" = 'Attendance' AND "entityId" = $1 ORDER BY "createdAt"`, sessionId)).map((r) => r.action);
const count = (actions, action) => actions.filter((a) => a === action).length;
const short = (id) => String(id).slice(0, 8);

// ---- the invariants ------------------------------------------------------------------------------------------------------------------------------------
const groupBy = (rows, key) => {
  const groups = new Map();
  for (const row of rows) groups.set(row[key], [...(groups.get(row[key]) ?? []), row]);
  return groups;
};

// Everything that is wrong with the sessions of `users` and with the audit rows about them, as sentences. `seededIds`: sessions that the test wrote directly (no API call made them:
// they have no ATTENDANCE_CHECKED_IN row, and the event that closed them, if the test made one, is asserted by the scenario itself).
async function invariantViolations(users, seededIds) {
  const userIds = users.map((u) => u.id);
  const found = [];
  const sessions = await h.sql(
    `SELECT "id", "userId", "workDate", "checkInAt", "checkOutAt", "autoClosed", "correctedAt", "voidedAt", "legacyMultiSessionExempt"
       FROM "Attendance" WHERE "userId" = ANY($1::text[]) ORDER BY "userId", "checkInAt", "id"`,
    userIds,
  );
  const events = await h.sql(
    `SELECT "action", "entityId", "createdAt", "after" FROM "AuditLog"
      WHERE "entity" = 'Attendance' AND "action" = ANY($1::text[]) AND "subjectUserId" = ANY($2::text[]) ORDER BY "createdAt", "id"`,
    Object.values(EVENT),
    userIds,
  );

  const sessionIds = new Set(sessions.map((s) => s.id));
  for (const e of events) if (!sessionIds.has(e.entityId)) found.push(`${e.action} names a session that does not exist (${short(e.entityId)})`);

  for (const [userId, list] of groupBy(sessions, "userId")) {
    const who = `user ${short(userId)}`;
    if (list.filter((s) => s.checkOutAt === null).length > 1) found.push(`${who} has more than one open session`);
    const counted = list.filter((s) => !s.voidedAt && !s.legacyMultiSessionExempt); // ordered by check-in
    for (let i = 1; i < counted.length; i++) {
      const [a, b] = [counted[i - 1], counted[i]];
      if (a.checkOutAt === null || a.checkOutAt > b.checkInAt) found.push(`${who}: sessions ${short(a.id)} and ${short(b.id)} overlap`);
    }
    for (const [day, onDay] of groupBy(list, "workDate")) {
      const date = day.toISOString().slice(0, 10);
      if (onDay.filter((s) => !s.voidedAt && !s.legacyMultiSessionExempt).length > 1) found.push(`${who}: more than one session counts on ${date}`);
      if (onDay.filter((s) => s.voidedAt).length > 1) found.push(`${who}: more than one voided session on ${date}`);
    }
  }

  const byEntity = groupBy(events, "entityId");
  for (const s of sessions) {
    const what = `session ${short(s.id)}`;
    if (s.checkOutAt && s.checkOutAt < s.checkInAt) found.push(`${what}: checks out before it checked in`);
    if (s.voidedAt && s.correctedAt) found.push(`${what} is voided AND corrected`);
    if (s.voidedAt && !s.checkOutAt) found.push(`${what} is voided but still open`);

    const ev = byEntity.get(s.id) ?? [];
    const actions = ev.map((e) => e.action);
    const closes = CLOSING.reduce((sum, a) => sum + count(actions, a), 0);
    const checkedIn = ev.find((e) => e.action === EVENT.in);
    const corrections = ev.filter((e) => e.action === EVENT.fix);

    if (count(actions, EVENT.in) !== (seededIds.has(s.id) ? 0 : 1)) found.push(`${what}: ${count(actions, EVENT.in)} ATTENDANCE_CHECKED_IN rows`);
    if (closes > 1) found.push(`${what}: closed ${closes} times (${actions.join(", ")})`);
    if (count(actions, EVENT.void) !== (s.voidedAt ? 1 : 0)) found.push(`${what}: ${count(actions, EVENT.void)} ATTENDANCE_VOIDED rows for a session that ${s.voidedAt ? "is" : "is not"} voided`);
    if (count(actions, EVENT.out) > 0 && (!s.checkOutAt || s.voidedAt)) found.push(`${what}: has a CHECKED_OUT row but is ${s.voidedAt ? "voided" : "open"}`);
    if (count(actions, EVENT.auto) > 0 && !s.checkOutAt) found.push(`${what}: has an AUTO_CLOSED row but is open`);
    if (!s.checkOutAt && (closes > 0 || corrections.length > 0)) found.push(`${what}: is open but the audit trail says it was closed (${actions.join(", ")})`);
    if (s.checkOutAt && !seededIds.has(s.id) && closes === 0 && corrections.length === 0) found.push(`${what}: closed with no audit row for it`);
    if ((corrections.length > 0) !== Boolean(s.correctedAt)) found.push(`${what}: correctedAt ${s.correctedAt ? "is set" : "is empty"} but there are ${corrections.length} CORRECTED rows`);
    if (corrections.length > 0 && s.checkOutAt) {
      const lastAt = Math.max(...corrections.map((e) => e.createdAt.getTime()));
      const lastValues = corrections.filter((e) => e.createdAt.getTime() === lastAt).map((e) => new Date(e.after?.checkOutAt).getTime());
      if (!lastValues.includes(s.checkOutAt.getTime())) found.push(`${what}: the last CORRECTED row says ${lastValues.join("/")}, the session says ${s.checkOutAt.getTime()}`);
    }
    if (checkedIn) for (const e of ev) if (CLOSING.includes(e.action) && e.createdAt < checkedIn.createdAt) found.push(`${what}: ${e.action} is dated before its check-in`);
  }
  return found;
}

async function verify(what, users, seeded = []) {
  const seededIds = new Set(seeded.map((s) => s.id ?? s));
  assert.deepEqual(await invariantViolations(users, seededIds), [], `${what}: the data or its audit trail is inconsistent`);
}

describe("attendance: real concurrency", () => {
  const ZONE = zoneAtLocalHour(12);

  before(async () => {
    await h.start();
    await h.exec(`UPDATE "SystemConfiguration" SET "businessTimeZone" = $1 WHERE "id" = 1`, ZONE);
  });
  after(async () => {
    try {
      await h.exec(`UPDATE "SystemConfiguration" SET "businessTimeZone" = 'UTC' WHERE "id" = 1`);
    } finally {
      await h.stop();
    }
  });
  beforeEach(async () => {
    scenario = "";
    observed = new Map();
    problems = [];
    slowest = 0;
    await h.reset();
  });
  afterEach(() => {
    assert.deepEqual(problems, [], "no request answered 5xx or hung (a 5xx is an unexpected error; a hang would be a deadlock or a lost lock)");
  });

  const report = (t) => {
    for (const [key, n] of [...observed].sort(([a], [b]) => a.localeCompare(b))) t.diagnostic(`${key}  x${n}`);
    t.diagnostic(`slowest request: ${slowest} ms (limit ${REQUEST_LIMIT_MS} ms)`);
  };
  const withZone = async (zone, work) => {
    await h.exec(`UPDATE "SystemConfiguration" SET "businessTimeZone" = $1 WHERE "id" = 1`, zone);
    try {
      return await work();
    } finally {
      await h.exec(`UPDATE "SystemConfiguration" SET "businessTimeZone" = $1 WHERE "id" = 1`, ZONE);
    }
  };
  // check-in through the API, then the open session is made a minute older (past the accidental-check-out threshold) so that its check-out is an ORDINARY one
  async function openOrdinarySession(user) {
    const res = await checkIn(user);
    assert.equal(res.status, 201, `set-up check-in: ${JSON.stringify(res.body)}`);
    await ageOpenSession(user, 60);
    return (await h.rows(user.id))[0];
  }

  // ---- a -----------------------------------------------------------------------------------------------------------------------------------------------
  test("(a) simultaneous check-ins (2 and 5 at once, 4 employees at a time): exactly one 201, the others 409 ALREADY_CHECKED_IN, one open session", { timeout: TEST_TIMEOUT_MS }, async (t) => {
    scenario = "a";
    for (let round = 1; round <= ROUNDS; round++) {
      const parties = round % 2 === 0 ? 5 : 2;
      const users = await makeUsers(4);
      const results = await Promise.all(users.map((user) => race(Array.from({ length: parties }, () => () => checkIn(user)))));
      for (const [i, answers] of results.entries()) {
        const what = `(a) round ${round}, employee ${i}, ${parties} at once`;
        for (const res of answers) expectOutcome(res, ["201", "409:ALREADY_CHECKED_IN"], what);
        assert.equal(answers.filter((r) => r.status === 201).length, 1, `${what}: exactly one check-in won`);
        const sessions = await h.rows(users[i].id);
        assert.equal(sessions.length, 1, `${what}: one session`);
        assert.equal(sessions[0].checkOutAt, null);
        assert.equal(sessions[0].id, answers.find((r) => r.status === 201).body.id, `${what}: the answer of the winner names the stored session`);
      }
      await verify(`(a) round ${round}`, users);
    }
    report(t);
  });

  // ---- b -----------------------------------------------------------------------------------------------------------------------------------------------
  test("(b) simultaneous check-outs of one session (ordinary, accidental, five at once): one 200, the others 409 NOT_CHECKED_IN, closed or voided exactly once, one audit row", { timeout: TEST_TIMEOUT_MS }, async (t) => {
    scenario = "b";
    for (let round = 1; round <= ROUNDS; round++) {
      const accidental = round % 2 === 0;
      const parties = round % 4 === 3 ? 5 : 2;
      const users = await makeUsers(3);
      for (const user of users) {
        if (accidental) assert.equal((await checkIn(user)).status, 201); // fresh: the check-out is within the threshold
        else await openOrdinarySession(user);
      }
      const results = await Promise.all(users.map((user) => race(Array.from({ length: parties }, () => () => checkOut(user)))));
      for (const [i, answers] of results.entries()) {
        const what = `(b) round ${round} (${accidental ? "accidental" : "ordinary"}, ${parties} at once), employee ${i}`;
        for (const res of answers) expectOutcome(res, ["200", "409:NOT_CHECKED_IN"], what);
        const winners = answers.filter((r) => r.status === 200);
        assert.equal(winners.length, 1, `${what}: exactly one check-out won`);
        assert.equal(winners[0].body.voided, accidental, `${what}: voided only when it was accidental`);
        const [session] = await h.rows(users[i].id);
        assert.ok(session.checkOutAt, `${what}: closed`);
        assert.equal(session.voidedAt !== null, accidental);
        assert.equal(session.autoClosed, false);
        assert.deepEqual(await auditActions(session.id), [EVENT.in, accidental ? EVENT.void : EVENT.out], `${what}: one audit row for the closing`);
      }
      await verify(`(b) round ${round}`, users);
    }
    report(t);
  });

  // ---- c -----------------------------------------------------------------------------------------------------------------------------------------------
  test("(c) a check-in at the same moment as the check-out of the previous work date's session: never an overlap, never two open sessions", { timeout: TEST_TIMEOUT_MS }, async (t) => {
    scenario = "c";
    // It is the small hours in this zone: a session that began five hours ago is not forgotten (16 h) yet belongs to the PREVIOUS work date, so the one-session-per-day rule does not
    // decide this race - the open-session index and the non-overlap constraint do.
    await withZone(zoneAtLocalHour(3), async () => {
      for (let round = 1; round <= ROUNDS; round++) {
        const users = await makeUsers(4);
        const olds = [];
        for (const user of users) olds.push(await h.seedSession(user, { checkedInHoursAgo: 5, zone: zoneAtLocalHour(3) }));
        // which of the two starts first is decided by the random delay of each (race), so both orders happen
        const results = await Promise.all(users.map((user) => race([() => checkOut(user), () => checkIn(user)])));
        for (const [i, [out, inn]] of results.entries()) {
          const user = users[i];
          const what = `(c) round ${round}, employee ${i}`;
          expectOutcome(out, ["200"], `${what} check-out`);
          assert.equal(out.body.voided, false, `${what}: five hours is an ordinary session`);
          expectOutcome(inn, ["201", "409:ALREADY_CHECKED_IN", "409:CONFLICT"], `${what} check-in`);

          const sessions = await h.rows(user.id);
          const old = sessions.find((s) => s.id === olds[i].id);
          assert.ok(old.checkOutAt && !old.voidedAt && !old.autoClosed, `${what}: the old session was closed by the check-out`);
          assert.equal(sessions.filter((s) => s.checkOutAt === null).length, inn.status === 201 ? 1 : 0, `${what}: open sessions`);
          assert.equal(sessions.length, inn.status === 201 ? 2 : 1, `${what}: a refused check-in stored nothing`);
          if (inn.status === 201) {
            const fresh = sessions.find((s) => s.id === inn.body.id);
            assert.ok(fresh.checkInAt >= old.checkOutAt, `${what}: the new session starts at or after the old one ended (${fresh.checkInAt.toISOString()} vs ${old.checkOutAt.toISOString()})`);
          }
          assert.deepEqual((await auditActions(old.id)).filter((a) => a !== EVENT.in), [EVENT.out], `${what}: the closing is audited once`);
          // nothing is stuck: after the round the employee can check in exactly when they have no open session
          const again = await checkIn(user);
          expectOutcome(again, inn.status === 201 ? ["409:ALREADY_CHECKED_IN"] : ["201"], `${what} check-in after the round`);
        }
        await verify(`(c) round ${round}`, users, olds);
      }
    });
    report(t);
  });

  // ---- d -----------------------------------------------------------------------------------------------------------------------------------------------
  test("(d) the accidental check-out at the same moment as the retry: the retry is 201 after the void or 409 ALREADY_CHECKED_IN, never two open sessions or two voids", { timeout: TEST_TIMEOUT_MS }, async (t) => {
    scenario = "d";
    for (let round = 1; round <= ROUNDS; round++) {
      const users = await makeUsers(4);
      for (const user of users) assert.equal((await checkIn(user)).status, 201);
      const results = await Promise.all(users.map((user) => race([() => checkOut(user), () => checkIn(user)])));
      for (const [i, [out, retry]] of results.entries()) {
        const user = users[i];
        const what = `(d) round ${round}, employee ${i}`;
        expectOutcome(out, ["200"], `${what} check-out`);
        assert.equal(out.body.voided, true, `${what}: within ${THRESHOLD_SECONDS} s of its check-in: voided`);
        expectOutcome(retry, ["201", "409:ALREADY_CHECKED_IN", "409:CONFLICT"], `${what} retry`);
        const sessions = await h.rows(user.id);
        assert.equal(sessions.filter((s) => s.voidedAt).length, 1, `${what}: exactly one void`);
        assert.equal(sessions.filter((s) => s.checkOutAt === null).length, retry.status === 201 ? 1 : 0, `${what}: open sessions`);
        assert.equal(sessions.length, retry.status === 201 ? 2 : 1);
        // the retry that lost is possible straight away: the void already happened
        const again = await checkIn(user);
        expectOutcome(again, retry.status === 201 ? ["409:ALREADY_CHECKED_IN"] : ["201"], `${what} retry after the round`);
      }
      await verify(`(d) round ${round}`, users);
    }
    report(t);
  });

  // ---- e -----------------------------------------------------------------------------------------------------------------------------------------------
  test("(e) two retries after a void (many employees in parallel): one 201 and one 409; the second short session is ordinary; the third check-in is 409 ALREADY_RECORDED_FOR_DATE", { timeout: TEST_TIMEOUT_MS }, async (t) => {
    scenario = "e";
    for (let round = 1; round <= 4; round++) {
      const users = await makeUsers(6);
      await Promise.all(
        users.map(async (user, i) => {
          const what = `(e) round ${round}, employee ${i}`;
          assert.equal((await checkIn(user)).status, 201, `${what}: first check-in`);
          const voided = await checkOut(user);
          expectOutcome(voided, ["200"], `${what} accidental check-out`);
          assert.equal(voided.body.voided, true, `${what}: voided`);
          assert.equal(voided.body.voidReason, "ACCIDENTAL_CHECK_OUT");

          const retries = await race([() => checkIn(user), () => checkIn(user)]);
          retries.forEach((res) => expectOutcome(res, ["201", "409:ALREADY_CHECKED_IN"], `${what} retry`));
          assert.deepEqual(retries.map((r) => r.status).sort(), [201, 409], `${what}: exactly one retry won`);
          const winner = retries.find((r) => r.status === 201);

          const second = await checkOut(user); // short again - but the day's one void is spent: an ordinary session
          expectOutcome(second, ["200"], `${what} second check-out`);
          assert.equal(second.body.voided, false, `${what}: the second short session is ordinary`);
          assert.equal(second.body.id, winner.body.id);

          const third = await race([() => checkIn(user), () => checkIn(user)]);
          third.forEach((res) => expectOutcome(res, ["409:ALREADY_RECORDED_FOR_DATE"], `${what} third check-in`));

          const sessions = await h.rows(user.id);
          assert.equal(sessions.length, 2, `${what}: the voided session and the retry, nothing else`);
          assert.equal(sessions.filter((s) => s.voidedAt).length, 1);
          assert.equal(sessions.filter((s) => !s.voidedAt && s.checkOutAt).length, 1);
        }),
      );
      await verify(`(e) round ${round}`, users);
    }
    report(t);
  });

  // ---- f -----------------------------------------------------------------------------------------------------------------------------------------------
  test("(f1) a correction at the same moment as the check-out of that session: one wins cleanly, a voided session is never corrected", { timeout: TEST_TIMEOUT_MS }, async (t) => {
    scenario = "f1";
    const admin = await h.createUser("ADMIN");
    for (let round = 1; round <= ROUNDS; round++) {
      const accidental = round % 2 === 0;
      const users = await makeUsers(3);
      const sessions = [];
      for (const user of users) {
        if (accidental) {
          assert.equal((await checkIn(user)).status, 201);
          sessions.push((await h.rows(user.id))[0]);
        } else sessions.push(await openOrdinarySession(user));
      }
      const results = await Promise.all(
        users.map((user, i) => {
          // ordinary: 30 s into a session that is a minute old; accidental: zero-length (the check-in instant itself)
          const at = new Date(sessions[i].checkInAt.getTime() + (accidental ? 0 : 30_000));
          return race([() => checkOut(user), () => correct(admin, sessions[i].id, at)]).then((answers) => ({ answers, at }));
        }),
      );
      for (const [i, { answers: [out, fix], at }] of results.entries()) {
        const what = `(f1) round ${round} (${accidental ? "accidental" : "ordinary"}), employee ${i}`;
        expectOutcome(out, ["200", "409:NOT_CHECKED_IN"], `${what} check-out`);
        expectOutcome(fix, accidental ? ["200", "409:ATTENDANCE_VOIDED", "409:CONFLICT"] : ["200", "409:CONFLICT"], `${what} correction`);
        assert.ok(out.status === 200 || fix.status === 200, `${what}: somebody won`);
        if (out.status === 409) assert.equal(fix.status, 200, `${what}: the session was closed by the correction`);
        if (accidental && out.status === 200) {
          assert.equal(out.body.voided, true);
          assert.notEqual(fix.status, 200, `${what}: a voided session was corrected`);
        }
        const [row] = await h.rows(users[i].id);
        assert.ok(row.checkOutAt, `${what}: closed`);
        assert.ok(!(row.voidedAt && row.correctedAt), `${what}: voided and corrected`);
        if (fix.status === 200) {
          assert.equal(row.checkOutAt.getTime(), at.getTime(), `${what}: the corrected value stands`);
          assert.ok(row.correctedAt && !row.voidedAt);
        } else assert.equal(row.correctedAt, null);
      }
      await verify(`(f1) round ${round}`, users);
    }
    report(t);
  });

  test("(f2) a correction that stretches the previous session toward now at the same moment as the check-in: never an overlap, the loser gets a documented 4xx", { timeout: TEST_TIMEOUT_MS }, async (t) => {
    scenario = "f2";
    const admin = await h.createUser("ADMIN");
    for (let round = 1; round <= ROUNDS + 4; round++) {
      const users = await makeUsers(4);
      const olds = [];
      for (const user of users) olds.push(await h.seedSession(user, { checkedInHoursAgo: 48, workedHours: 1, zone: ZONE })); // closed, two work dates ago
      // the corrected end is taken at the moment the request is SENT, a few milliseconds before now: "stretching toward now", right at the instant the check-in begins
      const results = await Promise.all(users.map((user, i) => race([() => correct(admin, olds[i].id, new Date(Date.now() - rand(15))), () => checkIn(user)], 18)));
      for (const [i, [fix, inn]] of results.entries()) {
        const user = users[i];
        const what = `(f2) round ${round}, employee ${i}`;
        expectOutcome(fix, ["200", "400:INVALID_ATTENDANCE_INTERVAL", "409:CONFLICT"], `${what} correction`);
        expectOutcome(inn, ["201", "409:CONFLICT"], `${what} check-in`);
        assert.ok(fix.status === 200 || inn.status === 201, `${what}: somebody won`);
        if (inn.status === 409) assert.equal(fix.status, 200, `${what}: the check-in was refused only because the correction got there first`);
        const sessions = await h.rows(user.id);
        const old = sessions.find((s) => s.id === olds[i].id);
        assert.equal(sessions.length, inn.status === 201 ? 2 : 1, `${what}: a refused check-in stored nothing`);
        assert.equal(old.correctedAt !== null, fix.status === 200, `${what}: corrected exactly when the answer was 200`);
        if (fix.status === 200 && inn.status === 201) {
          const fresh = sessions.find((s) => s.id === inn.body.id);
          assert.ok(old.checkOutAt <= fresh.checkInAt, `${what}: the corrected session ends (${old.checkOutAt.toISOString()}) before the new one starts (${fresh.checkInAt.toISOString()})`);
        }
      }
      await verify(`(f2) round ${round}`, users, olds);
    }
    report(t);
  });

  test("(f3) two administrators correct the same session with different values: both 200 (one after the other) or one 409 CONFLICT, the last audit row is the stored value", { timeout: TEST_TIMEOUT_MS }, async (t) => {
    scenario = "f3";
    const [first, second] = [await h.createUser("ADMIN"), await h.createUser("ADMIN")];
    for (let round = 1; round <= ROUNDS; round++) {
      const users = await makeUsers(3);
      const olds = [];
      for (const user of users) olds.push(await h.seedSession(user, { checkedInHoursAgo: 48, workedHours: 1, zone: ZONE }));
      const values = olds.map((old) => [new Date(old.checkInAt.getTime() + 10 * 60_000), new Date(old.checkInAt.getTime() + 20 * 60_000)]);
      const results = await Promise.all(
        olds.map((old, i) => race([() => correct(first, old.id, values[i][0]), () => correct(second, old.id, values[i][1])])),
      );
      for (const [i, [a, b]] of results.entries()) {
        const what = `(f3) round ${round}, session ${i}`;
        expectOutcome(a, ["200", "409:CONFLICT"], `${what} first admin`);
        expectOutcome(b, ["200", "409:CONFLICT"], `${what} second admin`);
        const wins = [a, b].filter((r) => r.status === 200).length;
        assert.ok(wins >= 1, `${what}: one of them won`);
        const [row] = await h.sql(`SELECT "checkOutAt", "correctedAt" FROM "Attendance" WHERE "id" = $1`, olds[i].id);
        assert.ok(values[i].some((v) => v.getTime() === row.checkOutAt.getTime()), `${what}: the stored value is one of the two`);
        assert.equal((await auditActions(olds[i].id)).filter((x) => x === EVENT.fix).length, wins, `${what}: one CORRECTED row per correction that answered 200`);
      }
      await verify(`(f3) round ${round}`, users, olds);
    }
    report(t);
  });

  // ---- g -----------------------------------------------------------------------------------------------------------------------------------------------
  test("(g) every attendance operation against a SUPER_ADMIN switching the module off: it committed before the change or was refused 403 MODULE_NOT_AVAILABLE, nothing half-done", { timeout: TEST_TIMEOUT_MS }, async (t) => {
    scenario = "g";
    const MODULE = "MODULE_NOT_AVAILABLE";
    const admin = await h.createUser("ADMIN");
    const superAdmin = await h.createUser("SUPER_ADMIN");
    const modulePath = `/api/organizations/${h.ctx.organizationId}/modules/ATTENDANCE`;
    const setEnabled = (isEnabled) => send(isEnabled ? "enable module" : "disable module", superAdmin, "put", modulePath, { isEnabled });

    for (let round = 1; round <= 6; round++) {
      const what = `(g) round ${round}`;
      expectOutcome(await setEnabled(true), ["200"], `${what} enable`);
      const [arriving, leaving, corrected, reading, late] = await makeUsers(5);
      await openOrdinarySession(leaving);
      const old = await h.seedSession(corrected, { checkedInHoursAgo: 48, workedHours: 1, zone: ZONE });
      const at = new Date(old.checkInAt.getTime() + 30 * 60_000);

      const [inn, out, fix, mine, team, off] = await race(
        [
          () => checkIn(arriving),
          () => checkOut(leaving),
          () => correct(admin, old.id, at),
          () => read("GET /me", leaving, "/api/attendance/me"),
          () => read("GET /", admin, "/api/attendance"),
          () => setEnabled(false),
        ],
        20,
      );
      expectOutcome(inn, ["201", `403:${MODULE}`], `${what} check-in`);
      expectOutcome(out, ["200", `403:${MODULE}`], `${what} check-out`);
      expectOutcome(fix, ["200", `403:${MODULE}`], `${what} correction`);
      expectOutcome(mine, ["200", `403:${MODULE}`], `${what} GET /me`);
      expectOutcome(team, ["200", `403:${MODULE}`], `${what} GET /`);
      expectOutcome(off, ["200"], `${what} disable`);

      // what was committed is whole, what was refused changed nothing
      assert.equal((await h.rows(arriving.id)).length, inn.status === 201 ? 1 : 0, `${what}: the check-in is stored exactly when it answered 201`);
      const [leavingSession] = await h.rows(leaving.id);
      assert.equal(leavingSession.checkOutAt !== null, out.status === 200, `${what}: the session is closed exactly when the check-out answered 200`);
      const [oldRow] = await h.rows(corrected.id);
      assert.equal(oldRow.correctedAt !== null, fix.status === 200, `${what}: corrected exactly when the correction answered 200`);

      // nothing was committed AFTER the module was switched off (the change takes the Organization's row lock that every operation shares)
      const [{ disabledAt }] = await h.sql(`SELECT max("createdAt") AS "disabledAt" FROM "AuditLog" WHERE "action" = 'ORGANIZATION_MODULE_DISABLED' AND "organizationId" = $1`, h.ctx.organizationId);
      const limit = disabledAt.getTime() + 5; // the two clocks are the same machine's; a few milliseconds of rounding
      const users = [arriving, leaving, corrected, reading, late];
      const created = await h.sql(`SELECT "createdAt" FROM "Attendance" WHERE "userId" = ANY($1::text[])`, users.map((u) => u.id));
      for (const row of created) assert.ok(row.createdAt.getTime() <= limit, `${what}: a session was created after the module was switched off`);
      const events = await h.sql(`SELECT "action", "createdAt" FROM "AuditLog" WHERE "entity" = 'Attendance' AND "subjectUserId" = ANY($1::text[]) AND "action" NOT LIKE '%DENIED'`, users.map((u) => u.id));
      for (const event of events) assert.ok(event.createdAt.getTime() <= limit, `${what}: ${event.action} was recorded after the module was switched off`);

      // ... and from now on everything is refused, the data untouched
      expectOutcome(await checkIn(late), [`403:${MODULE}`], `${what} check-in after the change`);
      assert.equal((await h.rows(late.id)).length, 0);
      assert.equal((await h.sql(`SELECT "organization_module_effective"($1, 'ATTENDANCE') AS "on"`, h.ctx.organizationId))[0].on, false);
      await verify(what, users, [old]);
    }
    report(t);
  });

  // ---- h -----------------------------------------------------------------------------------------------------------------------------------------------
  // Three rounds of employees check in, are voided, retry, check out and are corrected while five readers keep reading the lists. Each round brings NEW people (an employee has one
  // day's worth of sessions), and the sessions of the earlier rounds stay where they are: a manager of the unit keeps seeing the employees of the unit, an administrator everybody of
  // the Organization - so what a list may contain is cumulative, but never a session of another manager, another unit, another Organization.
  //   assertTotals: false  the rows of a page are judged alone (status, shape, order, whose they are, never voided) and the page-versus-total gap is only REPORTED;
  //   assertTotals: true   the gap itself is asserted: a page never holds more rows than its own `meta.total`.
  async function listsDuringChanges(t, { assertTotals }) {
    scenario = assertTotals ? "h2" : "h1";
    const w = await seedWorld();
    const o = await seedOtherOrganization();
    const sales = w.units.sales.id;
    const READERS = 5;
    const mainOrg = w.organization.id;
    const ever = { main: [], sales: [], ops: [], other: [] }; // everybody created so far, per list that may show them
    const gaps = []; // the pages that held more rows than their total

    for (let round = 1; round <= 3; round++) {
      const viewer = await h.createUser("MANAGER", sales); // reads the team list
      const peerManager = await h.createUser("MANAGER", sales); // another manager of the same unit: a manager never sees them
      const salesStaff = await makeUsers(10, "EMPLOYEE", sales);
      const opsManager = await h.createUser("MANAGER", w.units.ops.id);
      const opsStaff = await makeUsers(2, "EMPLOYEE", w.units.ops.id);
      const otherStaff = await makeUsers(2, "EMPLOYEE", o.units.team.id);
      const ids = (list) => list.map((u) => u.id);
      const mainOrgUsers = [viewer, peerManager, ...salesStaff, opsManager, ...opsStaff];
      const everyone = [...mainOrgUsers, ...otherStaff];
      ever.main.push(...mainOrgUsers);
      ever.sales.push(...salesStaff); // the EMPLOYEES of the unit: a manager's team list never has another manager in it
      ever.ops.push(...opsStaff);
      ever.other.push(...otherStaff);

      // who reads what, and which sessions each may contain
      const spec = (name, user, route, allowed, voided = false) => ({ name, user, route, allowed: new Set(allowed), voided });
      const specs = [
        spec("employee GET /me", salesStaff[0], "/api/attendance/me?limit=100", [salesStaff[0].id]),
        spec("employee GET /me?includeVoided", salesStaff[1], "/api/attendance/me?includeVoided=true&limit=100", [salesStaff[1].id], true),
        spec("manager GET /me?includeVoided (ignored)", viewer, "/api/attendance/me?includeVoided=true&limit=100", [viewer.id]),
        spec("manager GET /", viewer, "/api/attendance?limit=100", [viewer.id, ...ids(ever.sales)]),
        spec("manager GET / page 2", viewer, "/api/attendance?limit=5&page=2", [viewer.id, ...ids(ever.sales)]),
        spec("manager GET /?includeVoided (ignored)", viewer, "/api/attendance?includeVoided=true&limit=100", [viewer.id, ...ids(ever.sales)]),
        spec("admin GET /", w.admin, "/api/attendance?limit=100", ids(ever.main)),
        spec("admin GET /?includeVoided", w.admin, "/api/attendance?includeVoided=true&limit=100", ids(ever.main), true),
        spec("other admin GET /", o.admin, "/api/attendance?limit=100", ids(ever.other)),
        spec("ops manager GET /", opsManager, "/api/attendance?limit=100", [opsManager.id, ...ids(ever.ops)]),
      ];

      const state = { stop: false, reads: 0, bySpec: new Map(), violations: [], totalBelowRows: [], closedSeen: new Map() };
      const check = (s, res) => {
        if (res.status !== 200) return state.violations.push(`${s.name}: answered ${outcomeOf(res)}`);
        const { data, meta } = res.body;
        if (!Array.isArray(data) || !meta) return state.violations.push(`${s.name}: not a page`);
        if (data.length > meta.limit) state.violations.push(`${s.name}: ${data.length} rows on a page of ${meta.limit}`);
        if (meta.total < data.length) state.totalBelowRows.push(`${s.name}: total ${meta.total} but ${data.length} rows`);
        if (new Set(data.map((r) => r.id)).size !== data.length) state.violations.push(`${s.name}: a session twice on one page`);
        for (let i = 1; i < data.length; i++) if (data[i - 1].checkInAt < data[i].checkInAt) state.violations.push(`${s.name}: not ordered by check-in, newest first`);
        for (const row of data) {
          if (!s.allowed.has(row.userId)) state.violations.push(`${s.name}: a session of ${short(row.userId)}, who is not theirs to see`);
          if (!s.voided) {
            if ("voidedAt" in row || "voidReason" in row) state.violations.push(`${s.name}: a row that carries voided fields`);
            if (row.checkOutAt !== null) state.closedSeen.set(row.id, s.name);
          } else if (row.voidedAt && row.voidReason !== "ACCIDENTAL_CHECK_OUT") state.violations.push(`${s.name}: a voided row without its reason`);
        }
      };
      const reader = async (n) => {
        for (let i = n; !state.stop && state.reads < 4000; i += READERS) {
          const s = specs[i % specs.length];
          check(s, await read(`GET ${s.name}`, s.user, s.route));
          state.reads++;
          state.bySpec.set(s.name, (state.bySpec.get(s.name) ?? 0) + 1);
          await sleep(rand(4));
        }
      };

      // every employee: check in, an accidental check-out, the retry, the real check-out; an administrator corrects the closed session
      const flow = async (user, adminOfUser) => {
        const what = `(h) round ${round}, ${short(user.id)}`;
        // The employees do not all start together: the lists change over a stretch of time (about half a second), not in one instant, so that the readers - whatever one read costs -
        // make well over the fifty reads that are asserted below while the sessions are changing.
        await sleep(rand(250));
        expectOutcome(await checkIn(user), ["201"], `${what} check-in`);
        await sleep(rand(120));
        const voided = await checkOut(user); // still within the threshold of the check-in: a void
        expectOutcome(voided, ["200"], `${what} accidental check-out`);
        assert.equal(voided.body.voided, true);
        await sleep(rand(120));
        expectOutcome(await checkIn(user), ["201"], `${what} retry`);
        await sleep(rand(120));
        const closed = await checkOut(user);
        expectOutcome(closed, ["200"], `${what} check-out`);
        if (closed.body.checkOutAt > closed.body.checkInAt) {
          expectOutcome(await correct(adminOfUser, closed.body.id, new Date(closed.body.checkInAt)), ["200"], `${what} correction`);
        }
      };

      const readers = Array.from({ length: READERS }, (_, n) => reader(n));
      await Promise.all([...mainOrgUsers.map((u) => flow(u, w.admin)), ...otherStaff.map((u) => flow(u, o.admin))]);
      state.stop = true;
      await Promise.all(readers);

      const what = `(h) round ${round}`;
      // the set-up itself is checked, not the code: every kind of list was read several times while the sessions were changing (how many reads fit in the window depends on what a read costs)
      const reads = specs.map((s) => [s.name, state.bySpec.get(s.name) ?? 0]);
      assert.ok(reads.every(([, n]) => n >= 3), `${what}: every list must be read at least 3 times while the sessions change; reads per list: ${reads.map(([name, n]) => `${name}=${n}`).join(", ")}`);
      assert.deepEqual(state.violations, [], `${what}: ${state.reads} reads`);
      gaps.push(...state.totalBelowRows);
      if (assertTotals) assert.deepEqual(state.totalBelowRows.slice(0, 5), [], `${what}: a page held more rows than its own total (${state.totalBelowRows.length} of ${state.reads} reads)`);
      // a session that is voided at the end was closed by its void: a row that showed it CLOSED was a voided session on a list that must not show one
      const voidedIds = new Set((await h.sql(`SELECT "id" FROM "Attendance" WHERE "voidedAt" IS NOT NULL`)).map((r) => r.id));
      const leaked = [...state.closedSeen].filter(([id]) => voidedIds.has(id));
      assert.deepEqual(leaked, [], `${what}: a voided session was listed to somebody who may not see it`);

      // at rest the totals are exact
      const n = async (text, ...params) => (await h.sql(text, ...params))[0].n;
      const visible = await n(`SELECT count(*)::int AS n FROM "Attendance" WHERE "organizationId" = $1 AND "voidedAt" IS NULL`, mainOrg);
      const everything = await n(`SELECT count(*)::int AS n FROM "Attendance" WHERE "organizationId" = $1`, mainOrg);
      const teamOfViewer =
        (await n(`SELECT count(*)::int AS n FROM "Attendance" WHERE "userId" = $1 AND "voidedAt" IS NULL`, viewer.id)) +
        (await n(
          `SELECT count(*)::int AS n FROM "Attendance" a JOIN "User" u ON u."id" = a."userId" WHERE a."orgUnitId" = $1 AND u."role" = 'EMPLOYEE' AND a."voidedAt" IS NULL`,
          sales,
        ));
      const rest = async (user, route) => (await h.req(user, "get", route)).body;
      const adminPage = await rest(w.admin, "/api/attendance?limit=100");
      assert.equal(adminPage.meta.total, visible, `${what}: the administrator's total`);
      assert.equal(adminPage.data.length, Math.min(visible, 100));
      assert.equal((await rest(w.admin, "/api/attendance?includeVoided=true&limit=100")).meta.total, everything, `${what}: the total with the voided ones`);
      assert.equal((await rest(viewer, "/api/attendance?limit=100")).meta.total, teamOfViewer, `${what}: the manager's team total`);
      assert.equal((await rest(viewer, "/api/attendance?includeVoided=true&limit=100")).meta.total, teamOfViewer, `${what}: a manager's includeVoided is ignored`);
      const own = await rest(salesStaff[1], "/api/attendance/me?includeVoided=true&limit=100");
      assert.deepEqual(own.data.map((r) => r.voidedAt !== null).sort(), [false, true], `${what}: an employee sees their own void`);
      assert.equal((await rest(salesStaff[1], "/api/attendance/me")).meta.total, 1);
      await verify(what, everyone);
    }
    t.diagnostic(`pages that held more rows than their own total: ${gaps.length}${gaps.length ? ` (e.g. ${gaps[0]})` : ""}`);
    report(t);
  }

  test("(h1) the lists, read all the time while sessions change: always 200, ordered, no duplicate, nobody else's session, no voided row for who may not see one; exact totals at rest", { timeout: TEST_TIMEOUT_MS }, (t) =>
    listsDuringChanges(t, { assertTotals: false }));
  test("(h2) the same reads: a page never holds more rows than its own meta.total", { timeout: TEST_TIMEOUT_MS }, (t) => listsDuringChanges(t, { assertTotals: true }));
});
