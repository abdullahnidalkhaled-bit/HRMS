const assert = require("node:assert/strict");

// Every error response of the system is { error: { code, message, details?, requestId } } and its requestId is different
// in every response (it is the id of THAT request, also in the x-request-id header). When a test proves that two answers are
// "the same" (no account enumeration), they are the same apart from that id: this returns the body without it, after
// checking that it is there.
function withoutRequestId(body) {
  assert.equal(typeof body?.error?.requestId, "string", "an error body carries the request id");
  const { requestId, ...rest } = body.error;
  return { error: rest };
}

module.exports = { withoutRequestId };
