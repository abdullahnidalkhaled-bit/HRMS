const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// src/config/env.js reads ".env" from the working directory: work from an empty one, and give it what it requires.
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "hr-guard-")));
Object.assign(process.env, {
  NODE_ENV: "test",
  JWT_SECRET: "g".repeat(48),
  DATABASE_URL: "postgresql://nobody:nobody@127.0.0.1:1/none",
  RATE_LIMIT_STORE: "memory",
  RATE_LIMIT_IP_PER_MINUTE: "100000",
  RATE_LIMIT_USER_PER_MINUTE: "100000",
  LOGIN_IP_LIMIT: "100000",
  PASSWORD_SCRYPT_LOG2_N: "12",
});
const ROOT = path.resolve(__dirname, "..", "..");

// GUARD: every error response of the system comes from the error handler (src/middlewares/errorHandler.js), so that every one has the
// one body shape with the request id and sets res.locals.errorClass (the logs and the metrics depend on it). Code that writes its
// own `res.status(4xx).json(...)` brings the inconsistency back; this test fails the build when it appears.
//
// The ONLY allowed exceptions, each explained where it lives:
//   - the error handler itself;
//   - the readiness probe's 503 ({ status: ... }), a documented contract for load balancers (src/app.js).

const SUCCESS_STATUS = /^(200|201|202|204)$/;
const STATUS_CALL = /\b(?:res|response)\s*\.\s*(status|sendStatus)\s*\(\s*([^)]*?)\s*\)/g;

