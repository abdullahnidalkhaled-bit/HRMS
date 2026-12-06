const { passwordReset } = require("../config/env");
const { logger } = require("../config/logger");

// The boundary to whatever sends e-mail. The project has no mail provider yet, so the application only talks to
// this one function, and what happens behind it is a deployment decision:
//
//   MAIL_TRANSPORT=none      (default) nothing is sent; a warning without any secret is logged. Password reset
//                            then works only if an operator hands the link over, which is the safe default.
//   MAIL_TRANSPORT=console   development only (refused in production): the whole message, link included, is logged.
//
// To connect a real provider, call setTransport(async ({ to, subject, text }) => { ... }) once at startup
// (see README, "Password reset"). A reset token is NEVER returned by the API and never logged by this module
// unless the development-only console transport is chosen.
function defaultTransport(kind) {
  if (kind === "console") {
    return async ({ to, subject, text }) => logger.info({ to, subject, text }, "DEVELOPMENT MAIL (MAIL_TRANSPORT=console)");
  }
  return async ({ subject }) => logger.warn({ subject }, "mail not sent: no mail provider is configured (MAIL_TRANSPORT=none)");
}

let transport = defaultTransport(passwordReset.mailTransport);

const setTransport = (fn) => {
  transport = fn;
};
const resetTransport = () => {
  transport = defaultTransport(passwordReset.mailTransport);
};

function resetLink(token) {
  const base = passwordReset.baseUrl;
  if (!base) return null;
  return `${base}${base.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`;
}

async function sendPasswordReset({ to, name, token }) {
  const link = resetLink(token);
  const text = [
    `Hello ${name},`,
    "",
    "A password reset was requested for your HR account.",
    link ? `Open this link to choose a new password: ${link}` : `Your reset code: ${token}`,
    "",
    `It is valid for ${passwordReset.ttlMinutes} minutes and can be used once.`,
    "If you did not ask for it, ignore this message: your password has not changed.",
  ].join("\n");
  await transport({ to, subject: "Reset your HR password", text });
}

module.exports = { sendPasswordReset, setTransport, resetTransport };
