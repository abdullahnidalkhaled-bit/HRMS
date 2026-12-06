// Scheduled housekeeping: closes attendance sessions that were left open for too long (BIZ-1).
//
//   node src/jobs/closeStaleAttendance.js        (or: npm run attendance:close-stale)
//
// Run it from ONE scheduler (cron, a systemd timer, a Kubernetes CronJob), e.g. every 15 minutes. It is
// safe to run twice, or while employees check in: every update is conditional and an advisory lock lets
// a single run work at a time. It needs the same environment as the app (DATABASE_URL, ...).
// Exit code 0 = done (or another run was busy), 1 = failed.
const prisma = require("../config/db");
const { closeStaleSessions } = require("../modules/attendance/attendance.service");
const { describeError } = require("../utils/safeError");

async function main() {
  const startedAt = performance.now(); // a monotonic clock: how long the run took, not what time it is
  const result = await closeStaleSessions();
  console.log(JSON.stringify({ job: "close-stale-attendance", ...result, ms: Math.round(performance.now() - startedAt) }));
  if (!result.locked) console.log("another run is in progress, nothing to do");
}

main()
  .catch((err) => {
    console.error(JSON.stringify({ job: "close-stale-attendance", failed: true, error: describeError(err) })); // type, code and stack frames: never the message of a database error
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
