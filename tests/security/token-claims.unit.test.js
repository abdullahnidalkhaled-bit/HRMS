const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { b64, forge, claims, decode, nowSeconds, sign } = require("../support/jwt");
const { loadConfig } = require("../support/process");

// SEC-2: the claims, the signature and the key rotation of src/utils/token.js, without a database.
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "hr-token-")));
const SECRET = "current-secret-current-secret-current-secret";
const OLD_SECRET = "retired-secret-retired-secret-retired-secret";
const ISS = "hrms-unit";
const AUD = "hrms-api-unit";
Object.assign(process.env, {
  NODE_ENV: "test",
  JWT_SECRET: SECRET,
  JWT_PREVIOUS_SECRETS: ` ${OLD_SECRET} ,, `, // spaces and empty entries are ignored
  JWT_ISSUER: ISS,
  JWT_AUDIENCE: AUD,
  TOKEN_TTL_SECONDS: "600",
  DATABASE_URL: "postgresql://nobody:nobody@127.0.0.1:1/none_test",
});
const ROOT = path.resolve(__dirname, "..", "..");
const { createToken, verifyToken } = require(path.join(ROOT, "src/utils/token"));

const USER = { id: "3f8d9c1e-5b7a-4e2f-9a6b-1c2d3e4f5a6b", tokenVersion: 7 };
// a correct payload for THIS file's issuer and audience; `overrides` replaces a claim, `undefined` removes it
const payload = (overrides = {}) => claims(USER.id, 600, { tokenVersion: 7, iss: ISS, aud: AUD, ...overrides });
const make = (overrides, options) => forge(payload(overrides), { secret: SECRET, ...options });

describe("SEC-2 token creation", () => {
  test("carries sub, tv, iss, aud, iat and a numeric exp (TOKEN_TTL_SECONDS later)", () => {
    const claimsOfToken = decode(createToken(USER));
    assert.deepEqual(Object.keys(claimsOfToken).sort(), ["aud", "exp", "iat", "iss", "sub", "tv"]);
    assert.equal(claimsOfToken.sub, USER.id);
    assert.equal(claimsOfToken.tv, 7);
    assert.equal(claimsOfToken.iss, ISS);
    assert.equal(claimsOfToken.aud, AUD);
    assert.ok(Number.isInteger(claimsOfToken.exp) && Number.isInteger(claimsOfToken.iat));
    assert.equal(claimsOfToken.exp - claimsOfToken.iat, 600);
    assert.ok(Math.abs(claimsOfToken.iat - nowSeconds()) <= 2);
  });

  test("never contains anything but identifiers: no role, e-mail, name or password data", () => {
    const text = Buffer.from(createToken({ ...USER, role: "ADMIN", email: "a@b.c", name: "Eve", passwordHash: "secret" }).split(".")[1], "base64url").toString();
    for (const word of ["ADMIN", "a@b.c", "Eve", "secret", "role", "email"]) assert.ok(!text.includes(word), word);
  });

  test("is signed with the CURRENT secret only", () => {
    const [header, body, signature] = createToken(USER).split(".");
    assert.equal(signature, sign(`${header}.${body}`, SECRET));
    assert.notEqual(signature, sign(`${header}.${body}`, OLD_SECRET));
  });

  test("the header is exactly the fixed HS256 header", () => {
    assert.deepEqual(JSON.parse(Buffer.from(createToken(USER).split(".")[0], "base64url").toString()), { alg: "HS256", typ: "JWT" });
  });

  test("a created token verifies and returns its claims", () => {
    const verified = verifyToken(createToken(USER));
    assert.equal(verified.sub, USER.id);
    assert.equal(verified.tv, 7);
  });
});

