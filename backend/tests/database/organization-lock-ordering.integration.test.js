// Several Organizations, several units, several transactions at once. The "at least one (active) unit" checks take ONE lock, the
// advisory transaction lock of migration organization_check_gate, and only READ while they hold it: so however many Organizations a
// transaction touches, there is a single lock order (there is only one lock), and the checks cannot deadlock with each other.
//
// What these tests establish, with real transactions on separate connections of the restricted application role (and, where
// an Organization is updated, of the INTEGRITY role: temporary, not a superuser, h.integrityClient()):
//   - the checks take exactly that one lock, and nothing else on "Organization";
//   - N-way races (3 and 4 transactions) end with exactly the commits the invariant allows, never with a violation;
//   - overlapping moves between 3 Organizations, in cycles and in opposite directions, with several moves per transaction,
//     all commit, and no deadlock occurred in the rounds below (that is a measured result of these rounds, not a proof);
//   - moves, deactivations and re-activations mixed at random: the invariant holds after every round, and every aborted
//     transaction is reported with its SQLSTATE;
//   - what CAN still deadlock (rows of the transactions' own statements locked in opposite orders), what PostgreSQL does then
//     (SQLSTATE 40P01, one victim) and how the error layer answers;
//   - the isolation levels: READ COMMITTED supported; REPEATABLE READ refused by the database (the invariant could not be kept);
//     SERIALIZABLE not supported, observed to abort with 40001 in the measured race.
// Every wait is bounded. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const h = require("../support/db");
const { attempt, deferred, holdAndRace, meeting, summary } = require("../support/concurrency");

const KEEP_ACTIVE = /Active organization \S+ must keep at least one active organizational unit/;
const id = (prefix) => `${prefix}-${crypto.randomUUID()}`;

// A small deterministic pseudo-random generator, so that a failing round can be reproduced.
function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

