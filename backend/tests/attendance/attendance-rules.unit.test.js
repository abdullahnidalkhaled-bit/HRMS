// THE ATTENDANCE RULES THAT NEED NO DATABASE, pinned one by one: the request schemas (attendance.schemas.js), the forgotten-session policy (attendance.rules.js and the two numbers
// it is built from, src/config/env.js), the default of the accidental-check-out threshold (EXACTLY 10 seconds, range 1 to 60: asserted from the two schema files that define it),
// what a check-out answers to whom (presentCheckOut + the policy's voidedAttendanceVisibility, interpretation I2), the mapping of a thrown error to the answer the client sees
// (toAppError: the exclusion violation 23P01 -> 409 CONFLICT, deadlock / serialization failure -> 409 retryable, lock timeout -> 503) and the error codes the service
// really contains. NOTHING here connects to a database: the Prisma client of the service is built for an address that nobody listens on and is never asked a question.
// The rules that only PostgreSQL can enforce (the clock, the partial indexes, the exclusion constraint, the triggers) are proved by the integration tests next to this file.
const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");

// Before anything of the application is loaded: the environment it reads is OURS (a developer's own .env, or numbers of the attendance policy, must never leak into a unit test).
// dotenv and @prisma/client only fill in variables that are not set yet, and a variable set to "" counts as set - which is how "use the default of the code" is spelled.
const BACKEND = path.resolve(__dirname, "..", "..");
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "hr-unit-"));
const JWT_SECRET = "unit-test-secret-unit-test-secret-0123456789";
const NO_DATABASE = "postgresql://nobody:nothing@127.0.0.1:1/nowhere";
process.chdir(SANDBOX); // no ".env" in here
process.on("exit", () => {
  try {
    process.chdir(BACKEND); // a directory that is the working directory of the process cannot be removed (Windows)
    fs.rmSync(SANDBOX, { recursive: true, force: true });
  } catch {
    // a temporary directory that stays behind harms nobody
  }
});
Object.assign(process.env, {
  NODE_ENV: "test",
  JWT_SECRET,
  DATABASE_URL: NO_DATABASE,
  LOG_LEVEL: "silent",
  ATTENDANCE_STALE_AFTER_HOURS: "",
  ATTENDANCE_AUTO_CLOSE_AFTER_HOURS: "",
});

const { Prisma } = require("@prisma/client");
const AppError = require(path.join(BACKEND, "src", "utils", "AppError"));
const permissions = require(path.join(BACKEND, "src", "utils", "permissions"));
const { toAppError } = require(path.join(BACKEND, "src", "utils", "toAppError"));
const schemas = require(path.join(BACKEND, "src", "modules", "attendance", "attendance.schemas"));
const rules = require(path.join(BACKEND, "src", "modules", "attendance", "attendance.rules"));
const service = require(path.join(BACKEND, "src", "modules", "attendance", "attendance.service"));

const HOUR = 60 * 60 * 1000;
const read = (...parts) => fs.readFileSync(path.join(BACKEND, ...parts), "utf8");
const UUID = "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e";

// The paths of the issues of a failed parse, as "a.b" strings (what the 400 answer's details carry).
const issuePaths = (result) => result.error.issues.map((issue) => issue.path.join("."));