describe("SEC-2 exp is mandatory and numeric", () => {
  test("a correct token is accepted (the fixture itself is valid)", () => {
    assert.equal(verifyToken(make()).sub, USER.id);
  });

  const noExp = {
    "missing exp": undefined,
    "exp = null": null,
    "exp as text": "never",
    "exp as numeric text": String(nowSeconds() + 600),
    "exp = true": true,
    "exp = []": [],
    "exp = {}": {},
    "exp with a fraction": nowSeconds() + 600.5,
    "exp = 0": 0,
    "exp negative": -1,
    "exp in the past": nowSeconds() - 10,
    "exp = now": nowSeconds(),
  };
  for (const [label, exp] of Object.entries(noExp)) {
    test(`${label} is refused`, () => {
      assert.equal(verifyToken(make({ exp })), null);
    });
  }

  test("values JSON cannot carry (NaN, Infinity) become null and are refused", () => {
    // hand-written JSON: JSON.stringify would turn these into null, an attacker is not that polite
    for (const raw of ["NaN", "Infinity", "-Infinity", "1e999"]) {
      const body = `{"sub":"${USER.id}","tv":7,"iss":"${ISS}","aud":"${AUD}","iat":${nowSeconds()},"exp":${raw}}`;
      const data = `${b64({ alg: "HS256", typ: "JWT" })}.${b64(body)}`;
      assert.equal(verifyToken(`${data}.${sign(data, SECRET)}`), null, raw);
    }
  });

  test("a token expires exactly when exp passes (one second left is valid, none left is not)", () => {
    assert.ok(verifyToken(make({ exp: nowSeconds() + 2 })));
    assert.equal(verifyToken(make({ exp: nowSeconds() })), null);
  });
});

describe("SEC-2 the other claims", () => {
  const cases = {
    "tv missing": { tv: undefined },
    "tv as text": { tv: "7" },
    "tv null": { tv: null },
    "tv negative": { tv: -1 },
    "tv with a fraction": { tv: 1.5 },
    "tv an array": { tv: [7] },
    "iss missing": { iss: undefined },
    "iss of another environment": { iss: "hrms-production" },
    "iss with different case": { iss: ISS.toUpperCase() },
    "iss an array": { iss: [ISS] },
    "aud missing": { aud: undefined },
    "aud of another environment": { aud: "hrms-api-other" },
    "aud as an array containing the right one": { aud: [AUD] },
    "sub missing": { sub: undefined },
    "sub a number": { sub: 12345 },
    "sub empty": { sub: "" },
    "sub an object": { sub: { id: USER.id } },
    "iat missing": { iat: undefined },
    "iat as text": { iat: "now" },
    "iat with a fraction": { iat: nowSeconds() + 0.5 },
    "iat far in the future": { iat: nowSeconds() + 3600 },
  };
  for (const [label, overrides] of Object.entries(cases)) {
    test(`${label} is refused`, () => {
      assert.equal(verifyToken(make(overrides)), null);
    });
  }

  test("a small clock difference (iat 30 s ahead) is tolerated", () => {
    assert.ok(verifyToken(make({ iat: nowSeconds() + 30 })));
  });

  test("an unknown extra claim does not matter, a payload that is not an object does", () => {
    assert.ok(verifyToken(make({ role: "ADMIN" })), "extra claims are ignored (the role always comes from the database)");
    for (const body of ["null", "[]", "42", '"text"', "true"]) {
      const data = `${b64({ alg: "HS256", typ: "JWT" })}.${b64(body)}`;
      assert.equal(verifyToken(`${data}.${sign(data, SECRET)}`), null, body);
    }
  });
});

