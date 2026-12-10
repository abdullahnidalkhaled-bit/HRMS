const { Prisma } = require("@prisma/client");
const { attendance: policy } = require("../../config/env");

// THE FORGOTTEN-CHECK-OUT RULES (BIZ-1), as SQL, in one place: the check-in, the check-out and the cleanup job all use these two fragments, so they cannot disagree. The numbers
// come from the configuration (milliseconds; the defaults are 16 h and 8 h, which are the approved policy):
//   stale    a session that has been open AT LEAST staleAfter (inclusive) no longer blocks a new check-in and is closed by the system, never stretched to "now"
//   closing  check-in + autoCloseAfter - but never before the check-in, and never after the moment of closing
// Both are written "as of" a database timestamp, so the operations pass their transaction's clock and a test can pass any instant and pin the boundary exactly.
// They name the column "checkInAt" unqualified: use them where one "Attendance" row is in scope.
const isStaleAt = (asOf) => Prisma.sql`"checkInAt" <= ${asOf} - (${policy.staleAfterMs}::double precision * interval '1 millisecond')`;
const autoCheckOutAt = (asOf) =>
  Prisma.sql`GREATEST("checkInAt", LEAST("checkInAt" + (${policy.autoCloseAfterMs}::double precision * interval '1 millisecond'), ${asOf}))`;

module.exports = { isStaleAt, autoCheckOutAt, policy };
