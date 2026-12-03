require("dotenv").config();

const {
  JWT_SECRET,
  PORT,
  TOKEN_TTL_SECONDS,
  NODE_ENV,
  PUBLIC_HOST,
  CORS_ORIGINS,
  HEADER_TIMEOUT,
  REQUEST_TIMEOUT,
} = process.env;

if (!JWT_SECRET || JWT_SECRET.length < 32) {
  throw new Error("JWT_SECRET is required and must be at least 32 characters");
}

const isProduction = NODE_ENV === "production";

// Needed to build the HTTPS redirect target safely (never trust the Host header for it).
if (isProduction && !PUBLIC_HOST) {
  throw new Error("PUBLIC_HOST is required when NODE_ENV=production");
}

module.exports = {
  port: Number(PORT) || 3000,
  jwtSecret: JWT_SECRET,
  tokenTtlSeconds: Number(TOKEN_TTL_SECONDS) || 3600,
  isProduction,
  HEADER_TIMEOUT,
  REQUEST_TIMEOUT,
  publicHost: PUBLIC_HOST,
  corsOrigins: (CORS_ORIGINS || "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean),
};
