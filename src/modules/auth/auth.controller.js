const asyncHandler = require("../../utils/asyncHandler");
const authService = require("./auth.service");

const login = asyncHandler(async (req, res) => {
  const { email, password } = req.body;
  const session = await authService.login(email, password);
  await req.loginThrottle?.succeeded(); // clear the failure counters before the response goes out
  res.json(session);
});

const me = (req, res) => res.json({ user: req.user });

module.exports = { login, me };