describe("attendance request schemas", () => {
  describe("idParams (the :id of a correction)", () => {
    test("a UUID passes, anything else does not", () => {
      assert.equal(schemas.idParams.safeParse({ id: UUID }).success, true);
      assert.equal(schemas.idParams.safeParse({ id: UUID.toUpperCase() }).success, true, "the case of a UUID is not part of it");
      for (const id of ["", "abc", "123", UUID.slice(1), `${UUID}0`, UUID.replace(/-/g, ""), `${UUID} `, "00000000-0000-0000-0000-00000000000g", null, undefined, 7, {}, [UUID]]) {
        assert.equal(schemas.idParams.safeParse({ id }).success, false, JSON.stringify(id));
      }
      assert.equal(schemas.idParams.safeParse({}).success, false, "no id at all");
    });
  });

  describe("correctAttendanceSchema (PATCH /api/attendance/:id)", () => {
    const parse = (body) => schemas.correctAttendanceSchema.safeParse(body);
    const good = { checkOutAt: "2026-12-10T17:30:00Z", reason: "The employee left at five" };

    test("a valid body: checkOutAt becomes a Date at the instant it names, the reason is trimmed, nothing else is kept", () => {
      const result = parse({ checkOutAt: "2026-12-10T17:30:00Z", reason: "  The employee left at five  " });
      assert.equal(result.success, true, JSON.stringify(result.error?.issues));
      assert.deepEqual(Object.keys(result.data).sort(), ["checkOutAt", "reason"]);
      assert.ok(result.data.checkOutAt instanceof Date);
      assert.equal(result.data.checkOutAt.toISOString(), "2026-12-10T17:30:00.000Z");
      assert.equal(result.data.reason, "The employee left at five");
    });

    test("an offset moves the instant, it is never ignored or guessed: +03:00 is three hours EARLIER in UTC, -05:30 is five and a half hours LATER", () => {
      assert.equal(parse({ ...good, checkOutAt: "2026-12-10T10:00:00+03:00" }).data.checkOutAt.toISOString(), "2026-12-10T07:00:00.000Z");
      assert.equal(parse({ ...good, checkOutAt: "2026-12-10T10:00:00-05:30" }).data.checkOutAt.toISOString(), "2026-12-10T15:30:00.000Z");
      assert.equal(parse({ ...good, checkOutAt: "2026-12-10T23:30:00-02:00" }).data.checkOutAt.toISOString(), "2026-12-11T01:30:00.000Z", "across midnight");
      assert.equal(parse({ ...good, checkOutAt: "2026-12-10T17:30:00.123Z" }).data.checkOutAt.toISOString(), "2026-12-10T17:30:00.123Z", "milliseconds are kept");
    });

    test("the reason: 3 to 500 characters AFTER trimming (2 and 501 are refused, so is a blank one, and the spaces around a long one do not count)", () => {
      for (const reason of ["abc", "x".repeat(500), `   ${"y".repeat(500)}   `, "  abc  ", "ثلاثة"]) assert.equal(parse({ ...good, reason }).success, true, JSON.stringify(reason).slice(0, 40));
      for (const reason of ["", "a", "ab", "  ab  ", "     ", "\t\n ", "x".repeat(501), `${"z".repeat(501)}   `]) {
        const result = parse({ ...good, reason });
        assert.equal(result.success, false, JSON.stringify(reason).slice(0, 40));
        assert.deepEqual(issuePaths(result), ["reason"]);
      }
    });

    test("the reason must be a string, and must be there", () => {
      for (const reason of [undefined, null, 123456, true, {}, ["abc"]]) assert.equal(parse({ checkOutAt: good.checkOutAt, reason }).success, false, JSON.stringify(reason));
      assert.deepEqual(issuePaths(parse({ checkOutAt: good.checkOutAt })), ["reason"]);
    });

    test("the check-out must be an ISO 8601 instant WITH an offset: no zone, a date alone, another notation, an impossible date or time, a non-string - all refused", () => {
      for (const checkOutAt of [
        undefined,
        null,
        "",
        "yesterday",
        "now",
        "2026-12-10",
        "2026-12-10T17:30:00", // no offset: which zone?
        "17:30:00Z", // a time of day without a date
        "2026-12-10 17:30:00Z", // a space instead of T
        "10/12/2026 17:30",
        "2026-13-10T17:30:00Z", // month 13
        "2026-02-30T17:30:00Z", // no 30th of February
        "2026-12-32T17:30:00Z",
        "2026-12-10T24:30:00Z",
        "2026-12-10T17:60:00Z",
        "2026-12-10T17:30:61Z",
        "2026-12-10T17:30:00+25:00", // no such offset
        1765387800000, // epoch milliseconds
        1765387800, // epoch seconds
        true,
        {},
        [],
        new Date("2026-12-10T17:30:00Z"), // a Date object is not what JSON delivers
      ]) {
        const result = parse({ ...good, checkOutAt });
        assert.equal(result.success, false, String(JSON.stringify(checkOutAt)));
        assert.deepEqual(issuePaths(result), ["checkOutAt"], String(JSON.stringify(checkOutAt)));
      }
      assert.deepEqual(issuePaths(parse({ reason: good.reason })), ["checkOutAt"], "missing");
    });

    test("it is STRICT: every field that is not checkOutAt or reason is refused by name - whose session, which day, which unit, which zone, the closing flags, the voiding", () => {
      for (const extra of ["userId", "organizationId", "orgUnitId", "workDate", "checkInAt", "timeZoneSnapshot", "autoClosed", "correctedAt", "voidedAt", "voidReason", "id", "legacyMultiSessionExempt", "role"]) {
        const result = parse({ ...good, [extra]: extra === "autoClosed" ? true : "x" });
        assert.equal(result.success, false, extra);
        assert.equal(result.error.issues[0].code, "unrecognized_keys", extra);
        assert.deepEqual(result.error.issues[0].keys, [extra], extra);
      }
    });

    test("a body that is not an object is refused: nothing, null, a string, a number, a list", () => {
      for (const body of [undefined, null, "checkOutAt", 7, true, []]) assert.equal(parse(body).success, false, JSON.stringify(body));
      assert.equal(parse({}).success, false);
      assert.deepEqual(issuePaths(parse({})).sort(), ["checkOutAt", "reason"]);
    });
  });

  describe("listAttendanceQuerySchema (GET /api/attendance and /me)", () => {
    const parse = (query) => schemas.listAttendanceQuerySchema.safeParse(query);

    test("no parameter at all: page 1, 20 per page, nothing else decided (includeVoided stays undefined: the caller's policy decides)", () => {
      const result = parse({});
      assert.equal(result.success, true);
      assert.deepEqual(result.data, { page: 1, limit: 20 });
      assert.equal(result.data.includeVoided, undefined);
    });

    test("page and limit are read from text, as an integer: page >= 1, 1 <= limit <= 100", () => {
      assert.deepEqual([parse({ page: "3", limit: "50" }).data.page, parse({ page: "3", limit: "50" }).data.limit], [3, 50]);
      assert.equal(parse({ limit: "100" }).data.limit, 100);
      assert.equal(parse({ limit: "1" }).data.limit, 1);
      for (const query of [{ page: "0" }, { page: "-1" }, { page: "1.5" }, { page: "abc" }, { page: "" }, { page: ["1", "2"] }, { limit: "0" }, { limit: "101" }, { limit: "1000000" }, { limit: "-5" }, { limit: "ten" }, { limit: "" }, { limit: "2.5" }]) {
        assert.equal(parse(query).success, false, JSON.stringify(query));
      }
    });

    test("from and to are REAL calendar dates written YYYY-MM-DD - leap days included - and nothing else", () => {
      for (const date of ["2026-12-10", "2024-02-29", "2000-02-29", "2026-01-01", "2026-12-31"]) {
        assert.deepEqual([date, parse({ from: date }).success, parse({ to: date }).success], [date, true, true]);
      }
      for (const date of ["2026-02-29", "2100-02-29", "2026-13-01", "2026-00-10", "2026-12-00", "2026-12-32", "2026-04-31", "2026-2-1", "26-12-10", "2026/12/10", "10-12-2026", "20261210", " 2026-12-10", "2026-12-10 ", "2026-12-10T00:00:00Z", "yesterday", "", "٢٠٢٦-١٢-١٠"]) {
        for (const key of ["from", "to"]) {
          const result = parse({ [key]: date });
          assert.equal(result.success, false, `${key}=${date}`);
          assert.deepEqual([...new Set(issuePaths(result))], [key], `${key}=${date}`); // the format and the calendar may both object, always about this field
        }
      }
    });

    test("from must not be after to - equal is one day, and either alone is fine; the refusal is on 'from'", () => {
      assert.equal(parse({ from: "2026-12-10", to: "2026-12-10" }).success, true);
      assert.equal(parse({ from: "2026-12-09", to: "2026-12-10" }).success, true);
      assert.equal(parse({ from: "2025-12-31", to: "2026-01-01" }).success, true, "across a year");
      const backwards = parse({ from: "2026-12-11", to: "2026-12-10" });
      assert.equal(backwards.success, false);
      assert.deepEqual(issuePaths(backwards), ["from"]);
      assert.equal(parse({ from: "2027-01-01", to: "2026-12-31" }).success, false, "across a year, backwards");
    });

    test("userId and organizationId are UUIDs when present (the second is never believed: the service refuses any but the caller's own)", () => {
      for (const key of ["userId", "organizationId"]) {
        assert.equal(parse({ [key]: UUID }).data[key], UUID);
        for (const value of ["", "me", "1", `${UUID}x`, "null", ["a", "b"]]) assert.deepEqual([key, value, parse({ [key]: value }).success], [key, value, false]);
      }
    });

    test("includeVoided is exactly 'true' or 'false' (lower case) and becomes a boolean; any other spelling is refused, not guessed", () => {
      assert.equal(parse({ includeVoided: "true" }).data.includeVoided, true);
      assert.equal(parse({ includeVoided: "false" }).data.includeVoided, false);
      for (const value of ["TRUE", "True", "1", "0", "yes", "no", "", "on", true, false, 1, ["true"], ["true", "false"]]) assert.equal(parse({ includeVoided: value }).success, false, JSON.stringify(value));
    });

    test("it is NOT strict: an unknown parameter is dropped from what the service sees (a 'role' or 'orgUnitId' in the query decides nothing)", () => {
      const result = parse({ role: "ADMIN", orgUnitId: UUID, page: "2", sort: "x" });
      assert.equal(result.success, true);
      assert.deepEqual(result.data, { page: 2, limit: 20 });
    });

    test("a full, valid query keeps every field it understands", () => {
      const result = parse({ page: "2", limit: "10", from: "2026-12-01", to: "2026-12-31", userId: UUID, organizationId: UUID, includeVoided: "true" });
      assert.deepEqual(result.data, { page: 2, limit: 10, from: "2026-12-01", to: "2026-12-31", userId: UUID, organizationId: UUID, includeVoided: true });
    });
  });
});

