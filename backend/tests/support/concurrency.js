// Helpers for tests that run REAL concurrent transactions, each on its own database connection (h.runtimeClient / h.migrationClient).
// Everything here is bounded in time and never throws: a transaction that fails is reported with its SQLSTATE instead.
const h = require("./db");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};

// What the failure of a transaction (or of a statement of it) tells us. Prisma reports a failed RAW statement as P2010 with the
// SQLSTATE in meta.code, a failed model call as its own code (P2034 = deadlock or write conflict) and a failed COMMIT as a message
// only; for that last case the SQLSTATE is read from the message, so that every aborted transaction can be reported with one.
const FROM_MESSAGE = [
  [/deadlock detected/i, "40P01"],
  [/could not serialize access/i, "40001"],
  [/lock timeout/i, "55P03"],
  [/statement timeout/i, "57014"],
  [/not supported in a REPEATABLE READ/i, "0A000"],
  [/must (keep|contain) at least one/i, "23514"],
  [/permission denied/i, "42501"],
];
function describeFailure(err) {
  const message = String(err.meta?.message ?? err.message ?? "").replace(/\s+/g, " ");
  const fromMessage = FROM_MESSAGE.find(([pattern]) => pattern.test(message))?.[1];
  return { sqlstate: err.meta?.code ?? fromMessage ?? "unknown", prismaCode: err.code ?? null, message };
}

// Runs `work(tx)` as ONE interactive transaction of `client`. Never throws: { ok: true } or { ok: false, sqlstate, prismaCode, message }.
async function attempt(client, work, { isolationLevel, timeoutMs = 20_000 } = {}) {
  try {
    await client.$transaction(work, { timeout: timeoutMs, maxWait: timeoutMs, ...(isolationLevel ? { isolationLevel } : {}) });
    return { ok: true };
  } catch (err) {
    return { ok: false, ...describeFailure(err) };
  }
}

// A rendezvous for `parties` transactions. arrive() is called by each of them AFTER its own changes, in a `finally`: a transaction
// that failed still arrives, so the others are never left waiting for it. All of them are released together. It also opens by
// itself after `timeoutMs` (shorter than the role's lock_timeout of 3 s): a participant that is stuck behind a ROW LOCK of another
// participant (which is waiting here) must not make the test wait for ever. The tests give each transaction rows of its own, so
// that this is only a safety net.
function meeting(parties, { timeoutMs = 1500 } = {}) {
  let arrived = 0;
  const open = deferred();
  const timer = setTimeout(open.resolve, timeoutMs);
  timer.unref();
  return {
    arrive() {
      arrived += 1;
      if (arrived >= parties) open.resolve();
      return open.promise;
    },
  };
}

// The dangerous interleaving, forced instead of hoped for. The HOLDER makes its change and runs its checks at once
// (SET CONSTRAINTS ALL IMMEDIATE): it passed, and from now on it holds whatever lock the checks take, without committing. Then every
// CHALLENGER makes its change and runs its checks: each one must WAIT for the holder (seen in pg_stat_activity, by application_name).
// The holder is then released (it commits) and the challengers go through the checks one after the other, each judging a state that
// contains the commits before it. Without the lock they would all pass on the stale state, and all commit.
//   holder / challenger: { client, work: async (tx) => ... }
async function holdAndRace(holder, challengers, { expectBlocked = challengers.length, maxWaitMs = 2000 } = {}) {
  const checked = deferred();
  const release = deferred();
  const holderRun = attempt(holder.client, async (tx) => {
    await holder.work(tx);
    await tx.$executeRawUnsafe(`SET CONSTRAINTS ALL IMMEDIATE`);
    checked.resolve();
    await release.promise;
  });
  holderRun.then(() => checked.resolve()); // an early failure of the holder must not hang the test

  await checked.promise;
  const challengerRuns = challengers.map((challenger) =>
    attempt(challenger.client, async (tx) => {
      await challenger.work(tx);
      await tx.$executeRawUnsafe(`SET CONSTRAINTS ALL IMMEDIATE`);
    }),
  );
  let blocked = 0;
  for (let waited = 0; waited < maxWaitMs && blocked < expectBlocked; waited += 25) {
    blocked = await h.blockedBackends(challengers.map((challenger) => challenger.client));
    if (blocked < expectBlocked) await sleep(25);
  }
  release.resolve();
  const [holderResult, ...challengerResults] = await Promise.all([holderRun, ...challengerRuns]);
  return { holder: holderResult, challengers: challengerResults, blocked };
}

// One line per aborted transaction, for the test report: "SQLSTATE (Prisma code)".
const summary = (results) => results.map((r) => (r.ok ? "committed" : `aborted ${r.sqlstate}${r.prismaCode ? ` (${r.prismaCode})` : ""}`)).join(", ");

module.exports = { sleep, deferred, attempt, meeting, holdAndRace, describeFailure, summary };
