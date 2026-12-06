// Builds tokens the way the application does (HS256, base64url), so the tests can also build BROKEN ones:
// expired, re-signed, tampered, with a different algorithm or with invalid claims.
const crypto = require("node:crypto");

const b64 = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
const sign = (data, secret, algorithm = "sha256") => crypto.createHmac(algorithm, secret).update(data).digest("base64url");

const nowSeconds = () => Math.floor(Date.now() / 1000);

// forge(payload, { secret, header, algorithm, signature }): the signature is computed unless one is given.
function forge(payload, { secret, header = { alg: "HS256", typ: "JWT" }, algorithm = "sha256", signature } = {}) {
  const data = `${b64(header)}.${b64(payload)}`;
  return `${data}.${signature ?? sign(data, secret, algorithm)}`;
}

// Issuer and audience of the test environment (the development defaults of src/config/env.js).
const ISSUER = "hrms";
const AUDIENCE = "hrms-api";

// A correct payload for `sub`, valid for `ttlSeconds` (negative = already expired). `tokenVersion` must match the
// user's tokenVersion in the database; `overrides` replaces or (with undefined) removes a claim.
const claims = (sub, ttlSeconds = 3600, { tokenVersion = 0, ...overrides } = {}) => ({
  sub,
  tv: tokenVersion,
  iss: ISSUER,
  aud: AUDIENCE,
  iat: nowSeconds() - 5,
  exp: nowSeconds() + ttlSeconds,
  ...overrides,
});

const decode = (token) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());

module.exports = { b64, sign, forge, claims, decode, nowSeconds, ISSUER, AUDIENCE };