const isProbeContract = (source, endOfCall) => /^\s*\.json\(\s*\{\s*status\s*:\s*['"](?:shutting_down|database_unavailable)['"]\s*\}\s*\)/.test(source.slice(endOfCall));

// Comments may talk about res.status(400).json(...): only code counts.
const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");

// Returns the ad-hoc error responses found in one source file.
function findAdHocErrorResponses(rawSource, file) {
  if (file.replace(/\\/g, "/").endsWith("src/middlewares/errorHandler.js")) return [];
  const source = stripComments(rawSource);
  const found = [];
  for (const match of source.matchAll(STATUS_CALL)) {
    const [call, method, argument] = match;
    if (method === "status" && SUCCESS_STATUS.test(argument)) continue;
    if (method === "status" && isProbeContract(source, match.index + call.length)) continue;
    found.push(`${file}: res.${method}(${argument})`);
  }
  if (/\b(?:res|response)\s*\.\s*statusCode\s*=/.test(source)) found.push(`${file}: assigns res.statusCode`);
  if (/\b(?:res|response)\s*\.\s*writeHead\s*\(/.test(source)) found.push(`${file}: res.writeHead(...)`);
  if (/\berror\s*:\s*\{\s*code\s*:/.test(source)) found.push(`${file}: builds an { error: { code ... } } body by hand`);
  if (/\brateLimit\s*\(\s*\{/.test(source)) {
    // an express-rate-limit limiter must answer through the error handler: a `handler` built by tooManyRequests, no `message` option
    if (/(^|[^\w.])message\s*:/m.test(source)) found.push(`${file}: a rate limiter with a \`message\` option (its answer bypasses the error handler)`);
    if (!/tooManyRequests\(/.test(source)) found.push(`${file}: a rate limiter without handler: tooManyRequests(...)`);
  }
  return found;
}

function* sourceFiles(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(full);
    else if (entry.name.endsWith(".js")) yield full;
  }
}

describe("the guard itself detects what it is meant to detect", () => {
  const detect = (source, file = "src/modules/x/x.controller.js") => findAdHocErrorResponses(source, file);

  test("an ad-hoc error answer, in any spelling, is found", () => {
    for (const source of [
      `res.status(400).json({ message: "bad" });`,
      `return res.status(401).json({ error: { code: "UNAUTHENTICATED", message: "x" } });`,
      `res.status(500).send("boom")`,
      `response . status( 404 ) . end()`,
      `res.status(status).json(body)`,
      `res.sendStatus(403)`,
      `res.statusCode = 400`,
      `res.writeHead(400, {})`,
      `next(); const body = { error: { code: "X", message: "y" } };`,
    ]) {
      assert.ok(detect(source).length > 0, source);
    }
  });

  test("a comment that talks about an ad-hoc answer is not one, but code after a comment is still scanned", () => {
    assert.deepEqual(detect('// instead of res.status(429).json({ error: { code: "X" } })\n/* res.status(500).send("x") */\nnext(err);'), []);
    assert.ok(detect("next(); // fine\nres.status(400).json({});").length > 0);
  });

  test("success answers, redirects and the error handler itself are not findings", () => {
    for (const source of [`res.status(201).json(x)`, `res.status(204).send()`, `res.json({ ok: true })`, `res.redirect(308, url)`, `res.status(202).json({ message: "ok" })`]) {
      assert.deepEqual(detect(source), [], source);
    }
    assert.deepEqual(detect(`res.status(status).json({ error })`, "src/middlewares/errorHandler.js"), []);
  });

  test("the readiness probe's documented 503 is the only allowed exception, and only with its { status } contract", () => {
    assert.deepEqual(detect(`return res.status(503).json({ status: 'shutting_down' });`), []);
    assert.deepEqual(detect(`res.status(503).json({ status: 'database_unavailable' }); // x`), []);
    assert.ok(detect(`res.status(503).json({ status: 'whatever' })`).length > 0);
    assert.ok(detect(`res.status(503).json({ error: "down" })`).length > 0);
  });

  test("a rate limiter must answer through the error handler: a `message` option or a missing tooManyRequests handler is found", () => {
    assert.ok(detect(`const l = rateLimit({ windowMs: 1, limit: 1, message: { error: "x" } });`).length > 0);
    assert.ok(detect(`const l = rateLimit({ windowMs: 1, limit: 1 });`).length > 0);
    assert.deepEqual(detect(`const { tooManyRequests } = require("x");\nconst l = rateLimit({ windowMs: 1, limit: 1, handler: tooManyRequests("m") });`), []);
  });
});

describe("the application's source has no ad-hoc error response", () => {
  test("src/ contains none (the error handler and the readiness probe are the only exceptions)", () => {
    const findings = [];
    let files = 0;
    for (const file of sourceFiles(path.join(ROOT, "src"))) {
      files += 1;
      findings.push(...findAdHocErrorResponses(fs.readFileSync(file, "utf8"), path.relative(ROOT, file)));
    }
    assert.ok(files > 30, `the scan really walked the source tree (${files} files)`);
    assert.deepEqual(findings, [], "answer through next(new AppError(...)) instead: the error handler sets errorClass and the request id");
  });
});

describe("every route of the real app answers its errors in the standard shape (route walk)", () => {
  const app = require(path.join(ROOT, "src/app"));
  const request = require(path.join(ROOT, "node_modules", "supertest"))(app);
  const UUID = "3f8d9c1e-5b7a-4e2f-9a6b-1c2d3e4f5a6b";

  // The routes that exist, read from app.js (the mounts) and from the route files (the paths), as tests/integration/project-files does.
  function routes() {
    const found = [];
    const appSource = fs.readFileSync(path.join(ROOT, "src/app.js"), "utf8");
    for (const m of appSource.matchAll(/app\.use\(\s*['"](\/api\/[a-z-]+)['"],\s*require\(['"]\.\/modules\/([a-z-]+)\//g)) {
      const file = fs.readFileSync(path.join(ROOT, `src/modules/${m[2]}/${m[2]}.routes.js`), "utf8");
      for (const r of file.matchAll(/router\.(get|post|put|patch|delete)\(\s*["']([^"']*)["']/g)) {
        found.push({ method: r[1], path: (m[1] + (r[2] === "/" ? "" : r[2])).replace(/:[A-Za-z]+/g, UUID) });
      }
    }
    return found;
  }

  test("the walk really finds the API's routes", () => {
    const found = routes();
    assert.ok(found.length >= 20, `found ${found.length} routes`);
    for (const wanted of ["post /api/auth/login", "get /api/users", "patch /api/attendance/" + UUID]) {
      assert.ok(found.some((r) => `${r.method} ${r.path}` === wanted), wanted);
    }
  });

  const BODIES = [undefined, {}, { unexpected: true }];
  const TOKENS = [undefined, "garbage", "a.b.c"];

  test("with no/garbage credentials and empty/unknown bodies, every answer >= 400 is { error: { code, message, requestId } } with the id of the header", async () => {
    const seen = new Set();
    for (const { method, path: url } of routes()) {
      for (const token of TOKENS) {
        for (const body of BODIES) {
          let req = request[method](url);
          if (token) req = req.set("Authorization", `Bearer ${token}`);
          if (body !== undefined) req = req.send(body);
          const res = await req;
          assert.ok(res.status >= 400 && res.status < 500, `${method} ${url} answered ${res.status} (no database here: only 4xx can come out)`);
          const error = res.body?.error;
          assert.ok(error, `${method} ${url}: ${res.text.slice(0, 80)}`);
          assert.equal(typeof error.code, "string");
          assert.equal(typeof error.message, "string");
          assert.equal(error.requestId, res.headers["x-request-id"], `${method} ${url}: the id in the body is the one of the header`);
          assert.deepEqual(Object.keys(res.body), ["error"]);
          for (const key of Object.keys(error)) assert.ok(["code", "message", "details", "requestId"].includes(key), `${method} ${url}: unexpected key ${key}`);
          seen.add(error.code);
        }
      }
    }
    assert.ok(seen.has("UNAUTHENTICATED") && seen.has("VALIDATION_ERROR"), `the walk reached both authentication and validation errors (${[...seen]})`);
  });

  test("unknown routes and methods, malformed JSON and an oversized body are 4xx in the same shape", async () => {
    const standard = (res) => {
      assert.ok(res.status >= 400 && res.status < 500, `status ${res.status}`);
      assert.equal(res.body.error.requestId, res.headers["x-request-id"]);
      return res.body.error.code;
    };
    assert.equal(standard(await request.get("/api/does-not-exist")), "NOT_FOUND");
    assert.equal(standard(await request.delete("/nope")), "NOT_FOUND");
    assert.equal(standard(await request.post("/api/auth/login").set("Content-Type", "application/json").send('{"email": ')), "INVALID_JSON");
    assert.equal(standard(await request.post("/api/auth/login").send({ email: "a@b.co", password: "x".repeat(12_000) })), "PAYLOAD_TOO_LARGE");
  });
});