describe("SEC-2 header and signature", () => {
  const headers = {
    "alg none": { alg: "none", typ: "JWT" },
    "alg HS512": { alg: "HS512", typ: "JWT" },
    "alg HS384": { alg: "HS384", typ: "JWT" },
    "alg lower case": { alg: "hs256", typ: "JWT" },
    "alg RS256 (key confusion)": { alg: "RS256", typ: "JWT" },
    "typ missing": { alg: "HS256" },
    "typ different": { alg: "HS256", typ: "JWS" },
    "extra header (kid)": { alg: "HS256", typ: "JWT", kid: "x" },
    "extra header (jku)": { alg: "HS256", typ: "JWT", jku: "https://evil.example/keys" },
    "keys in another order": { typ: "JWT", alg: "HS256" },
  };
  for (const [label, header] of Object.entries(headers)) {
    test(`${label} is refused, even with a valid signature over it`, () => {
      assert.equal(verifyToken(forge(payload(), { secret: SECRET, header })), null);
    });
  }

  test("alg none with an empty signature is refused", () => {
    const data = `${b64({ alg: "none", typ: "JWT" })}.${b64(payload())}`;
    assert.equal(verifyToken(`${data}.`), null);
    assert.equal(verifyToken(data), null);
  });

  test("a token signed with HMAC-SHA512 or HMAC-SHA384 is refused", () => {
    assert.equal(verifyToken(make({}, { algorithm: "sha512" })), null);
    assert.equal(verifyToken(make({}, { algorithm: "sha384" })), null);
  });

  test("a token signed with an unknown secret is refused", () => {
    assert.equal(verifyToken(forge(payload(), { secret: "x".repeat(48) })), null);
    assert.equal(verifyToken(forge(payload(), { secret: "" })), null);
  });

  test("changing any part of a valid token breaks it (payload, signature, truncation, extra bytes)", () => {
    const [header, body, signature] = createToken(USER).split(".");
    const forgedBody = b64({ ...JSON.parse(Buffer.from(body, "base64url").toString()), tv: 8 });
    assert.equal(verifyToken(`${header}.${forgedBody}.${signature}`), null, "payload changed, old signature");
    assert.equal(verifyToken(`${header}.${body}.${signature.slice(0, -1)}`), null, "signature truncated");
    assert.equal(verifyToken(`${header}.${body}.${signature}A`), null, "signature extended");
    assert.equal(verifyToken(`${header}.${body}.`), null, "signature removed");
    assert.equal(verifyToken(`${header}.${body}.${"A".repeat(signature.length)}`), null, "signature replaced");
    assert.equal(verifyToken(`${header}.${body}.${signature}.extra`), null, "a fourth segment");
    assert.equal(verifyToken(`${header}.${body}`), null, "two segments");
    assert.equal(verifyToken(`${body}.${signature}`), null, "no header");
  });

  test("things that are not tokens are refused without throwing", () => {
    for (const junk of [undefined, null, 0, 42, true, {}, [], "", ".", "..", "a.b.c", "Bearer x", "x".repeat(100_000), `${"a.".repeat(5000)}a`, "\u0000.\u0000.\u0000"]) {
      assert.equal(verifyToken(junk), null, String(junk).slice(0, 30));
    }
  });
});

describe("SEC-2 key rotation (JWT_PREVIOUS_SECRETS)", () => {
  test("a token signed with the retired secret is still accepted until it expires", () => {
    assert.equal(verifyToken(forge(payload(), { secret: OLD_SECRET })).sub, USER.id);
  });

  test("a retired secret does not bypass the other checks (expired, wrong audience...)", () => {
    assert.equal(verifyToken(forge(payload({ exp: nowSeconds() - 5 }), { secret: OLD_SECRET })), null);
    assert.equal(verifyToken(forge(payload({ aud: "someone-else" }), { secret: OLD_SECRET })), null);
    assert.equal(verifyToken(forge(payload({ exp: undefined }), { secret: OLD_SECRET })), null);
  });

  test("a secret that is in neither list is refused, even if it is a prefix or variant of a real one", () => {
    for (const secret of [SECRET.slice(0, -1), `${SECRET}x`, OLD_SECRET.toUpperCase(), ` ${OLD_SECRET}`]) {
      assert.equal(verifyToken(forge(payload(), { secret })), null, JSON.stringify(secret));
    }
  });

  test("a token made after the rotation verifies with the new secret, and it was NOT made with the old one", () => {
    const token = createToken(USER);
    assert.ok(verifyToken(token));
    const [header, body, signature] = token.split(".");
    assert.notEqual(signature, sign(`${header}.${body}`, OLD_SECRET));
  });

  test("when the retired secret is removed from the configuration its tokens stop working", () => {
    const code = `
      const { verifyToken } = require(${JSON.stringify(path.join(ROOT, "src/utils/token"))});
      const crypto = require("crypto");
      const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
      const now = Math.floor(Date.now() / 1000);
      const data = b64({ alg: "HS256", typ: "JWT" }) + "." + b64({ sub: "u", tv: 0, iss: "hrms", aud: "hrms-api", iat: now, exp: now + 600 });
      const make = (secret) => data + "." + crypto.createHmac("sha256", secret).update(data).digest("base64url");
      console.log("RESULT " + JSON.stringify({ old: !!verifyToken(make(${JSON.stringify(OLD_SECRET)})), current: !!verifyToken(make(${JSON.stringify(SECRET)})) }));`;
    const run = (previous) => {
      const { spawnSync } = require("node:child_process");
      const res = spawnSync(process.execPath, ["-e", code], {
        cwd: os.tmpdir(),
        env: { ...process.env, NODE_ENV: "test", JWT_SECRET: SECRET, JWT_PREVIOUS_SECRETS: previous, JWT_ISSUER: "", JWT_AUDIENCE: "" },
        encoding: "utf8",
      });
      assert.equal(res.status, 0, res.stderr);
      return JSON.parse(res.stdout.split("\n").find((l) => l.startsWith("RESULT ")).slice(7));
    };
    assert.deepEqual(run(OLD_SECRET), { old: true, current: true }, "during the rotation");
    assert.deepEqual(run(""), { old: false, current: true }, "after the old secret was removed");
  });
});