describe("attendance policy: the forgotten-session rules (attendance.rules.js) and the numbers they are built from", () => {
  test("the defaults of this process are the approved policy: stale after 16 hours, closed at check-in + 8 hours", () => {
    assert.deepEqual(rules.policy, { staleAfterMs: 16 * HOUR, autoCloseAfterMs: 8 * HOUR });
    assert.equal(rules.policy.staleAfterMs, 57_600_000);
    assert.equal(rules.policy.autoCloseAfterMs, 28_800_000);
    assert.ok(rules.policy.autoCloseAfterMs <= rules.policy.staleAfterMs, "a session is never closed later than it becomes stale");
  });

  test("isStaleAt is INCLUSIVE ('checkInAt' <= asOf - 16 h) and takes its number from the policy, as a parameter, never as text", () => {
    const asOf = Prisma.sql`now()`;
    const fragment = rules.isStaleAt(asOf);
    assert.deepEqual(fragment.values, [57_600_000]);
    assert.equal(fragment.text, `"checkInAt" <= now() - ($1::double precision * interval '1 millisecond')`);
    assert.ok(!fragment.text.includes("57600000"), "the number travels as a parameter");
    assert.ok(!/ < /.test(fragment.text), "never a strict comparison: exactly 16 h is stale");
  });

  test("autoCheckOutAt = GREATEST(check-in, LEAST(check-in + 8 h, asOf)): never before the check-in, never after the moment of closing", () => {
    const fragment = rules.autoCheckOutAt(Prisma.sql`now()`);
    assert.deepEqual(fragment.values, [28_800_000]);
    assert.equal(fragment.text, `GREATEST("checkInAt", LEAST("checkInAt" + ($1::double precision * interval '1 millisecond'), now()))`);
  });

  test("both fragments embed the instant they are given, once, in order - a test or the cleanup job can pass any instant", () => {
    const instant = new Date("2026-12-10T12:00:00.000Z");
    const stale = rules.isStaleAt(Prisma.sql`${instant}::timestamp`);
    assert.deepEqual(stale.values, [instant, 57_600_000], "isStaleAt: the instant comes first in the statement, then the policy number");
    assert.match(stale.text, /^"checkInAt" <= \$1::timestamp - \(\$2::double precision \* interval '1 millisecond'\)$/);
    const closing = rules.autoCheckOutAt(Prisma.sql`${instant}::timestamp`);
    assert.deepEqual(closing.values, [28_800_000, instant], "autoCheckOutAt: the policy number first, the instant last");
    assert.match(closing.text, /\(\$1::double precision \* interval '1 millisecond'\), \$2::timestamp\)\)$/);
  });

  describe("the configuration is read once, strictly, when the application starts (src/config/env.js, in a clean process each)", () => {
    const ENV_JS = path.join(BACKEND, "src", "config", "env.js");
    const SCRIPT = "process.stdout.write(JSON.stringify(require(process.argv[1]).attendance))";
    // Loads the real configuration module in a NEW process with exactly these two variables (and a sandbox directory without a .env): resolves with { code, stdout, stderr }.
    const load = (stale, autoClose) =>
      new Promise((resolve) => {
        const env = { ...process.env, JWT_SECRET, DATABASE_URL: NO_DATABASE, LOG_LEVEL: "silent" };
        if (stale === undefined) delete env.ATTENDANCE_STALE_AFTER_HOURS;
        else env.ATTENDANCE_STALE_AFTER_HOURS = stale;
        if (autoClose === undefined) delete env.ATTENDANCE_AUTO_CLOSE_AFTER_HOURS;
        else env.ATTENDANCE_AUTO_CLOSE_AFTER_HOURS = autoClose;
        execFile(process.execPath, ["-e", SCRIPT, ENV_JS], { cwd: SANDBOX, env, timeout: 60_000 }, (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }));
      });

    test("nothing set, or set to nothing, means the defaults: 16 h and 8 h", async () => {
      for (const [stale, autoClose] of [[undefined, undefined], ["", ""], [undefined, ""], ["", undefined]]) {
        const result = await load(stale, autoClose);
        assert.equal(result.code, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), { staleAfterMs: 16 * HOUR, autoCloseAfterMs: 8 * HOUR }, JSON.stringify([stale, autoClose]));
      }
    });

    test("valid settings are used as written (hours -> milliseconds), the two may be equal, 720 hours (30 days) is the largest, underscores may group digits", async () => {
      const cases = [
        [["24", "12"], [24 * HOUR, 12 * HOUR]],
        [["16", "16"], [16 * HOUR, 16 * HOUR]],
        [["1", "1"], [HOUR, HOUR]],
        [["720", "720"], [720 * HOUR, 720 * HOUR]],
        [["1_6", "8"], [16 * HOUR, 8 * HOUR]],
        [["20", undefined], [20 * HOUR, 8 * HOUR]], // the other keeps its default
        [[undefined, "5"], [16 * HOUR, 5 * HOUR]],
      ];
      for (const [[stale, autoClose], [staleAfterMs, autoCloseAfterMs]] of cases) {
        const result = await load(stale, autoClose);
        assert.equal(result.code, 0, `${stale}/${autoClose}: ${result.stderr}`);
        assert.deepEqual(JSON.parse(result.stdout), { staleAfterMs, autoCloseAfterMs }, `${stale}/${autoClose}`);
      }
    });

    test("an invalid number STOPS the startup and names the variable: zero, negative, text, a fraction, a unit, an exponent, bad underscores, spaces, more than 720", async () => {
      for (const bad of ["0", "-1", "abc", "1.5", "16h", "1e3", "1__6", "_16", "16_", " 16", "16 ", "721", "99999999999999999999"]) {
        for (const name of ["ATTENDANCE_STALE_AFTER_HOURS", "ATTENDANCE_AUTO_CLOSE_AFTER_HOURS"]) {
          const result = name === "ATTENDANCE_STALE_AFTER_HOURS" ? await load(bad, "1") : await load("720", bad);
          assert.notEqual(result.code, 0, `${name}=${JSON.stringify(bad)} must stop the startup`);
          assert.equal(result.stdout, "", "nothing was exported");
          assert.ok(result.stderr.includes(name), `${name}=${JSON.stringify(bad)}: the message names the variable\n${result.stderr.slice(0, 400)}`);
          assert.match(result.stderr, /must be a positive integer/);
        }
      }
    });

    test("closing later than the stale threshold is refused (a session would be closed after it stopped existing): the message names both variables", async () => {
      for (const [stale, autoClose] of [["16", "17"], ["7", undefined], ["1", "2"], [undefined, "17"], ["719", "720"]]) {
        const result = await load(stale, autoClose);
        assert.notEqual(result.code, 0, `${stale}/${autoClose}`);
        assert.match(result.stderr, /ATTENDANCE_AUTO_CLOSE_AFTER_HOURS must not be larger than ATTENDANCE_STALE_AFTER_HOURS/, `${stale}/${autoClose}`);
      }
    });
  });
});

