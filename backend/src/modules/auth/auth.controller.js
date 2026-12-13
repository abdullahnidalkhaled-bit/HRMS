const asyncHandler = require("../../utils/asyncHandler");
const authService = require("./auth.service");

const login = asyncHandler(async (req, res) => {
  const { email, password } = req.body;
  const session = await authService.login(email, password);
  await req.loginThrottle?.succeeded(); // clear the failure counters before the response goes out
  res.json(session);
});

// The fields of before, plus the state of the caller's Organization and the optional modules available to it (auth.service.js, describeSession). The Organization's
// id is known to the server, and not part of this answer.
const me = asyncHandler(async (req, res) => {
  res.json({ user: await authService.describeSession(req.user) });
});

const logout = asyncHandler(async (req, res) => {
  await authService.logout(req.user.id);
  res.status(204).send();
});

// The same answer whether or not the address belongs to an account (no account enumeration).
const forgotPassword = asyncHandler(async (req, res) => {
  await authService.requestPasswordReset(req.body.email);
  res.status(202).json({ message: "If the e-mail address belongs to an account, a reset link has been sent." });
});

const resetPassword = asyncHandler(async (req, res) => {
  await authService.resetPassword(req.body.token, req.body.password);
  res.json({ message: "Your password was changed. Log in with the new password." });
});

module.exports = { login, me, logout, forgotPassword, resetPassword };