describe("lock ordering, N-way concurrency and isolation of the Organization / unit checks", () => {
  let clients; // the application role: one connection pool per concurrent transaction
  let admins; // the integrity role (not a superuser): for updating Organizations, which the application role may not
  let movers; // Phase 4: six more connections of the integrity role. A unit never changes Organization for the application role (it has no UPDATE on that column: 42501), so the
  //           transactions that MOVE units - the mechanism of these tests - are the privileged role's; the deactivations and activations stay with the application role

  before(async () => {
    await h.start({ app: false });
    clients = Array.from({ length: 6 }, (_, n) => h.runtimeClient(`rt${n}`));
    admins = [await h.integrityClient("integrity0"), await h.integrityClient("integrity1")];
    movers = await Promise.all(Array.from({ length: 6 }, (_, n) => h.integrityClient(`mover${n}`)));
  });
  after(() => h.stop());

  // ---- fixtures and readers --------------------------------------------------------------------------------------------------------
  async function organization({ active = true, units = [true] } = {}) {
    const orgId = id("org");
    const unitIds = units.map(() => id("u"));
    await h.ctx.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`INSERT INTO "Organization" ("id", "name", "isActive", "updatedAt") VALUES ($1, $2, $3, now())`, orgId, `Org ${orgId}`, active);
      for (const [index, isActive] of units.entries()) {
        await tx.$executeRawUnsafe(`INSERT INTO "OrgUnit" ("id", "name", "organizationId", "isActive", "updatedAt") VALUES ($1, $2, $3, $4, now())`, unitIds[index], `Unit ${unitIds[index]}`, orgId, isActive);
      }
    });
    return { orgId, unitIds };
  }
  const setUnit = (client, unitId, isActive) => client.$executeRawUnsafe(`UPDATE "OrgUnit" SET "isActive" = $2 WHERE "id" = $1`, unitId, isActive);
  // Phase 4: a unit never changes Organization unless a maintenance operation declares it (h.MAINTENANCE); these tests use the move as the MECHANISM of what they prove
  const move = (client, unitId, orgId) => client.$executeRawUnsafe(`UPDATE "OrgUnit" SET "organizationId" = $2 FROM ${h.MAINTENANCE} WHERE "id" = $1`, unitId, orgId);
  const setOrganization = (client, orgId, isActive) => client.$executeRawUnsafe(`UPDATE "Organization" SET "isActive" = $2 WHERE "id" = $1`, orgId, isActive);
  const state = (orgIds) =>
    h.sql(
      `SELECT o."id", o."isActive" AS active, (SELECT count(*)::int FROM "OrgUnit" u WHERE u."organizationId" = o."id") AS units,
              (SELECT count(*)::int FROM "OrgUnit" u WHERE u."organizationId" = o."id" AND u."isActive") AS "activeUnits"
         FROM "Organization" o WHERE o."id" = ANY($1::text[]) ORDER BY o."id"`,
      orgIds,
    );
  // The invariant, as a reader sees it: every Organization has a unit, and an active one has an active unit.
  const assertInvariant = async (orgIds, label) => {
    for (const o of await state(orgIds)) {
      assert.ok(o.units >= 1, `${label}: organization has ${o.units} units`);
      assert.ok(!o.active || o.activeUnits >= 1, `${label}: an ACTIVE organization has ${o.activeUnits} active units`);
    }
  };
  const totalUnits = async (orgIds) => (await state(orgIds)).reduce((sum, o) => sum + o.units, 0);

  // ---- what the checks lock ---------------------------------------------------------------------------------------------------------
  describe("the lock", () => {
    test("a transaction that has run the checks holds exactly ONE advisory lock, the gate (71540, hashtext(schema)), and no row lock on Organization", async () => {
      const { orgId, unitIds } = await organization({ units: [true, true] });
      const [{ key }] = await h.sql(`SELECT hashtext($1)::int AS key`, h.ctx.schema);
      const observed = deferred();
      const release = deferred();
      const holder = attempt(clients[0], async (tx) => {
        const [{ pid }] = await tx.$queryRaw`SELECT pg_backend_pid() AS pid`;
        await setUnit(tx, unitIds[0], false);
        await tx.$executeRawUnsafe(`SET CONSTRAINTS ALL IMMEDIATE`);
        observed.resolve(pid);
        await release.promise;
      });
      holder.then(() => observed.resolve(null));
      const pid = await observed.promise;
      try {
        assert.ok(pid, "the holder reached its checks");
        const advisory = await h.sql(`SELECT classid, objid, objsubid, granted FROM pg_locks WHERE pid = $1 AND locktype = 'advisory'`, pid);
        assert.equal(advisory.length, 1, "exactly one advisory lock");
        assert.equal(Number(advisory[0].classid), 71540, "the first key of the gate");
        assert.equal(Number(advisory[0].objid), key >>> 0, "its second key is the hash of the SCHEMA of the table");
        assert.equal(advisory[0].objsubid, 2, "the two-key space (it cannot collide with the single-key locks of the application)");
        assert.equal(advisory[0].granted, true);
        const rowLocks = await h.sql(
          `SELECT l.mode FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
            WHERE l.pid = $1 AND c.relname = 'Organization' AND c.relnamespace = current_schema()::regnamespace AND l.mode NOT IN ('AccessShareLock', 'RowShareLock')`,
          pid,
        );
        assert.deepEqual(rowLocks, [], "no exclusive-type lock on the Organization table: only the reads (and the share lock of the foreign key) of the checks");
        const [{ n }] = await h.sql(`SELECT count(*)::int AS n FROM pg_locks WHERE pid = $1 AND locktype = 'tuple'`, pid);
        assert.equal(n, 0, "no tuple (row) lock is being waited for or held as a queue place");
      } finally {
        release.resolve();
        await holder;
      }
      assert.equal((await state([orgId]))[0].units, 2);
    });

    test("changes that cannot violate anything take NO lock at all: creating, renaming, activating a unit, deactivating an Organization", async () => {
      const { orgId, unitIds } = await organization({ units: [true, false] });
      const observed = deferred();
      const release = deferred();
      const holder = attempt(clients[0], async (tx) => {
        const [{ pid }] = await tx.$queryRaw`SELECT pg_backend_pid() AS pid`;
        await setUnit(tx, unitIds[1], true); // activating
        await tx.$executeRawUnsafe(`UPDATE "OrgUnit" SET "name" = 'Renamed' WHERE "id" = $1`, unitIds[0]);
        await tx.$executeRawUnsafe(`INSERT INTO "OrgUnit" ("id", "name", "organizationId", "updatedAt") VALUES ($1, 'Third', $2, now())`, id("u"), orgId);
        await tx.$executeRawUnsafe(`SET CONSTRAINTS ALL IMMEDIATE`);
        observed.resolve(pid);
        await release.promise;
      });
      holder.then(() => observed.resolve(null));
      const pid = await observed.promise;
      try {
        const [{ n }] = await h.sql(`SELECT count(*)::int AS n FROM pg_locks WHERE pid = $1 AND locktype = 'advisory'`, pid);
        assert.equal(n, 0, "none of those changes took the gate");
      } finally {
        release.resolve();
        await holder;
      }
    });
  });

  // ---- 1. three or more concurrent deactivations in the same Organization --------------------------------------------------------
  describe("1. three or more concurrent deactivations in one Organization", () => {
    test("DETERMINISTIC: three transactions, each deactivating one of the last three units: the two waiters queue behind the holder; exactly two commit, one aborts", async (t) => {
      const { orgId, unitIds } = await organization({ units: [true, true, true] });
      const result = await holdAndRace(
        { client: clients[0], work: (tx) => setUnit(tx, unitIds[0], false) },
        [
          { client: clients[1], work: (tx) => setUnit(tx, unitIds[1], false) },
          { client: clients[2], work: (tx) => setUnit(tx, unitIds[2], false) },
        ],
        { expectBlocked: 2 },
      );
      const all = [result.holder, ...result.challengers];
      t.diagnostic(`3 deactivations of the last 3 units: ${summary(all)} | waiters seen: ${result.blocked}`);
      assert.equal(result.blocked, 2, "both challengers were seen waiting for the holder");
      assert.equal(all.filter((r) => r.ok).length, 2, "exactly two commit");
      const aborted = all.filter((r) => !r.ok);
      assert.equal(aborted.length, 1);
      assert.equal(aborted[0].sqlstate, "23514");
      assert.match(aborted[0].message, KEEP_ACTIVE);
      assert.equal((await state([orgId]))[0].activeUnits, 1);
    });

    test("FREE-RUNNING: four transactions deactivate four units of a four-unit Organization at the same moment, 8 rounds: exactly three commit each time", async (t) => {
      const sqlstates = new Set();
      for (let round = 0; round < 8; round += 1) {
        const { orgId, unitIds } = await organization({ units: [true, true, true, true] });
        const together = meeting(4);
        const results = await Promise.all(
          unitIds.map((unitId, n) =>
            attempt(clients[n], async (tx) => {
              try {
                await setUnit(tx, unitId, false);
              } finally {
                await together.arrive();
              }
            }),
          ),
        );
        for (const r of results.filter((x) => !x.ok)) sqlstates.add(r.sqlstate);
        assert.equal(results.filter((r) => r.ok).length, 3, `round ${round}: ${summary(results)}`);
        assert.equal((await state([orgId]))[0].activeUnits, 1, `round ${round}`);
      }
      t.diagnostic(`aborted transactions, SQLSTATEs seen: ${[...sqlstates].join(", ")}`);
      assert.deepEqual([...sqlstates], ["23514"], "the only reason to abort was the invariant (no deadlock, no timeout)");
    });
  });

  // ---- 2, 3. moves across overlapping Organizations --------------------------------------------------------------------------------
  describe("2-3. moves across three overlapping Organizations", () => {
    test("three transactions move one unit each in a CYCLE (A->B, B->C, C->A): all commit, 12 rounds, no deadlock", async (t) => {
      const sqlstates = [];
      for (let round = 0; round < 12; round += 1) {
        const [a, b, c] = [await organization({ units: [true, true, true] }), await organization({ units: [true, true, true] }), await organization({ units: [true, true, true] })];
        const together = meeting(3);
        const run = (client, unitId, orgId) =>
          attempt(client, async (tx) => {
            try {
              await move(tx, unitId, orgId);
            } finally {
              await together.arrive(); // all three moves are made before any commit
            }
          });
        const results = await Promise.all([run(movers[0], a.unitIds[0], b.orgId), run(movers[1], b.unitIds[0], c.orgId), run(movers[2], c.unitIds[0], a.orgId)]);
        sqlstates.push(...results.filter((r) => !r.ok).map((r) => r.sqlstate));
        assert.deepEqual(results.map((r) => r.ok), [true, true, true], `round ${round}: ${summary(results)}`);
        await assertInvariant([a.orgId, b.orgId, c.orgId], `round ${round}`);
        assert.equal(await totalUnits([a.orgId, b.orgId, c.orgId]), 9, "no unit was lost or duplicated");
      }
      t.diagnostic(`cycle: 36 transactions, aborted: ${sqlstates.length}${sqlstates.length ? ` (${sqlstates.join(", ")})` : ""}`);
    });

    test("MULTI-MOVE transactions in opposite directions across three Organizations (two moves each, in different orders): all commit, 20 rounds, no deadlock", async (t) => {
      const sqlstates = [];
      for (let round = 0; round < 20; round += 1) {
        const [a, b, c] = [await organization({ units: [true, true, true, true] }), await organization({ units: [true, true, true, true] }), await organization({ units: [true, true, true, true] })];
        const together = meeting(3);
        // each transaction makes two moves; the Organizations they touch overlap and the order of the pairs is opposite
        const plans = [
          [[a.unitIds[0], b.orgId], [b.unitIds[3], c.orgId]], //  A->B, then B->C
          [[b.unitIds[0], c.orgId], [c.unitIds[3], a.orgId]], //  B->C, then C->A
          [[c.unitIds[0], a.orgId], [a.unitIds[3], b.orgId]], //  C->A, then A->B
        ];
        if (round % 2 === 1) plans.forEach((plan) => plan.reverse()); // and the other order of each pair, every second round
        const results = await Promise.all(
          plans.map((plan, n) =>
            attempt(movers[n], async (tx) => {
              try {
                for (const [unitId, orgId] of plan) await move(tx, unitId, orgId);
              } finally {
                await together.arrive();
              }
            }),
          ),
        );
        sqlstates.push(...results.filter((r) => !r.ok).map((r) => r.sqlstate));
        assert.deepEqual(results.map((r) => r.ok), [true, true, true], `round ${round}: ${summary(results)}`);
        await assertInvariant([a.orgId, b.orgId, c.orgId], `round ${round}`);
        assert.equal(await totalUnits([a.orgId, b.orgId, c.orgId]), 12);
      }
      t.diagnostic(`multi-move: 60 transactions, aborted: ${sqlstates.length}${sqlstates.length ? ` (${sqlstates.join(", ")})` : ""}`);
    });

    test("moves that together would empty an Organization: the invariant decides, not the timing (A has two units; two transactions move one each away)", async (t) => {
      const sqlstates = new Set();
      for (let round = 0; round < 8; round += 1) {
        const a = await organization({ units: [true, true] });
        const b = await organization({ units: [true, true] });
        const c = await organization({ units: [true, true] });
        const together = meeting(2);
        const run = (client, unitId, orgId) =>
          attempt(client, async (tx) => {
            try {
              await move(tx, unitId, orgId);
            } finally {
              await together.arrive();
            }
          });
        const results = await Promise.all([run(movers[0], a.unitIds[0], b.orgId), run(movers[1], a.unitIds[1], c.orgId)]);
        for (const r of results.filter((x) => !x.ok)) sqlstates.add(r.sqlstate);
        assert.equal(results.filter((r) => r.ok).length, 1, `round ${round}: ${summary(results)}`);
        await assertInvariant([a.orgId, b.orgId, c.orgId], `round ${round}`);
      }
      t.diagnostic(`aborted, SQLSTATEs: ${[...sqlstates].join(", ")}`);
      assert.deepEqual([...sqlstates], ["23514"]);
    });
  });

  // ---- 4. moves combined with deactivation ---------------------------------------------------------------------------------------
  describe("4. moves combined with deactivations", () => {
    test("DETERMINISTIC: one move out of A, one deactivation in A and one move into A, all at once: the waiters queue, the invariant holds", async (t) => {
      const a = await organization({ units: [true, true] });
      const b = await organization({ units: [true, true] });
      const result = await holdAndRace(
        { client: movers[0], work: (tx) => move(tx, a.unitIds[0], b.orgId) }, // A: a1 leaves
        [
          { client: clients[1], work: (tx) => setUnit(tx, a.unitIds[1], false) }, // A: a2 deactivated -> would empty A of active units
          { client: movers[2], work: (tx) => move(tx, b.unitIds[0], a.orgId) }, // A gains b1
        ],
        { expectBlocked: 2 },
      );
      const all = [result.holder, ...result.challengers];
      t.diagnostic(`move-out, deactivation, move-in: ${summary(all)} | waiters seen: ${result.blocked}`);
      assert.equal(result.blocked, 2);
      // whatever the order the queue served them in, A ends with an active unit
      await assertInvariant([a.orgId, b.orgId], "after");
      assert.equal(await totalUnits([a.orgId, b.orgId]), 4);
      for (const r of all.filter((x) => !x.ok)) assert.equal(r.sqlstate, "23514");
    });

    test("FREE-RUNNING at random: moves, deactivations and re-activations of 4 concurrent transactions over 3 Organizations, 25 rounds: the invariant never breaks", async (t) => {
      const rnd = random(20261209);
      const aborts = new Map();
      let committed = 0;
      for (let round = 0; round < 25; round += 1) {
        const orgs = [await organization({ units: [true, true, false] }), await organization({ active: false, units: [true, false] }), await organization({ units: [true, true] })];
        const orgIds = orgs.map((o) => o.orgId);
        const units = orgs.flatMap((o) => o.unitIds);
        const pick = (list) => list[Math.floor(rnd() * list.length)];
        // Each transaction changes a unit of its OWN (drawn without replacement) and only one of them re-activates: a barrier plus
        // two transactions on one row would be a deadlock of the TEST, not a property of the database.
        const own = [...units].sort(() => rnd() - 0.5);
        let reactivated = false;
        const together = meeting(4);
        const results = await Promise.all(
          Array.from({ length: 4 }, (_, n) => {
            let kind = pick(["deactivate", "move", "move", "reactivate", "activate"]);
            if (kind === "reactivate" && reactivated) kind = "deactivate";
            reactivated ||= kind === "reactivate";
            const unitId = own[n];
            const orgId = pick(orgIds);
            const client = kind === "reactivate" ? admins[0] : kind === "move" ? movers[n] : clients[n];
            return attempt(client, async (tx) => {
              try {
                if (kind === "deactivate") await setUnit(tx, unitId, false);
                else if (kind === "activate") await setUnit(tx, unitId, true);
                else if (kind === "move") await move(tx, unitId, orgId);
                else await setOrganization(tx, orgId, true);
              } finally {
                await together.arrive();
              }
            });
          }),
        );
        committed += results.filter((r) => r.ok).length;
        for (const r of results.filter((x) => !x.ok)) aborts.set(r.sqlstate, (aborts.get(r.sqlstate) ?? 0) + 1);
        await assertInvariant(orgIds, `round ${round} (${summary(results)})`);
      }
      t.diagnostic(`100 random transactions: ${committed} committed; aborted by SQLSTATE: ${JSON.stringify(Object.fromEntries(aborts))}`);
      for (const sqlstate of aborts.keys()) assert.ok(["23514", "40P01", "23503", "23505", "23001"].includes(sqlstate), `unexpected SQLSTATE ${sqlstate}`);
    });
  });

  // ---- 5. re-activation combined with unit changes ----------------------------------------------------------------------------------
  describe("5. re-activating an Organization together with unit changes", () => {
    test("DETERMINISTIC: re-activation holds the gate; a deactivation of its only active unit waits and fails; activating another unit does not wait and succeeds", async (t) => {
      const { orgId, unitIds } = await organization({ active: false, units: [true, false, false] });
      const result = await holdAndRace(
        { client: admins[0], work: (tx) => setOrganization(tx, orgId, true) },
        [
          { client: clients[1], work: (tx) => setUnit(tx, unitIds[0], false) }, // waits, then sees the Organization active: refused
          { client: clients[2], work: (tx) => setUnit(tx, unitIds[1], true) }, // activating needs no lock
        ],
        { expectBlocked: 1 },
      );
      t.diagnostic(`re-activation, deactivation, activation: ${summary([result.holder, ...result.challengers])} | waiters seen: ${result.blocked}`);
      assert.equal(result.blocked, 1, "only the deactivation waits");
      assert.equal(result.holder.ok, true);
      // the deactivation either failed (the state it judged had the Organization active with one active unit) or, if the activation
      // of the second unit committed first, it was allowed: both are consistent. What may never happen is an empty active Organization.
      for (const r of result.challengers.filter((x) => !x.ok)) assert.equal(r.sqlstate, "23514");
      await assertInvariant([orgId], "after");
    });

    test("FREE-RUNNING: re-activation, deactivation of the active unit, activation of another unit and a move of a third, 4 at once, 15 rounds: never an active Organization without an active unit", async (t) => {
      const aborts = new Map();
      for (let round = 0; round < 15; round += 1) {
        const target = await organization({ units: [true, true] });
        const { orgId, unitIds } = await organization({ active: false, units: [true, false, false] });
        const together = meeting(4);
        const step = (client, change) =>
          attempt(client, async (tx) => {
            try {
              await change(tx);
            } finally {
              await together.arrive();
            }
          });
        const results = await Promise.all([
          step(admins[0], (tx) => setOrganization(tx, orgId, true)),
          step(clients[1], (tx) => setUnit(tx, unitIds[0], false)),
          step(clients[2], (tx) => setUnit(tx, unitIds[1], true)),
          step(movers[3], (tx) => move(tx, unitIds[2], target.orgId)), // a row of its own: an inactive unit of the same Organization
        ]);
        for (const r of results.filter((x) => !x.ok)) aborts.set(r.sqlstate, (aborts.get(r.sqlstate) ?? 0) + 1);
        await assertInvariant([orgId, target.orgId], `round ${round} (${summary(results)})`);
      }
      t.diagnostic(`60 transactions; aborted by SQLSTATE: ${JSON.stringify(Object.fromEntries(aborts))}`);
      for (const sqlstate of aborts.keys()) assert.ok(["23514", "40P01"].includes(sqlstate), `unexpected SQLSTATE ${sqlstate}`);
    });
  });

  // ---- what can still deadlock -----------------------------------------------------------------------------------------------------
  describe("what can still deadlock, and how it ends", () => {
    test("two transactions that update the same two units in OPPOSITE orders deadlock on their OWN statements: PostgreSQL aborts one (40P01), the other commits, the invariant holds", async (t) => {
      const { orgId, unitIds } = await organization({ units: [true, true, true, true] });
      const [u1, u2] = [unitIds[0], unitIds[1]];
      const together = meeting(2);
      const run = (client, first, second) =>
        attempt(client, async (tx) => {
          await setUnit(tx, first, false);
          await together.arrive(); // each holds the row lock of its first unit
          await setUnit(tx, second, false); // ... and waits for the other's
        });
      const results = await Promise.all([run(clients[0], u1, u2), run(clients[1], u2, u1)]);
      t.diagnostic(`opposite row order: ${summary(results)}`);
      assert.equal(results.filter((r) => r.ok).length, 1, "one victim, one survivor");
      assert.equal(results.find((r) => !r.ok).sqlstate, "40P01", "deadlock_detected");
      assert.equal((await state([orgId]))[0].activeUnits, 2, "only the survivor's two changes were applied");
    });

    test("a transaction that runs the checks EARLY (SET CONSTRAINTS IMMEDIATE) keeps the gate and then waits for a row of another transaction that waits for the gate: deadlock 40P01, never a violation", async (t) => {
      const { orgId, unitIds } = await organization({ units: [true, true, true, true] });
      const [u1, u2, u3] = unitIds;
      const aHoldsRow = deferred();
      const bHoldsGate = deferred();
      // A: changes u1 (row lock) and then waits until B has the gate; B: takes the gate (checks early) and then needs u1.
      const a = attempt(clients[0], async (tx) => {
        await setUnit(tx, u1, false);
        aHoldsRow.resolve();
        await bHoldsGate.promise;
        await setUnit(tx, u2, false);
        await tx.$executeRawUnsafe(`SET CONSTRAINTS ALL IMMEDIATE`); // needs the gate B holds
      });
      await aHoldsRow.promise;
      const b = attempt(clients[1], async (tx) => {
        await setUnit(tx, u3, false);
        await tx.$executeRawUnsafe(`SET CONSTRAINTS ALL IMMEDIATE`); // B takes the gate here
        bHoldsGate.resolve();
        await setUnit(tx, u1, true); // ... and now waits for A's row, while A waits for B's gate
      });
      const results = await Promise.all([a, b]);
      t.diagnostic(`early check + opposite wait: ${summary(results)}`);
      assert.ok(results.some((r) => !r.ok), "at least one transaction is the victim");
      for (const r of results.filter((x) => !x.ok)) assert.ok(["40P01", "55P03"].includes(r.sqlstate), `unexpected SQLSTATE ${r.sqlstate}`);
      await assertInvariant([orgId], "after");
    });

    test("how the error layer answers: a deadlock or a lock timeout - of a MODEL call or of a raw statement - is a 409 CONFLICT (retryable) or a 503, never a generic 500; there is NO automatic retry", async (t) => {
      const { toAppError } = require(path.join(h.ROOT, "src", "utils", "toAppError"));
      const { orgId, unitIds } = await organization({ units: [true, true, true, true] });
      const model = async (client, first, second, together) =>
        client
          .$transaction(
            async (tx) => {
              await tx.orgUnit.update({ where: { id: first }, data: { name: `n-${id("x")}` } });
              await together.arrive();
              await tx.orgUnit.update({ where: { id: second }, data: { name: `n-${id("y")}` } });
            },
            { timeout: 20_000, maxWait: 20_000 },
          )
          .then(() => null, (err) => err);
      const together = meeting(2);
      const errors = (await Promise.all([model(clients[0], unitIds[0], unitIds[1], together), model(clients[1], unitIds[1], unitIds[0], together)])).filter(Boolean);
      assert.equal(errors.length, 1, "one deadlock victim");
      const mapped = toAppError(errors[0]);
      t.diagnostic(`model API deadlock: ${errors[0].name}, Prisma code ${errors[0].code ?? "none"}, answered as ${mapped ? `${mapped.status} ${mapped.code} ${JSON.stringify(mapped.details)}` : "unexpected (generic 500)"}`);
      assert.equal(errors[0].name, "PrismaClientUnknownRequestError", "Prisma gives a deadlock victim of a MODEL call no code (never P2034)");
      assert.equal(mapped?.status, 409);
      assert.equal(mapped.code, "CONFLICT");
      assert.equal(mapped.details?.retryable, true, "the client is told it may retry; the server never retries by itself");
      assert.ok(!JSON.stringify(mapped).includes("Process"), "nothing of the PostgreSQL detail (process numbers) is passed on");

      // the same deadlock through RAW statements: P2010 with the SQLSTATE in meta
      const together2 = meeting(2);
      const raw = (client, first, second) =>
        client
          .$transaction(
            async (tx) => {
              await setUnit(tx, first, true);
              await together2.arrive();
              await setUnit(tx, second, true);
            },
            { timeout: 20_000, maxWait: 20_000 },
          )
          .then(() => null, (err) => err);
      const rawErrors = (await Promise.all([raw(clients[2], unitIds[2], unitIds[3]), raw(clients[3], unitIds[3], unitIds[2])])).filter(Boolean);
      assert.equal(rawErrors.length, 1);
      assert.equal(rawErrors[0].code, "P2010");
      assert.equal(rawErrors[0].meta?.code, "40P01");
      const rawMapped = toAppError(rawErrors[0]);
      t.diagnostic(`raw statement deadlock: P2010 / 40P01, answered as ${rawMapped?.status} ${rawMapped?.code}`);
      assert.equal(rawMapped?.status, 409);
      assert.equal(rawMapped.details?.retryable, true);

      // a lock wait that outlasts the role's lock_timeout (3 s): SQLSTATE 55P03, answered as 503 (the same as a transaction timeout)
      const { orgId: other, unitIds: otherUnits } = await organization({ units: [true, true] });
      const holding = deferred();
      const releaseHolder = deferred();
      const holder = attempt(clients[4], async (tx) => {
        await setUnit(tx, otherUnits[0], true);
        holding.resolve();
        await releaseHolder.promise;
      });
      await holding.promise;
      const timedOut = await clients[5]
        .$transaction((tx) => tx.orgUnit.update({ where: { id: otherUnits[0] }, data: { name: "waits for the lock" } }), { timeout: 20_000, maxWait: 20_000 })
        .then(() => null, (err) => err);
      releaseHolder.resolve();
      await holder;
      assert.ok(timedOut, "the second update gave up waiting");
      const timeoutMapped = toAppError(timedOut);
      t.diagnostic(`lock timeout of a MODEL call: ${timedOut.name}, answered as ${timeoutMapped?.status} ${timeoutMapped?.code}`);
      assert.equal(timeoutMapped?.status, 503);
      assert.equal(timeoutMapped.code, "SERVICE_UNAVAILABLE");
      await assertInvariant([other], "after");
      await assertInvariant([orgId], "after");
    });
  });

  // ---- isolation -----------------------------------------------------------------------------------------------------------------------
  describe("isolation levels", () => {
    // T2 takes its snapshot FIRST, then T1 changes its unit and commits, then T2 changes ITS unit and runs its check (the situation
    // in which a snapshot-based check would let both through). `level` is the isolation level of BOTH transactions.
    async function staleSnapshotRace(level) {
      const { orgId, unitIds } = await organization({ units: [true, true] });
      const snapshotTaken = deferred();
      const firstCommitted = deferred();
      const options = { isolationLevel: level };
      const second = attempt(
        clients[1],
        async (tx) => {
          await tx.$queryRawUnsafe(`SELECT 1`); // the snapshot of a REPEATABLE READ / SERIALIZABLE transaction is taken here
          snapshotTaken.resolve();
          await firstCommitted.promise;
          await setUnit(tx, unitIds[1], false);
          await tx.$executeRawUnsafe(`SET CONSTRAINTS ALL IMMEDIATE`);
        },
        options,
      );
      await snapshotTaken.promise;
      const first = await attempt(
        clients[0],
        async (tx) => {
          await setUnit(tx, unitIds[0], false);
          await tx.$executeRawUnsafe(`SET CONSTRAINTS ALL IMMEDIATE`);
        },
        options,
      );
      firstCommitted.resolve();
      const secondResult = await second;
      return { first, second: secondResult, active: (await state([orgId]))[0].activeUnits };
    }

    test("READ COMMITTED (supported): the second transaction sees the first one's commit and is refused", async (t) => {
      const r = await staleSnapshotRace("ReadCommitted");
      t.diagnostic(`READ COMMITTED: first ${summary([r.first])}, second ${summary([r.second])}, active units left ${r.active}`);
      assert.equal(r.first.ok, true);
      assert.equal(r.second.ok, false);
      assert.equal(r.second.sqlstate, "23514");
      assert.equal(r.active, 1);
    });

    test("REPEATABLE READ (not supported): the database REFUSES the check (0A000) instead of letting the invariant break; the Organization keeps an active unit", async (t) => {
      const r = await staleSnapshotRace("RepeatableRead");
      t.diagnostic(`REPEATABLE READ: first ${summary([r.first])}, second ${summary([r.second])}, active units left ${r.active}`);
      assert.equal(r.first.ok, false, "even the first transaction is refused: the guard applies to every REPEATABLE READ transaction that changes units");
      assert.equal(r.first.sqlstate, "0A000");
      assert.equal(r.second.sqlstate, "0A000");
      assert.equal(r.active, 2, "nothing was applied: both units are still active");
    });

    test("REPEATABLE READ does not get in the way of changes that need no check (a rename, creating a unit)", async () => {
      const { orgId, unitIds } = await organization({ units: [true, true] });
      const result = await attempt(
        clients[0],
        async (tx) => {
          await tx.$executeRawUnsafe(`UPDATE "OrgUnit" SET "name" = 'Renamed under RR' WHERE "id" = $1`, unitIds[0]);
          await tx.$executeRawUnsafe(`INSERT INTO "OrgUnit" ("id", "name", "organizationId", "updatedAt") VALUES ($1, 'Another', $2, now())`, id("u"), orgId);
          await tx.$executeRawUnsafe(`SET CONSTRAINTS ALL IMMEDIATE`);
        },
        { isolationLevel: "RepeatableRead" },
      );
      assert.equal(result.ok, true, summary([result]));
    });

    test("SERIALIZABLE (not supported, not part of the design): in the measured race PostgreSQL aborts the second transaction with 40001 and the invariant holds", async (t) => {
      const r = await staleSnapshotRace("Serializable");
      t.diagnostic(`SERIALIZABLE: first ${summary([r.first])}, second ${summary([r.second])}, active units left ${r.active}`);
      assert.ok(r.active >= 1, "an Organization with no active unit is never the outcome");
      assert.equal(r.second.ok, false);
      assert.ok(["40001", "23514"].includes(r.second.sqlstate), `second: ${summary([r.second])}`);
    });
  });
});
