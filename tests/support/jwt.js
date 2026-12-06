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

// A correct payload for `sub`, valid for `ttlSeconds` (negative = already expired).
const claims = (sub, ttlSeconds = 3600) => ({ sub, iat: nowSeconds() - 5, exp: nowSeconds() + ttlSeconds });

const decode = (token) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());

module.exports = { b64, sign, forge, claims, decode, nowSeconds };
