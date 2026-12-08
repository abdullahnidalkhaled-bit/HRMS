const crypto = require("crypto");
const { jwtSecret, tokenTtlSeconds, jwt: jwtConfig } = require("../config/env");

const b64url = (input) => Buffer.from(input).toString("base64url");
const sign = (data, secret) => crypto.createHmac("sha256", secret).update(data).digest("base64url");

const HEADER = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));

// Claims:  sub = user id, tv = the user's token version (see authenticate.js: changing it revokes every token
// issued before), iss / aud = this environment, iat / exp = issued at / expires at (seconds).
function createToken(user) {
  const now = Math.floor(Date.now() / 1000);
  const payload = b64url(
    JSON.stringify({
      sub: user.id,
      tv: user.tokenVersion,
      iss: jwtConfig.issuer,
      aud: jwtConfig.audience,
      iat: now,
      exp: now + tokenTtlSeconds,
    }),
  );
  const data = `${HEADER}.${payload}`;
  return `${data}.${sign(data, jwtSecret)}`;
}

// Signature check against the current secret and the retired ones (JWT_PREVIOUS_SECRETS, verify only). Every
// candidate is compared in constant time and none is skipped, so timing does not tell which key matched.
function signatureMatches(data, received) {
  let matched = false;
  for (const secret of [jwtSecret, ...jwtConfig.previousSecrets]) {
    const expected = Buffer.from(sign(data, secret));
    if (expected.length === received.length && crypto.timingSafeEqual(expected, received)) matched = true;
  }
  return matched;
}

const isInteger = (value) => typeof value === "number" && Number.isInteger(value);

// Returns the payload, or null when the token is invalid or expired.
function verifyToken(token) {
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 3) return null;

  const [header, payload, signature] = parts;
  if (header !== HEADER) return null; // only our own HS256 header is accepted
  if (!signatureMatches(`${header}.${payload}`, Buffer.from(signature))) return null;

  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (data === null || typeof data !== "object") return null;

    const now = Math.floor(Date.now() / 1000);
    if (typeof data.sub !== "string" || data.sub === "") return null;
    if (!isInteger(data.tv) || data.tv < 0) return null;
    if (data.iss !== jwtConfig.issuer || data.aud !== jwtConfig.audience) return null;
    if (!isInteger(data.exp) || data.exp <= now) return null; // a token WITHOUT a numeric expiry is never valid
    if (!isInteger(data.iat) || data.iat > now + 60) return null;
    return data;
  } catch {
    return null;
  }
}

module.exports = { createToken, verifyToken };