describe("SEC-2 token configuration", () => {
  test("JWT_ISSUER and JWT_AUDIENCE default to hrms / hrms-api outside production", () => {
    const { ok, config } = loadConfig({ JWT_ISSUER: "", JWT_AUDIENCE: "" }); // the test child sets its own values by default
    assert.ok(ok);
    assert.equal(config.jwt.issuer, "hrms");
    assert.equal(config.jwt.audience, "hrms-api");
    assert.deepEqual(config.jwt.previousSecrets, []);
  });

  test("production refuses to start without an explicit issuer and audience", () => {
    const production = { NODE_ENV: "production", PUBLIC_HOST: "hr.example.com", RATE_LIMIT_STORE: "memory" };
    const noIssuer = loadConfig({ ...production, JWT_AUDIENCE: "hrms-api-prod", JWT_ISSUER: "" });
    assert.equal(noIssuer.ok, false);
    assert.match(noIssuer.stderr, /JWT_ISSUER is required when NODE_ENV=production/);
    const noAudience = loadConfig({ ...production, JWT_ISSUER: "hrms-prod", JWT_AUDIENCE: "" });
    assert.equal(noAudience.ok, false);
    assert.match(noAudience.stderr, /JWT_AUDIENCE is required when NODE_ENV=production/);
    const both = loadConfig({ ...production, JWT_ISSUER: "hrms-prod", JWT_AUDIENCE: "hrms-api-prod" });
    assert.ok(both.ok, both.stderr);
  });

  test("a retired secret that is too short, or equal to the current one, stops the start", () => {
    const short = loadConfig({ JWT_PREVIOUS_SECRETS: "short" });
    assert.equal(short.ok, false);
    assert.match(short.stderr, /at least 32 characters/);
    const same = loadConfig({ JWT_PREVIOUS_SECRETS: "t".repeat(48) }); // JWT_SECRET of the child is 48 x "t"
    assert.equal(same.ok, false);
    assert.match(same.stderr, /must not repeat the current JWT_SECRET/);
  });

  test("several retired secrets are accepted (comma separated)", () => {
    const { ok, config } = loadConfig({ JWT_PREVIOUS_SECRETS: `${"a".repeat(40)}, ${"b".repeat(40)}` });
    assert.ok(ok);
    assert.equal(config.jwt.previousSecrets.length, 2);
  });

  test("the secrets are not what an attacker could guess from the code: random bytes make unrelated tokens", () => {
    const stranger = crypto.randomBytes(32).toString("hex");
    assert.equal(verifyToken(forge(payload(), { secret: stranger })), null);
  });
});
