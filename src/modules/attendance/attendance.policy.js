const { attendance } = require("../../config/env");

// The two rules for a session that was left open (BIZ-1). Check-in, check-out and the cleanup job all
// use these same functions, so a session is closed with the same value whichever of them gets to it.
// The numbers come from ATTENDANCE_STALE_AFTER_HOURS / ATTENDANCE_AUTO_CLOSE_AFTER_HOURS (src/config/env.js).

// An open session is stale once it has been open for the configured time. A stale session no longer
// blocks a new check-in and is closed by the system instead of being stretched to "now".
const isStale = (checkInAt, now, policy = attendance) =>
  now.getTime() - checkInAt.getTime() >= policy.staleAfterMs;

// The oldest check-in that is still considered a normal open session at `now`.
const staleBefore = (now, policy = attendance) => new Date(now.getTime() - policy.staleAfterMs);

// What the system writes as check-out for a forgotten session: check-in + the configured working time,
// but never before the check-in and never after the moment the system closes it.
const autoCheckOutAt = (checkInAt, closedAt, policy = attendance) =>
  new Date(
    Math.max(checkInAt.getTime(), Math.min(checkInAt.getTime() + policy.autoCloseAfterMs, closedAt.getTime())),
  );

module.exports = { isStale, staleBefore, autoCheckOutAt };