describe("the accidental check-out threshold: default EXACTLY 10 seconds, range 1 to 60 - in both definitions of the schema", () => {
  const prisma = read("prisma", "schema.prisma");
  const sql = read("prisma", "schema.sql");

  test("prisma/schema.prisma: SystemConfiguration.accidentalCheckoutSeconds is an Int that defaults to 10, and says it is checked 1 to 60", () => {
    const model = /model SystemConfiguration \{([\s\S]*?)\n\}/.exec(prisma)?.[1];
    assert.ok(model, "the model exists");
    assert.match(model, /^\s*accidentalCheckoutSeconds\s+Int\s+@default\(10\)\s*$/m);
    assert.equal(prisma.match(/accidentalCheckoutSeconds\s+Int/g).length, 1, "defined once");
    assert.match(model, /1 to 60 \(CHECK\)/, "the comment next to it names the range that PostgreSQL enforces");
    assert.doesNotMatch(prisma, /accidentalCheckoutSeconds\s+Int\s+@default\((?!10\))/, "no other default anywhere");
  });

  test("prisma/schema.sql: the column is `integer DEFAULT 10 NOT NULL` and the CHECK is 1 <= value <= 60, under its own name", () => {
    const table = /CREATE TABLE "SystemConfiguration" \(([\s\S]*?)\n\);/.exec(sql)?.[1];
    assert.ok(table, "the table exists");
    assert.match(table, /^\s*"accidentalCheckoutSeconds" integer DEFAULT 10 NOT NULL,$/m);
    assert.match(
      table,
      /CONSTRAINT "SystemConfiguration_accidental_checkout_range" CHECK \(\(\("accidentalCheckoutSeconds" >= 1\) AND \("accidentalCheckoutSeconds" <= 60\)\)\)/,
    );
    assert.equal((sql.match(/"accidentalCheckoutSeconds" integer/g) ?? []).length, 1, "the column is defined once");
  });

  test("the installation's row is seeded WITHOUT a threshold of its own, so the default (10) is what an installation gets", () => {
    const seed = /INSERT INTO "SystemConfiguration" \(([^)]*)\)\s*VALUES \(([^;]*)\);/.exec(sql);
    assert.ok(seed, "the seed row exists");
    assert.ok(!seed[1].includes("accidentalCheckoutSeconds"), `the seed names these columns only: ${seed[1]}`);
  });

  test("no code path has its own number: the service and the database guard read the column, and the only integer after `secs =>` is the column's value", () => {
    const source = read("src", "modules", "attendance", "attendance.service.js");
    assert.match(source, /SELECT c\."accidentalCheckoutSeconds" FROM "SystemConfiguration" c WHERE c\."id" = 1/);
    assert.ok(!/make_interval\(secs\s*=>\s*\d/.test(source), "no literal number of seconds in the service");
    assert.ok(!/interval '\d+ seconds?'/.test(source), "no literal interval in the service");
    const guard = /CREATE FUNCTION attendance_void_guard\(\)[\s\S]*?\n\$\$;/.exec(sql)?.[0];
    assert.ok(guard, "the void guard exists");
    assert.match(guard, /SELECT "accidentalCheckoutSeconds" INTO threshold FROM "SystemConfiguration" WHERE "id" = 1;/);
    assert.match(guard, /NEW\."checkOutAt" - NEW\."checkInAt" > make_interval\(secs => threshold\)/, "inclusive: exactly the threshold is still accidental");
    assert.ok(!/make_interval\(secs\s*=>\s*\d/.test(guard), "no literal number in the guard");
  });
});

describe("what a check-out answers (presentCheckOut) and to whom", () => {
  const ORG = "org-1";
  const actor = {
    SUPER_ADMIN: { id: "sa", role: "SUPER_ADMIN", organizationId: null, orgUnitId: null },
    ADMIN: { id: "ad", role: "ADMIN", organizationId: ORG, orgUnitId: null },
    MANAGER: { id: "mg", role: "MANAGER", organizationId: ORG, orgUnitId: "u1" },
    EMPLOYEE: { id: "em", role: "EMPLOYEE", organizationId: ORG, orgUnitId: "u1" },
  };
  const session = () => ({
    id: "att-1",
    userId: "em",
    organizationId: ORG, // read by the statement, never shown
    workDate: new Date("2026-12-10T00:00:00.000Z"),
    checkInAt: new Date("2026-12-10T09:00:00.000Z"),
    checkOutAt: new Date("2026-12-10T09:00:07.000Z"),
    autoClosed: false,
    correctedAt: null,
    orgUnitId: "u1",
    timeZoneSnapshot: "UTC",
    voidedAt: null,
    voidReason: null,
  });
  const voided = () => ({ ...session(), voidedAt: new Date("2026-12-10T09:00:07.000Z"), voidReason: "ACCIDENTAL_CHECK_OUT" });
  const SHOWN = ["autoClosed", "checkInAt", "checkOutAt", "correctedAt", "id", "orgUnitId", "timeZoneSnapshot", "userId", "voided", "workDate"];

  test("a session that counted is shown as itself to every role, with voided: false - and never with the Organization or the voiding columns", () => {
    for (const who of [...Object.values(actor), undefined, null]) {
      const answer = service.presentCheckOut(who, session());
      assert.deepEqual(Object.keys(answer).sort(), SHOWN, who?.role ?? String(who));
      assert.equal(answer.voided, false);
      assert.deepEqual(answer.checkOutAt, new Date("2026-12-10T09:00:07.000Z"));
      assert.equal(answer.id, "att-1");
    }
  });

  test("a row read without the voiding columns at all (undefined) is a session that counted", () => {
    const { voidedAt: _a, voidReason: _b, ...bare } = session();
    assert.deepEqual(Object.keys(service.presentCheckOut(actor.EMPLOYEE, bare)).sort(), SHOWN);
    assert.equal(service.presentCheckOut(actor.EMPLOYEE, bare).voided, false);
  });

  test("an automatic closure and a corrected session are ordinary here: the flags travel, voided stays false", () => {
    const answer = service.presentCheckOut(actor.EMPLOYEE, { ...session(), autoClosed: true, correctedAt: new Date("2026-12-11T08:00:00.000Z") });
    assert.deepEqual([answer.voided, answer.autoClosed, answer.correctedAt], [false, true, new Date("2026-12-11T08:00:00.000Z")]);
  });

  test("a VOIDED check-out: an EMPLOYEE gets their session, voided: true, when and why; an ADMIN the same", () => {
    for (const who of [actor.EMPLOYEE, actor.ADMIN]) {
      const answer = service.presentCheckOut(who, voided());
      assert.deepEqual(Object.keys(answer).sort(), [...SHOWN, "voidReason", "voidedAt"].sort(), who.role);
      assert.equal(answer.voided, true);
      assert.deepEqual([answer.voidedAt, answer.voidReason], [new Date("2026-12-10T09:00:07.000Z"), "ACCIDENTAL_CHECK_OUT"], who.role);
      assert.equal(answer.id, "att-1");
      assert.ok(!("organizationId" in answer), "the Organization is never shown");
    }
  });

  test("a VOIDED check-out answers a MANAGER (I2), a SUPER_ADMIN and anybody unknown with EXACTLY { voided: true }: no id, no time, no user, no unit, no reason", () => {
    for (const who of [actor.MANAGER, actor.SUPER_ADMIN, undefined, null, {}, { role: "ROOT" }]) {
      const answer = service.presentCheckOut(who, voided());
      assert.deepEqual(answer, { voided: true }, who?.role ?? String(who));
      assert.deepEqual(Object.keys(answer), ["voided"]);
    }
  });

  test("a voided session of an EMPLOYEE whose reason is NULL still shows the (null) reason; the input row is never changed", () => {
    const row = { ...voided(), voidReason: null };
    const before = JSON.stringify(row);
    assert.equal(service.presentCheckOut(actor.EMPLOYEE, row).voidReason, null);
    service.presentCheckOut(actor.MANAGER, row);
    service.presentCheckOut(actor.ADMIN, row);
    assert.equal(JSON.stringify(row), before);
  });

  test("the policy it asks, voidedAttendanceVisibility, is what decides: ADMIN 'organization', EMPLOYEE 'own', MANAGER null (I2: not even their own), the rest null", () => {
    assert.equal(permissions.voidedAttendanceVisibility(actor.ADMIN), "organization");
    assert.equal(permissions.voidedAttendanceVisibility(actor.EMPLOYEE), "own");
    for (const nobody of [actor.MANAGER, actor.SUPER_ADMIN, undefined, null, {}, { role: "ROOT" }, { role: "admin" }]) {
      assert.equal(permissions.voidedAttendanceVisibility(nobody), null, JSON.stringify(nobody));
    }
  });

  test("the attendance decisions of the policy, as tables: who records, who corrects, who lists", () => {
    const rule = (fn) => {
      try {
        fn();
        return null;
      } catch (err) {
        assert.ok(err instanceof AppError, "a refusal of the policy is an AppError");
        return [err.status, err.code, err.auditReason];
      }
    };
    for (const [role, expected] of [["MANAGER", null], ["EMPLOYEE", null], ["ADMIN", [403, "FORBIDDEN", "NOT_A_MEMBER"]], ["SUPER_ADMIN", [403, "FORBIDDEN", "NOT_A_MEMBER"]]]) {
      assert.deepEqual(rule(() => permissions.assertCanRecordAttendance(actor[role])), expected, `record: ${role}`);
    }
    for (const nobody of [undefined, null, {}, { role: "ROOT" }]) assert.deepEqual(rule(() => permissions.assertCanRecordAttendance(nobody)), [403, "FORBIDDEN", "NOT_A_MEMBER"]);

    const mine = { organizationId: ORG };
    const theirs = { organizationId: "org-2" };
    assert.equal(rule(() => permissions.assertCanCorrectAttendance(actor.ADMIN, mine)), null);
    assert.deepEqual(rule(() => permissions.assertCanCorrectAttendance(actor.ADMIN, theirs)), [404, "NOT_FOUND", "CROSS_ORGANIZATION"]);
    for (const role of ["MANAGER", "EMPLOYEE", "SUPER_ADMIN"]) {
      for (const target of [mine, theirs]) assert.deepEqual(rule(() => permissions.assertCanCorrectAttendance(actor[role], target)), [403, "FORBIDDEN", "NOT_AN_ORGANIZATION_ADMIN"], role);
    }

    for (const [role, expected] of [["ADMIN", null], ["MANAGER", null], ["EMPLOYEE", [403, "FORBIDDEN", "NOT_ALLOWED_TO_LIST_ATTENDANCE"]], ["SUPER_ADMIN", [403, "FORBIDDEN", "NOT_ALLOWED_TO_LIST_ATTENDANCE"]]]) {
      assert.deepEqual(rule(() => permissions.assertCanListTeamAttendance(actor[role])), expected, `list: ${role}`);
    }
  });
});

describe("toAppError: what the client is told when the database refuses", () => {
  // What Prisma puts in the message of a failed raw statement: the statement, its parameters, and PostgreSQL's own error. NONE of it may reach the client.
  const raw = (sqlstate, text) =>
    new Error(`\nInvalid \`prisma.$queryRaw()\` invocation:\n\n\nRaw query failed. Code: \`${sqlstate}\`. Message: \`ERROR: ${text}\`\nPostgresError { code: "${sqlstate}", message: "${text}", severity: "ERROR", detail: Some("Key (\\"userId\\")=(user-secret-id) conflicts"), hint: None }`);
  const viaMeta = (sqlstate, text) => Object.assign(new Error("Raw query failed"), { name: "PrismaClientKnownRequestError", code: "P2010", meta: { code: sqlstate, message: text } });
  const shape = (error) => error && { status: error.status, code: error.code, message: error.message, details: error.details };

  test("23P01 exclusion_violation (the sessions of one user never overlap): 409 CONFLICT with OUR text - from the message of a raw query and from P2010", () => {
    const text = 'conflicting key value violates exclusion constraint "Attendance_no_overlap"';
    for (const error of [raw("23P01", text), viaMeta("23P01", text)]) {
      const mapped = toAppError(error);
      assert.ok(mapped instanceof AppError);
      assert.deepEqual(shape(mapped), { status: 409, code: "CONFLICT", message: "The operation conflicts with an existing record", details: undefined });
      const everything = JSON.stringify(shape(mapped)) + mapped.stack.split("\n")[0];
      for (const secret of ["Attendance_no_overlap", "user-secret-id", "prisma", "queryRaw", "userId", "PostgresError"]) assert.ok(!everything.includes(secret), `${secret} must not reach the client`);
    }
  });

  test("23P01 is NOT marked retryable (the same request would conflict again), unlike a deadlock", () => {
    assert.equal(toAppError(raw("23P01", "x")).details, undefined);
    assert.equal(toAppError(viaMeta("23P01", "x")).details, undefined);
  });

  test("deadlock_detected (40P01) and serialization_failure (40001): 409 CONFLICT, retryable - from the message, from P2010 and (P2034) from Prisma itself", () => {
    const expected = { status: 409, code: "CONFLICT", message: "The operation conflicted with a concurrent request, please retry", details: { retryable: true } };
    for (const error of [raw("40P01", "deadlock detected"), raw("40001", "could not serialize access"), viaMeta("40P01", "deadlock detected"), viaMeta("40001", "could not serialize")]) {
      assert.deepEqual(shape(toAppError(error)), expected);
    }
    assert.deepEqual(shape(toAppError(Object.assign(new Error("Transaction failed due to a write conflict or a deadlock"), { code: "P2034" }))), expected);
  });

  test("lock_not_available (55P03: the role's lock_timeout): 503 SERVICE_UNAVAILABLE, from the message and from P2010 - not a conflict, not a 500", () => {
    for (const error of [raw("55P03", "canceling statement due to lock timeout"), viaMeta("55P03", "canceling statement due to lock timeout")]) {
      assert.deepEqual(shape(toAppError(error)), { status: 503, code: "SERVICE_UNAVAILABLE", message: "Service temporarily unavailable", details: undefined });
    }
  });

  test("any OTHER SQLSTATE is unexpected (null: the caller answers a generic 500): a unique, check, privilege or foreign-key code does not become a conflict by accident", () => {
    for (const sqlstate of ["23505", "23514", "23502", "42501", "23503", "42P01", "22P02", "57014", "XX000", "23P02", "40P02", "55P04"]) {
      assert.equal(toAppError(raw(sqlstate, "x")), null, `message ${sqlstate}`);
      assert.equal(toAppError(viaMeta(sqlstate, "x")), null, `meta ${sqlstate}`);
    }
  });

  test("the Prisma codes of the attendance statements: P2002 / P2003 -> 409 CONFLICT, P2025 -> 404, P2024 -> 503, a transaction that timed out -> 503, one that is unknown -> unexpected", () => {
    const code = (c, meta) => toAppError(Object.assign(new Error("hostile text with SELECT * FROM \"User\""), { code: c, meta }));
    assert.deepEqual([code("P2002").status, code("P2002").code], [409, "CONFLICT"]);
    assert.deepEqual([code("P2003").status, code("P2003").code], [409, "CONFLICT"]);
    assert.deepEqual([code("P2025").status, code("P2025").code], [404, "NOT_FOUND"]);
    assert.deepEqual([code("P2024").status, code("P2024").code], [503, "SERVICE_UNAVAILABLE"]);
    assert.equal(code("P2028", { error: "Unable to start a transaction in the given time." }).status, 503);
    assert.equal(code("P2028", { error: "Transaction API error: Transaction already closed: A commit cannot be executed on an expired transaction." }).status, 503);
    assert.equal(code("P2028", { error: "Transaction not found" }), null, "an unknown transaction is OUR bug");
    for (const c of ["P1001", "P1002", "P1008", "P1017"]) assert.equal(code(c).status, 503, c);
    assert.ok(!JSON.stringify(shape(code("P2002"))).includes("SELECT"), "the message of the original error never travels");
  });

  test("an AppError passes through as it is (our own text), unless its status is not an HTTP error", () => {
    const own = new AppError(409, "ALREADY_CHECKED_IN", "You are already checked in", { checkInAt: "x" });
    assert.equal(toAppError(own), own);
    for (const status of [200, 302, 99, 600, 1000, "409", NaN, undefined, null]) assert.equal(toAppError(new AppError(status, "X", "y")), null, String(status));
  });

  test("it NEVER throws, whatever it is given: values that are not errors, hostile getters, a message that is not text", () => {
    for (const value of [null, undefined, "text", 42, 0, true, Symbol("s"), () => {}, [], {}, Object.create(null)]) assert.doesNotThrow(() => toAppError(value));
    for (const value of [null, undefined, "PostgresError { code: \"23P01\" }", 42, {}, []]) assert.equal(toAppError(value), null);
    const hostile = new Proxy({}, { get() { throw new Error("no"); }, has() { throw new Error("no"); } });
    assert.equal(toAppError(hostile), null);
    assert.equal(toAppError({ get message() { throw new Error("boom"); } }), null);
    assert.equal(toAppError({ message: { toString() { throw new Error("boom"); } } }), null);
    assert.equal(toAppError({ code: "P2010", get meta() { throw new Error("boom"); } }), null);
    assert.equal(toAppError({ message: 7 }), null, "a message that is not text matches nothing");
  });

  test("a client error of Express or body-parser keeps its own status; a server error of a library is not trusted", () => {
    assert.deepEqual([toAppError({ type: "entity.parse.failed" }).status, toAppError({ type: "entity.parse.failed" }).code], [400, "INVALID_JSON"]);
    assert.equal(toAppError({ type: "entity.too.large" }).status, 413);
    assert.deepEqual([toAppError({ status: 404 }).status, toAppError({ statusCode: 418 }).status], [404, 418]);
    for (const status of [500, 503, 399, 600, "404", 404.5]) assert.equal(toAppError({ status }), null, String(status));
  });
});

describe("the error codes and audit events the attendance service really contains", () => {
  const source = read("src", "modules", "attendance", "attendance.service.js");

  test("every business refusal exists with its HTTP status (a code that is renamed or re-statused fails here, before a client notices)", () => {
    for (const [code, status] of [
      ["ALREADY_CHECKED_IN", 409],
      ["ALREADY_RECORDED_FOR_DATE", 409],
      ["NOT_CHECKED_IN", 409],
      ["ATTENDANCE_VOIDED", 409],
      ["INVALID_ATTENDANCE_INTERVAL", 400],
      ["VALIDATION_ERROR", 400],
      ["NOT_FOUND", 404],
      ["CONFLICT", 409],
    ]) {
      assert.match(source, new RegExp(`new AppError\\(${status}, "${code}"`), `${status} ${code}`);
    }
  });

  test("every audit action of attendance is written by the service: five events and the three refusals", () => {
    for (const action of [
      "ATTENDANCE_CHECKED_IN",
      "ATTENDANCE_CHECKED_OUT",
      "ATTENDANCE_VOIDED",
      "ATTENDANCE_AUTO_CLOSED",
      "ATTENDANCE_CORRECTED",
      "ATTENDANCE_CHECK_IN_DENIED",
      "ATTENDANCE_CHECK_OUT_DENIED",
      "ATTENDANCE_CORRECTION_DENIED",
    ]) {
      assert.ok(source.includes(`"${action}"`), action);
    }
    const written = new Set([...source.matchAll(/"(ATTENDANCE_[A-Z_]+)"/g)].map((match) => match[1]));
    assert.deepEqual([...written].sort(), [
      "ATTENDANCE_AUTO_CLOSED",
      "ATTENDANCE_CHECKED_IN",
      "ATTENDANCE_CHECKED_OUT",
      "ATTENDANCE_CHECK_IN_DENIED",
      "ATTENDANCE_CHECK_OUT_DENIED",
      "ATTENDANCE_CORRECTED",
      "ATTENDANCE_CORRECTION_DENIED",
      "ATTENDANCE_VOIDED",
    ], "no attendance event that is not in this list, none missing");
  });

  test("the rules a refusal of the policy is audited under exist: the service's own (inactive account, no unit, inactive organization, inactive unit) and the policy's", () => {
    for (const rule of ["INACTIVE_ACCOUNT", "NO_UNIT", "INACTIVE_ORGANIZATION", "INACTIVE_UNIT"]) assert.match(source, new RegExp(`permissions\\.deny\\(403, "FORBIDDEN", "[^"]+", "${rule}"\\)`), rule);
    const policy = read("src", "utils", "permissions.js");
    for (const rule of ["NOT_A_MEMBER", "NOT_AN_ORGANIZATION_ADMIN", "NOT_ALLOWED_TO_LIST_ATTENDANCE", "CROSS_ORGANIZATION", "PLATFORM_IDENTITY", "NO_ORGANIZATION"]) {
      assert.match(policy, new RegExp(`"${rule}"`), rule);
    }
    const modules = read("src", "utils", "modules.js");
    assert.match(modules, /permissions\.deny\(403, "MODULE_NOT_AVAILABLE", [^)]*"MODULE_NOT_AVAILABLE"\)/);
    assert.match(modules, /new AppError\(500, "MODULE_CHECK_FAILED"/, "a failed lookup is an error, never access");
  });

  test("the service's public surface is exactly what the controller, the cleanup job and the tests use", () => {
    assert.deepEqual(Object.keys(service).sort(), ["CLEANUP_LOCK_KEY", "checkIn", "checkOut", "closeStaleSessions", "correctAttendance", "listMine", "listTeam", "presentCheckOut"]);
    for (const name of ["checkIn", "checkOut", "correctAttendance", "closeStaleSessions", "listMine", "listTeam", "presentCheckOut"]) assert.equal(typeof service[name], "function", name);
    assert.equal(service.CLEANUP_LOCK_KEY, 71_540_201);
  });

  test("a correction that loses to a check-in that committed meanwhile is answered with OUR text, not the database's (the mapping of Attendance_no_overlap is in the service)", () => {
    assert.match(source, /if \(\/Attendance_no_overlap\/\.test\(String\(err\?\.message\)\)\) throw invalidInterval\("checkOutAt would overlap the employee's next session"\);/);
  });
});
