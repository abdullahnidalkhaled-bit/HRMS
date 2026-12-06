const express = require("express");
const { z } = require("zod");
const validate = require("../../middlewares/validate");
const authenticate = require("../../middlewares/authenticate");
const { userLimiter } = require("../../middlewares/rateLimit");
const { createLoginRateLimit } = require("../../middlewares/loginRateLimit");
const { jwtSecret } = require("../../config/env");
const { kv, config } = require("../../config/rateLimit");
const controller = require("./auth.controller");

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(1).max(128),
});

// Order matters: the email must be validated (and normalized) before it is used as a rate limit key.
function createAuthRouter(
  protect = createLoginRateLimit({ kv, config: config.login, secret: jwtSecret }),
) {
  const router = express.Router();

  router.post(
    "/login",
    protect.ipLimiter,
    validate(loginSchema),
    protect.failureLimiter,
    protect.accountThrottle,
    controller.login,
  );
  router.get("/me", authenticate, userLimiter, controller.me);

  return router;
}

module.exports = createAuthRouter();
module.exports.createAuthRouter = createAuthRouter; // tests build routers with their own store and limits
