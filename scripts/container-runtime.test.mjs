import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  rmSync,
  copyFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { root, serviceEnv } from "./env.mjs";
import { containerSpec } from "./container-runtime.mjs";
import { renderNginx } from "../deploy/render-pilot.mjs";

const db = "postgresql://synthetic:test@127.0.0.1:1/not-used";

test("production container smoke expects the complete checked-in migration inventory", () => {
  const count = readdirSync(join(root, "packages/db/migrations")).filter(
    (name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name),
  ).length;
  const smoke = readFileSync(join(root, "scripts/container-smoke.mjs"), "utf8");
  const expected = /assert\.equal\(migrations, "(\d+)"\)/.exec(smoke);
  assert.ok(expected, "Keep the smoke migration target explicit and reviewed");
  assert.equal(Number(expected[1]), count);
  // Fail before the expensive container rehearsal when its explicit boundary
  // still points at an older schema or immutable last SQL asset.
  const rehearsal = readFileSync(
    join(root, "scripts/release-migration-smoke.mjs"),
    "utf8",
  );
  const rehearsalCount = /assert\.equal\(\s*migrations\.length,\s*(\d+),/.exec(
    rehearsal,
  );
  const rehearsalLast = /assert\.equal\(last\.name,\s*"([^"]+)"\)/.exec(
    rehearsal,
  );
  assert.ok(
    rehearsalCount && rehearsalLast,
    "Keep the release rehearsal target explicit",
  );
  assert.equal(Number(rehearsalCount[1]), count);
  assert.equal(
    rehearsalLast[1],
    readdirSync(join(root, "packages/db/migrations"))
      .filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name))
      .sort()
      .at(-1),
  );
});

test("release jobs include only the reviewed PostgreSQL grants build input", () => {
  const ignore = readFileSync(join(root, ".dockerignore"), "utf8");
  assert.match(
    ignore,
    /deploy\/postgres\/\*\r?\n!deploy\/postgres\/grants\.sql/,
  );
  assert.doesNotMatch(ignore, /^!deploy\/postgres\/(?:\*|\*\*)$/m);
  const dockerfile = readFileSync(join(root, "deploy/Dockerfile"), "utf8");
  assert.match(
    dockerfile.split("FROM runtime AS jobs")[1],
    /COPY --chown=node:node deploy\/postgres\/grants\.sql \.\/release-grants\.sql/,
  );
});

test("API container stop allows the complete drain and cleanup deadline", () => {
  for (const name of ["compose.pilot.yml", "compose.smoke.yml"]) {
    const compose = readFileSync(join(root, "deploy", name), "utf8");
    const api = compose.split("\n  api:\n")[1]?.split("\n  web:\n")[0];
    assert.match(api ?? "", /stop_grace_period: 330s/);
  }
});
test("Worker container stop allows the complete transaction and close deadline", () => {
  for (const name of ["compose.pilot.yml", "compose.smoke.yml"]) {
    const compose = readFileSync(join(root, "deploy", name), "utf8");
    const worker = compose.split("\n  worker:\n")[1]?.split("\n  backup:\n")[0];
    assert.match(worker ?? "", /stop_grace_period: 90s/);
  }
});
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "citygo-container-unit-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("mounted service config is explicit, closed, secret-safe and never available to Web", (t) => {
  const directory = fixture(t);
  for (const mode of ["api", "migrate", "worker"])
    writeFileSync(
      join(directory, `${mode}.json`),
      JSON.stringify({ DATABASE_URL: db }),
    );
  const injected = { CITYGO_MOUNTED_CONFIG: "1", LLM_PROVIDER: "disabled" };
  for (const mode of ["api", "migrate", "migrate-release", "worker"]) {
    const spec = containerSpec(mode, injected, directory, directory);
    assert.equal(spec.env.DATABASE_URL, db);
    assert.equal(spec.env.CITYGO_MOUNTED_CONFIG, undefined);
    assert.equal(spec.env.NODE_ENV, "production");
    assert.throws(
      () =>
        containerSpec(
          mode,
          { ...injected, DATABASE_URL: db },
          directory,
          directory,
        ),
      /Invalid mounted/,
    );
  }
  assert.throws(
    () => containerSpec("web", injected, directory, directory),
    /Invalid mounted/,
  );
  for (const value of [
    "{}",
    "null",
    "[]",
    "invalid",
    JSON.stringify({ DATABASE_URL: db, NODE_ENV: "development" }),
    JSON.stringify({
      DATABASE_URL: db,
      OPENAI_API_KEY: "synthetic-hidden-secret",
    }),
  ]) {
    writeFileSync(join(directory, "worker.json"), value);
    assert.throws(
      () => containerSpec("worker", injected, directory, directory),
      (error) => {
        assert.match(error.message, /Invalid mounted/);
        assert.doesNotMatch(
          error.message,
          /synthetic-hidden-secret|postgresql/,
        );
        return true;
      },
    );
  }
  writeFileSync(
    join(directory, "api.json"),
    JSON.stringify({
      DATABASE_URL: db,
      OPENAI_API_KEY: "synthetic-hidden-secret",
    }),
  );
  const api = containerSpec("api", injected, directory, directory);
  assert.equal(api.env.OPENAI_API_KEY, "synthetic-hidden-secret");
  assert.equal(api.env.LLM_PROVIDER, "disabled");
  rmSync(join(directory, "api.json"));
  assert.throws(
    () => containerSpec("api", injected, directory, directory),
    /Invalid mounted/,
  );
});

for (const [marker, file] of [
  ["routerai-credit-v1", "routerai-profile.fixture.json"],
  ["routerai-citygo-10x-v1", "routerai-citygo-10x-profile.fixture.json"],
])
  test(`RouterAI ${marker} requires a complete pinned API-only mounted config`, (t) => {
    const directory = fixture(t);
    const value = JSON.parse(
      readFileSync(join(root, "deploy/fixtures", file), "utf8"),
    );
    const inherited = {
      CITYGO_MOUNTED_CONFIG: "1",
      CITYGO_AI_PROFILE: marker,
      LLM_PROVIDER: "routerai",
    };
    const write = (data) =>
      writeFileSync(join(directory, "api.json"), JSON.stringify(data));
    const spec = (extra = {}, mode = "api") =>
      containerSpec(mode, { ...inherited, ...extra }, directory, directory);
    write(value);
    const env = spec().env;
    for (const [key, setting] of Object.entries(value))
      assert.equal(env[key], setting);
    assert.equal(env.NODE_ENV, "production");
    assert.equal(env.CITYGO_AI_PROFILE, undefined);
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.GIGACHAT_CREDENTIALS, undefined);
    for (const mode of ["web", "worker", "migrate", "migrate-release"])
      assert.throws(() => spec({}, mode), /Invalid container AI profile/);
    for (const extra of [
      { CITYGO_MOUNTED_CONFIG: undefined },
      { CITYGO_AI_PROFILE: "unknown" },
      { LLM_PROVIDER: "disabled" },
      { OPENAI_API_KEY: "ambient-hidden" },
      { GIGACHAT_CREDENTIALS: "ambient-hidden" },
      { ROUTERAI_MODEL: value.ROUTERAI_MODEL },
      { LLM_USER_DAILY_REQUEST_LIMIT: "999" },
      { AI_CREDIT_MODE: "disabled" },
      { AI_CREDIT_RESERVATION_MODE: "fixed5_overdraft" },
      { YOOKASSA_MODE: "disabled" },
      { YOOKASSA_SHOP_ID: "123456" },
      { YOOKASSA_SECRET_KEY: "test_ambient-hidden" },
    ])
      assert.throws(() => spec(extra), /Invalid container AI profile/);
    // The ordinary disabled profile cannot silently interpret the richer secret.
    assert.throws(
      () => spec({ CITYGO_AI_PROFILE: undefined, LLM_PROVIDER: "disabled" }),
      /Invalid mounted/,
    );
    for (const key of Object.keys(value)) {
      const missing = { ...value };
      delete missing[key];
      write(missing);
      assert.throws(() => spec(), /Invalid mounted/);
    }
    for (const patch of [
      { AI_CREDIT_MODE: "disabled" },
      {
        AI_CREDIT_MODE:
          marker === "routerai-credit-v1"
            ? "routerai_citygo_10x"
            : "routerai_at_cost",
      },
      { YOOKASSA_MODE: "test" },
      { YOOKASSA_MODE: "live" },
      { YOOKASSA_SHOP_ID: "123456" },
      { YOOKASSA_SECRET_KEY: "test_hidden-value" },
      { YOOKASSA_SECRET_KEY: "live_hidden-value" },
      { ROUTERAI_UPSTREAM: "other" },
      { ROUTERAI_COUNTRY: "ru" },
      { ROUTERAI_MODEL: "https://untrusted.test" },
      { ROUTERAI_REQUEST_TIMEOUT_MS: "240001" },
      { ROUTERAI_MAX_OUTPUT_TOKENS: "32769" },
      { ROUTERAI_REASONING_EFFORT: "low" },
      { ROUTERAI_PRODUCTION_POLICY_ID: "true" },
      { ROUTERAI_DATA_NOTICE: " " },
      { ROUTERAI_DATA_NOTICE: "x".repeat(4001) },
      { ROUTERAI_API_KEY: "hidden\nvalue" },
      { ADMIN_USER_IDS: "1,1" },
      { ADMIN_USER_IDS: "0001" },
      { ADMIN_USER_IDS: "00000000-0000-4000-8000-000000000001" },
      { LLM_USER_DAILY_ATTEMPT_LIMIT: "10001" },
      { LLM_GLOBAL_DAILY_REQUEST_LIMIT: "1e6" },
      { OPENAI_API_KEY: "hidden-value" },
      { ROUTERAI_BASE_URL: "https://untrusted.test" },
    ]) {
      write({ ...value, ...patch });
      assert.throws(
        () => spec(),
        (error) => {
          assert.match(error.message, /Invalid mounted/);
          assert.doesNotMatch(
            error.message,
            /hidden-value|synthetic-not-live|postgresql/,
          );
          return true;
        },
      );
    }
    write(value);
    // A valid secret under one tariff cannot be selected using the other marker.
    assert.throws(
      () =>
        spec({
          CITYGO_AI_PROFILE:
            marker === "routerai-credit-v1"
              ? "routerai-citygo-10x-v1"
              : "routerai-credit-v1",
        }),
      /Invalid mounted/,
    );
  });

const liveMountedProfiles = [
  [
    "routerai-citygo-10x-yookassa-live-v1",
    "routerai-citygo-10x-yookassa-live-profile.fixture.json",
    "cn",
  ],
  [
    "routerai-citygo-10x-yookassa-live-cn-v1",
    "routerai-citygo-10x-yookassa-live-cn-profile.fixture.json",
    "us",
  ],
  [
    "routerai-citygo-10x-yookassa-live-cn-fiscal-v2",
    "routerai-citygo-10x-yookassa-live-cn-fiscal-profile.fixture.json",
    "us",
  ],
  [
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-v1",
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-profile.fixture.json",
    "us",
  ],
  [
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-v1",
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-profile.fixture.json",
    "us",
  ],
  [
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-smsru-v1",
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-smsru-profile.fixture.json",
    "us",
  ],
  [
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-v1",
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-profile.fixture.json",
    "us",
  ],
  [
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-v1",
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-profile.fixture.json",
    "us",
  ],
];
for (const [marker, file, rejectedCountry] of liveMountedProfiles)
  test(`live YooKassa ${marker} requires its exact API-only profile and never inherits credentials`, (t) => {
    const directory = fixture(t);
    const value = JSON.parse(
      readFileSync(join(root, "deploy/fixtures", file), "utf8"),
    );
    const inherited = {
      CITYGO_MOUNTED_CONFIG: "1",
      CITYGO_AI_PROFILE: marker,
      LLM_PROVIDER: "routerai",
      WEB_ORIGIN: "https://pilot.example.test",
    };
    const write = (data) =>
      writeFileSync(join(directory, "api.json"), JSON.stringify(data));
    const spec = (extra = {}, mode = "api") =>
      containerSpec(mode, { ...inherited, ...extra }, directory, directory);
    write(value);
    const env = spec().env;
    for (const [key, setting] of Object.entries(value))
      assert.equal(env[key], setting);
    assert.equal(env.NODE_ENV, "production");
    assert.equal(env.CITYGO_AI_PROFILE, undefined);
    assert.equal(env.YOOKASSA_MODE, "live");
    assert.equal(env.YOOKASSA_RECEIPT_MODE, "npd_manual");
    for (const key of ["OPENAI_API_KEY", "GIGACHAT_CREDENTIALS"])
      assert.equal(env[key], undefined);
    for (const key of Object.keys(value)) {
      const missing = { ...value };
      delete missing[key];
      write(missing);
      assert.throws(() => spec(), /Invalid mounted/);
    }
    for (const patch of [
      { AI_CREDIT_MODE: "disabled" },
      { AI_CREDIT_MODE: "routerai_at_cost" },
      { AI_CREDIT_RESERVATION_MODE: "full" },
      { AI_CREDIT_RESERVATION_MODE: "fixed5_overdraft " },
      { YOOKASSA_MODE: "test" },
      { YOOKASSA_MODE: "disabled" },
      { YOOKASSA_RECEIPT_MODE: "disabled" },
      { YOOKASSA_RECEIPT_MODE: "npd_partner" },
      { YOOKASSA_FISCAL_PROFILE: "disabled" },
      { YOOKASSA_FISCAL_PROFILE: "unknown" },
      { YOOKASSA_TAX_SYSTEM_CODE: "1" },
      { YOOKASSA_SHOP_ID: "0" },
      { YOOKASSA_SHOP_ID: "000123" },
      { YOOKASSA_SHOP_ID: "1".repeat(21) },
      { YOOKASSA_SECRET_KEY: "test_SYNTHETIC_NOT_A_REAL_KEY" },
      { YOOKASSA_SECRET_KEY: "live_short" },
      { YOOKASSA_SECRET_KEY: "live_" + "x".repeat(8193) },
      { YOOKASSA_SECRET_KEY: "live_hidden\nvalue" },
      { YOOKASSA_BASE_URL: "https://untrusted.test" },
      { YOOKASSA_RETURN_URL: "https://untrusted.test" },
      { WEB_ORIGIN: "https://untrusted.test" },
      { ROUTERAI_MODEL: "other" },
      { ROUTERAI_MODEL: "deepseek/deepseek-v4-flash" },
      { ROUTERAI_MODEL: "~deepseek/deepseek-v4-pro-latest" },
      { ROUTERAI_UPSTREAM: "other" },
      { ROUTERAI_COUNTRY: "ru" },
      { ROUTERAI_COUNTRY: rejectedCountry },
      {
        ROUTERAI_MAX_OUTPUT_TOKENS: String(
          Number(value.ROUTERAI_MAX_OUTPUT_TOKENS) + 1,
        ),
      },
      { LLM_MAX_INPUT_BYTES: String(Number(value.LLM_MAX_INPUT_BYTES) + 1) },
      { ROUTERAI_REQUEST_TIMEOUT_MS: "240001" },
      { ROUTERAI_REASONING_EFFORT: "max" },
      { ROUTERAI_API_KEY: "hidden\nvalue" },
      { ROUTERAI_PRODUCTION_POLICY_ID: "true" },
      { ROUTERAI_DATA_NOTICE: " " },
      { LLM_GLOBAL_DAILY_ATTEMPT_LIMIT: "1000001" },
      { OPENAI_API_KEY: "hidden-value" },
    ]) {
      write({ ...value, ...patch });
      assert.throws(
        () => spec(),
        (error) => {
          assert.match(error.message, /Invalid mounted/);
          assert.doesNotMatch(
            error.message,
            /SYNTHETIC|hidden-value|postgresql/,
          );
          return true;
        },
      );
    }
    write(value);
    for (const mode of ["web", "worker", "migrate", "migrate-release"])
      assert.throws(() => spec({}, mode), /Invalid container AI profile/);
    for (const extra of [
      { CITYGO_MOUNTED_CONFIG: undefined },
      { LLM_PROVIDER: "disabled" },
      { YOOKASSA_SHOP_ID: value.YOOKASSA_SHOP_ID },
      { YOOKASSA_SECRET_KEY: value.YOOKASSA_SECRET_KEY },
      { ROUTERAI_API_KEY: value.ROUTERAI_API_KEY },
      { YOOKASSA_MODE: "live" },
      { AI_CREDIT_MODE: value.AI_CREDIT_MODE },
      { AI_CREDIT_RESERVATION_MODE: "fixed5_overdraft" },
      { AI_CREDIT_UNREVIEWED_SETTING: "ambient-hidden" },
    ])
      assert.throws(() => spec(extra), /Invalid container AI profile/);
    for (const profile of [
      undefined,
      "routerai-credit-v1",
      "routerai-citygo-10x-v1",
      ...liveMountedProfiles
        .map(([profile]) => profile)
        .filter((profile) => profile !== marker),
    ])
      assert.throws(
        () => spec({ CITYGO_AI_PROFILE: profile }),
        /Invalid mounted/,
      );
    // Independent credential bounds (the overall secret cap remains 16 KiB).
    write({
      ...value,
      YOOKASSA_SHOP_ID: "1".repeat(20),
      YOOKASSA_SECRET_KEY: "live_" + "x".repeat(8192),
    });
    assert.equal(spec().env.YOOKASSA_SECRET_KEY.length, 8197);
  });

test("overdraft profile changes only explicit billing-risk mode, never legacy markers or receipts", () => {
  const read = (name) =>
    JSON.parse(readFileSync(join(root, "deploy/fixtures", name), "utf8"));
  const legacy = read(
    "routerai-citygo-10x-yookassa-live-cn-fiscal-profile.fixture.json",
  );
  const overdraft = read(
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-profile.fixture.json",
  );
  assert.deepEqual(overdraft, {
    ...legacy,
    AI_CREDIT_RESERVATION_MODE: "fixed5_overdraft",
  });
  assert.equal(legacy.AI_CREDIT_RESERVATION_MODE, undefined);
  assert.equal(
    overdraft.YOOKASSA_FISCAL_PROFILE,
    "citygo_service_full_payment_v1",
  );
  assert.equal(overdraft.ROUTERAI_MAX_OUTPUT_TOKENS, "4096");
});

test("email-only mounted profile preserves v7 and rejects partial credentials, SMS, unsafe From and count caps", (t) => {
  const directory = fixture(t);
  const read = (name) =>
    JSON.parse(readFileSync(join(root, "deploy/fixtures", name), "utf8"));
  const legacy = read(
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-profile.fixture.json",
  );
  const value = read(
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-profile.fixture.json",
  );
  const extra = Object.fromEntries(
    Object.entries(value).filter(([key]) => !(key in legacy)),
  );
  assert.deepEqual(value, { ...legacy, ...extra });
  assert.deepEqual(
    Object.keys(extra).sort(),
    [
      "EMAIL_REGISTRATION_MODE",
      "EMAIL_DELIVERY_PROVIDER",
      "POSTBOX_FROM_EMAIL",
      "PHONE_VERIFICATION_MODE",
      "SMS_RU_MODE",
      "EMAIL_REGISTRATION_SECRET",
      "POSTBOX_ACCESS_KEY_ID",
      "POSTBOX_SECRET_ACCESS_KEY",
      "EMAIL_SEND_DAILY_LIMIT",
      "EMAIL_SEND_TOTAL_LIMIT",
    ].sort(),
  );
  const inherited = {
    CITYGO_MOUNTED_CONFIG: "1",
    CITYGO_AI_PROFILE:
      "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-v1",
    LLM_PROVIDER: "routerai",
  };
  const spec = (data) => {
    writeFileSync(join(directory, "api.json"), JSON.stringify(data));
    return containerSpec("api", inherited, directory, directory);
  };
  assert.equal(spec(value).env.EMAIL_REGISTRATION_MODE, "required");
  for (const patch of [
    { EMAIL_REGISTRATION_MODE: "disabled" },
    { EMAIL_DELIVERY_PROVIDER: "disabled" },
    { POSTBOX_FROM_EMAIL: "other@xn--c1ajazlh.xn--p1ai" },
    { POSTBOX_FROM_EMAIL: "no-reply@ситиго.рф" },
    {
      POSTBOX_FROM_EMAIL:
        "no-reply@xn--c1ajazlh.xn--p1ai\r\nBcc:other@example.test",
    },
    { POSTBOX_ACCESS_KEY_ID: "short" },
    { POSTBOX_ACCESS_KEY_ID: "x".repeat(129) },
    { POSTBOX_SECRET_ACCESS_KEY: "short" },
    { POSTBOX_SECRET_ACCESS_KEY: "x".repeat(257) },
    { POSTBOX_SECRET_ACCESS_KEY: "secret with space" },
    { EMAIL_REGISTRATION_SECRET: "B".repeat(64) },
    { EMAIL_REGISTRATION_SECRET: "b".repeat(63) },
    { EMAIL_SEND_DAILY_LIMIT: "0" },
    { EMAIL_SEND_DAILY_LIMIT: "01" },
    { EMAIL_SEND_DAILY_LIMIT: "100001" },
    { EMAIL_SEND_TOTAL_LIMIT: "1000001" },
    { EMAIL_SEND_TOTAL_LIMIT: "1e3" },
    { EMAIL_SEND_TOTAL_LIMIT: 2 },
    { PHONE_VERIFICATION_MODE: "sms_ru" },
    { SMS_RU_MODE: "test" },
    { SMS_RU_API_ID: "synthetic-must-not-be-present" },
    { PHONE_VERIFICATION_SECRET: "c".repeat(64) },
  ])
    assert.throws(() => spec({ ...value, ...patch }), /Invalid mounted/);
  const maximum = spec({
    ...value,
    EMAIL_SEND_DAILY_LIMIT: "100000",
    EMAIL_SEND_TOTAL_LIMIT: "1000000",
  });
  assert.equal(maximum.env.EMAIL_SEND_TOTAL_LIMIT, "1000000");
});

test("email-only v8 accepts only exact unlimited or its bounded canonical decimal limits", (t) => {
  const directory = fixture(t);
  const marker =
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-v1";
  const value = JSON.parse(
    readFileSync(
      join(
        root,
        "deploy/fixtures/routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-profile.fixture.json",
      ),
      "utf8",
    ),
  );
  const limits = {
    EMAIL_SEND_DAILY_LIMIT: "100000",
    EMAIL_SEND_TOTAL_LIMIT: "1000000",
  };
  const spec = (data, profile = marker) => {
    writeFileSync(join(directory, "api.json"), JSON.stringify(data));
    return containerSpec(
      "api",
      {
        CITYGO_MOUNTED_CONFIG: "1",
        ...(profile === null ? {} : { CITYGO_AI_PROFILE: profile }),
        LLM_PROVIDER: profile ? "routerai" : "disabled",
      },
      directory,
      directory,
    );
  };
  for (const [daily, total] of [
    ["unlimited", "unlimited"],
    ["unlimited", "1"],
    ["1", "unlimited"],
    ["unlimited", limits.EMAIL_SEND_TOTAL_LIMIT],
    [limits.EMAIL_SEND_DAILY_LIMIT, "unlimited"],
    ["1", "1"],
    Object.values(limits),
  ]) {
    const mounted = spec({
      ...value,
      EMAIL_SEND_DAILY_LIMIT: daily,
      EMAIL_SEND_TOTAL_LIMIT: total,
    });
    assert.equal(mounted.env.EMAIL_SEND_DAILY_LIMIT, daily);
    assert.equal(mounted.env.EMAIL_SEND_TOTAL_LIMIT, total);
  }
  for (const key of Object.keys(limits)) {
    const missing = { ...value };
    delete missing[key];
    assert.throws(() => spec(missing), /Invalid mounted/);
    for (const invalid of [
      "",
      "UNLIMITED",
      "Unlimited",
      " unlimited",
      "unlimited ",
      "unlimited\n",
      "unlimited\0",
      "unlimited\u200b",
      "unlіmited",
      "Infinity",
      "NaN",
      "0",
      "-1",
      "+1",
      "01",
      "1.0",
      "1e3",
      "0x10",
      "١",
      "１",
      String(Number(limits[key]) + 1),
      0,
      2,
      true,
      false,
      null,
      {},
      [],
      ["unlimited"],
    ])
      assert.throws(
        () => spec({ ...value, [key]: invalid }),
        /Invalid mounted/,
        `${key} must not reinterpret ${JSON.stringify(invalid)}`,
      );
  }
  // The sentinel belongs only to the two email fields, not SMS or AI quotas.
  for (const key of [
    "PHONE_SMS_GLOBAL_DAILY_LIMIT",
    "PHONE_SMS_GLOBAL_TOTAL_LIMIT",
    "PHONE_VERIFICATION_MODE",
    "SMS_RU_MODE",
    "LLM_USER_DAILY_REQUEST_LIMIT",
    "LLM_GLOBAL_DAILY_REQUEST_LIMIT",
    "LLM_USER_DAILY_ATTEMPT_LIMIT",
    "LLM_GLOBAL_DAILY_ATTEMPT_LIMIT",
  ])
    assert.throws(
      () => spec({ ...value, [key]: "unlimited" }),
      /Invalid mounted/,
    );
  for (const [oldMarker, file] of [
    ["routerai-credit-v1", "routerai-profile.fixture.json"],
    ["routerai-citygo-10x-v1", "routerai-citygo-10x-profile.fixture.json"],
    ...liveMountedProfiles.filter(
      ([profile]) =>
        profile !== marker &&
        !profile.endsWith("-postbox-email-smsru-v1") &&
        !profile.endsWith("-postbox-email-prostosms-v1") &&
        !profile.endsWith("-postbox-email-prostosms-unlimited-v1"),
    ),
  ]) {
    const legacy = JSON.parse(
      readFileSync(join(root, "deploy/fixtures", file), "utf8"),
    );
    assert.doesNotThrow(() => spec(legacy, oldMarker));
    for (const key of Object.keys(limits))
      assert.throws(
        () => spec({ ...legacy, [key]: "unlimited" }, oldMarker),
        /Invalid mounted/,
      );
    for (const key of [
      "LLM_USER_DAILY_REQUEST_LIMIT",
      "LLM_GLOBAL_DAILY_REQUEST_LIMIT",
      "LLM_USER_DAILY_ATTEMPT_LIMIT",
      "LLM_GLOBAL_DAILY_ATTEMPT_LIMIT",
    ])
      assert.throws(
        () => spec({ ...legacy, [key]: "unlimited" }, oldMarker),
        /Invalid mounted/,
      );
  }
  assert.doesNotThrow(() => spec({ DATABASE_URL: db }, null));
  for (const key of Object.keys(limits))
    assert.throws(
      () => spec({ DATABASE_URL: db, [key]: "unlimited" }, null),
      /Invalid mounted/,
    );
});

test("v9 email + SMS has a separate exact keyset, numeric SMS caps and independent identity secret", (t) => {
  const directory = fixture(t),
    marker =
      "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-smsru-v1";
  const read = (name) =>
    JSON.parse(readFileSync(join(root, "deploy/fixtures", name), "utf8"));
  const legacy = read(
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-profile.fixture.json",
  );
  const value = read(
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-smsru-profile.fixture.json",
  );
  const extra = Object.fromEntries(
    Object.entries(value).filter(([key]) => !(key in legacy)),
  );
  assert.deepEqual(
    Object.keys(extra).sort(),
    [
      "PHONE_VERIFICATION_SECRET",
      "SMS_RU_API_ID",
      "SMS_RU_FROM",
      "PHONE_SMS_GLOBAL_DAILY_LIMIT",
      "PHONE_SMS_GLOBAL_TOTAL_LIMIT",
    ].sort(),
  );
  assert.deepEqual(value, {
    ...legacy,
    PHONE_VERIFICATION_MODE: "sms_ru",
    SMS_RU_MODE: "live",
    ...extra,
  });
  const spec = (data, profile = marker) => {
    writeFileSync(join(directory, "api.json"), JSON.stringify(data));
    return containerSpec(
      "api",
      {
        CITYGO_MOUNTED_CONFIG: "1",
        CITYGO_AI_PROFILE: profile,
        LLM_PROVIDER: "routerai",
      },
      directory,
      directory,
    );
  };
  assert.equal(spec(value).env.SMS_RU_MODE, "live");
  for (const patch of [
    { PHONE_VERIFICATION_MODE: "required" },
    { PHONE_VERIFICATION_MODE: "disabled" },
    { SMS_DELIVERY_PROVIDER: "sms_ru" },
    { SMS_RU_MODE: "test" },
    { SMS_RU_MODE: "disabled" },
    { PHONE_VERIFICATION_SECRET: value.EMAIL_REGISTRATION_SECRET },
    { PHONE_VERIFICATION_SECRET: "B".repeat(64) },
    { PHONE_VERIFICATION_SECRET: "b".repeat(63) },
    { SMS_RU_API_ID: "short" },
    { SMS_RU_API_ID: "x".repeat(129) },
    { SMS_RU_API_ID: "secret\nvalue" },
    { SMS_RU_FROM: "" },
    { SMS_RU_FROM: "ситиго.рф" },
    { SMS_RU_FROM: "CityGo " },
    { SMS_RU_FROM: "CityGo\r\nBcc:x" },
    { SMS_RU_FROM: "x".repeat(12) },
    { AI_CREDIT_RESERVATION_MODE: "full" },
    { AI_CREDIT_MODE: "routerai_at_cost" },
    { YOOKASSA_MODE: "test" },
    { YOOKASSA_FISCAL_PROFILE: "disabled" },
  ])
    assert.throws(() => spec({ ...value, ...patch }), /Invalid mounted/);
  for (const [key, maximum] of [
    ["PHONE_SMS_GLOBAL_DAILY_LIMIT", 100000],
    ["PHONE_SMS_GLOBAL_TOTAL_LIMIT", 1000000],
  ]) {
    for (const bad of [
      "0",
      "01",
      "-1",
      "+1",
      "1.0",
      "1e3",
      "unlimited",
      "Infinity",
      "NaN",
      " 1",
      "1\n",
      String(maximum + 1),
      1,
      true,
      null,
      {},
      [],
    ])
      assert.throws(() => spec({ ...value, [key]: bad }), /Invalid mounted/);
    for (const good of ["1", String(maximum)])
      assert.equal(spec({ ...value, [key]: good }).env[key], good);
  }
  assert.equal(
    spec({
      ...value,
      EMAIL_SEND_DAILY_LIMIT: "unlimited",
      EMAIL_SEND_TOTAL_LIMIT: "unlimited",
      SMS_RU_FROM: "SMS.RU",
    }).env.EMAIL_SEND_TOTAL_LIMIT,
    "unlimited",
  );
  for (const [oldMarker, file] of [
    ["routerai-credit-v1", "routerai-profile.fixture.json"],
    ["routerai-citygo-10x-v1", "routerai-citygo-10x-profile.fixture.json"],
    ...liveMountedProfiles.filter(
      ([m]) =>
        m !== marker &&
        !m.endsWith("-postbox-email-prostosms-v1") &&
        !m.endsWith("-postbox-email-prostosms-unlimited-v1"),
    ),
  ]) {
    const old = read(file);
    assert.doesNotThrow(() => spec(old, oldMarker));
    assert.throws(() => spec(value, oldMarker), /Invalid mounted/);
    assert.throws(() => spec(old), /Invalid mounted/);
    for (const key of Object.keys(extra))
      assert.throws(
        () => spec({ ...old, [key]: value[key] }, oldMarker),
        /Invalid mounted/,
      );
  }
});

test("v10 ProstoSMS is independent from v1-v9 and admits only pinned local credential policy", (t) => {
  const directory = fixture(t),
    marker =
      "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-v1";
  const read = (name) =>
    JSON.parse(readFileSync(join(root, "deploy/fixtures", name), "utf8"));
  const legacy = read(
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-profile.fixture.json",
  );
  const value = read(
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-profile.fixture.json",
  );
  const extra = Object.fromEntries(
    Object.entries(value).filter(([key]) => !(key in legacy)),
  );
  assert.deepEqual(
    Object.keys(extra).sort(),
    [
      "PROSTOSMS_MODE",
      "PHONE_VERIFICATION_SECRET",
      "PROSTOSMS_API_KEY",
      "PROSTOSMS_SENDER",
      "PHONE_SMS_GLOBAL_DAILY_LIMIT",
      "PHONE_SMS_GLOBAL_TOTAL_LIMIT",
    ].sort(),
  );
  assert.deepEqual(value, {
    ...legacy,
    PHONE_VERIFICATION_MODE: "prosto_sms",
    ...extra,
  });
  assert.equal(value.SMS_RU_MODE, "disabled");
  const spec = (data, profile = marker) => {
    writeFileSync(join(directory, "api.json"), JSON.stringify(data));
    return containerSpec(
      "api",
      {
        CITYGO_MOUNTED_CONFIG: "1",
        CITYGO_AI_PROFILE: profile,
        LLM_PROVIDER: "routerai",
      },
      directory,
      directory,
    );
  };
  assert.equal(spec(value).env.PROSTOSMS_MODE, "live");
  for (const patch of [
    { PHONE_VERIFICATION_MODE: "sms_ru" },
    { PHONE_VERIFICATION_MODE: "required" },
    { PROSTOSMS_MODE: "disabled" },
    { PROSTOSMS_MODE: "test" },
    { SMS_RU_MODE: "live" },
    { SMS_RU_MODE: "test" },
    { SMS_RU_API_ID: "synthetic-forbidden" },
    { SMS_RU_FROM: "CityGo" },
    { PROSTOSMS_API_KEY: "x".repeat(15) },
    { PROSTOSMS_API_KEY: "x".repeat(257) },
    { PROSTOSMS_API_KEY: "has an internal space" },
    { PROSTOSMS_API_KEY: "x".repeat(16) + "\n" },
    { PROSTOSMS_API_KEY: "é".repeat(16) },
    { PROSTOSMS_API_KEY: "x".repeat(16) + "\u007f" },
    { PROSTOSMS_SENDER: "" },
    { PROSTOSMS_SENDER: "ситиго.рф" },
    { PROSTOSMS_SENDER: "x".repeat(12) },
    { PROSTOSMS_SENDER: " CityGo" },
    { PROSTOSMS_SENDER: "CityGo\r\n" },
    { PROSTOSMS_SENDER: "-CityGo" },
    { PHONE_VERIFICATION_SECRET: value.EMAIL_REGISTRATION_SECRET },
    { PHONE_VERIFICATION_SECRET: "B".repeat(64) },
    { PHONE_VERIFICATION_SECRET: "b".repeat(63) },
    { AI_CREDIT_RESERVATION_MODE: "full" },
    { YOOKASSA_FISCAL_PROFILE: "disabled" },
  ])
    assert.throws(() => spec({ ...value, ...patch }), /Invalid mounted/);
  for (const key of Object.keys(value)) {
    const data = { ...value };
    delete data[key];
    assert.throws(() => spec(data), /Invalid mounted/);
  }
  for (const key of [
    "PROSTOSMS_UNREVIEWED",
    "PROSTOSMS_ENDPOINT",
    "SMS_DELIVERY_PROVIDER",
  ])
    assert.throws(
      () => spec({ ...value, [key]: "synthetic-forbidden" }),
      /Invalid mounted/,
    );
  for (const [key, maximum] of [
    ["PHONE_SMS_GLOBAL_DAILY_LIMIT", 100000],
    ["PHONE_SMS_GLOBAL_TOTAL_LIMIT", 1000000],
  ]) {
    for (const bad of [
      "0",
      "01",
      "-1",
      "+1",
      "1.0",
      "1e3",
      "unlimited",
      "Infinity",
      "NaN",
      String(maximum + 1),
      1,
      true,
      null,
      {},
      [],
    ])
      assert.throws(() => spec({ ...value, [key]: bad }), /Invalid mounted/);
    for (const good of ["1", String(maximum)])
      assert.equal(spec({ ...value, [key]: good }).env[key], good);
  }
  for (const key of ["!".repeat(16), "~".repeat(256)])
    assert.equal(
      spec({ ...value, PROSTOSMS_API_KEY: key }).env.PROSTOSMS_API_KEY,
      key,
    );
  assert.equal(
    spec({
      ...value,
      PROSTOSMS_SENDER: "A1234567890",
      EMAIL_SEND_DAILY_LIMIT: "unlimited",
      EMAIL_SEND_TOTAL_LIMIT: "unlimited",
    }).env.EMAIL_SEND_TOTAL_LIMIT,
    "unlimited",
  );
  for (const [oldMarker, file] of [
    ["routerai-credit-v1", "routerai-profile.fixture.json"],
    ["routerai-citygo-10x-v1", "routerai-citygo-10x-profile.fixture.json"],
    ...liveMountedProfiles.filter(
      ([m]) => m !== marker && !m.endsWith("-prostosms-unlimited-v1"),
    ),
  ]) {
    const old = read(file);
    assert.doesNotThrow(() => spec(old, oldMarker));
    assert.throws(() => spec(value, oldMarker), /Invalid mounted/);
    assert.throws(() => spec(old), /Invalid mounted/);
    for (const key of [
      "PROSTOSMS_MODE",
      "PROSTOSMS_API_KEY",
      "PROSTOSMS_SENDER",
    ])
      assert.throws(
        () => spec({ ...old, [key]: value[key] }, oldMarker),
        /Invalid mounted/,
      );
  }
});

test("v11 admits only explicit unlimited SMS while v10 and SMS.ru retain finite caps", (t) => {
  const directory = fixture(t);
  const marker =
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-v1";
  const legacyMarker =
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-v1";
  const read = (name) =>
    JSON.parse(readFileSync(join(root, "deploy/fixtures", name), "utf8"));
  const value = read(
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-profile.fixture.json",
  );
  const finite = read(
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-profile.fixture.json",
  );
  assert.deepEqual(value, {
    ...finite,
    PHONE_SMS_GLOBAL_DAILY_LIMIT: "unlimited",
    PHONE_SMS_GLOBAL_TOTAL_LIMIT: "unlimited",
  });
  const spec = (data, profile = marker, mode = "api") => {
    writeFileSync(join(directory, "api.json"), JSON.stringify(data));
    return containerSpec(
      mode,
      {
        CITYGO_MOUNTED_CONFIG: "1",
        CITYGO_AI_PROFILE: profile,
        LLM_PROVIDER: "routerai",
      },
      directory,
      directory,
    );
  };
  const configured = spec(value).env;
  assert.equal(configured.PHONE_SMS_GLOBAL_DAILY_LIMIT, "unlimited");
  assert.equal(configured.PHONE_SMS_GLOBAL_TOTAL_LIMIT, "unlimited");
  assert.equal(configured.AI_CREDIT_RESERVATION_MODE, "fixed5_overdraft");
  assert.equal(
    configured.YOOKASSA_FISCAL_PROFILE,
    "citygo_service_full_payment_v1",
  );
  assert.equal(configured.SMS_RU_MODE, "disabled");
  assert.throws(() => spec(value, legacyMarker), /Invalid mounted/);
  assert.throws(() => spec(finite), /Invalid mounted/);
  for (const key of [
    "PHONE_SMS_GLOBAL_DAILY_LIMIT",
    "PHONE_SMS_GLOBAL_TOTAL_LIMIT",
  ])
    for (const invalid of [
      "0",
      "1",
      "100000",
      "01",
      "-1",
      "Infinity",
      "NaN",
      "UNLIMITED",
      " unlimited",
      "unlimited ",
      "unlimited\n",
      "unlimited\0",
      "unlimited\u200b",
      "unlіmited",
      0,
      1,
      true,
      false,
      null,
      {},
      [],
      ["unlimited"],
    ])
      assert.throws(
        () => spec({ ...value, [key]: invalid }),
        /Invalid mounted/,
      );
  for (const mode of ["web", "worker", "migrate", "migrate-release"])
    assert.throws(
      () => spec(value, marker, mode),
      /Invalid container AI profile/,
    );
  for (const [oldMarker, file] of [
    ["routerai-credit-v1", "routerai-profile.fixture.json"],
    ["routerai-citygo-10x-v1", "routerai-citygo-10x-profile.fixture.json"],
    ...liveMountedProfiles.filter(([m]) => m !== marker),
  ]) {
    assert.doesNotThrow(() => spec(read(file), oldMarker));
    assert.throws(() => spec(value, oldMarker), /Invalid mounted/);
  }
  for (const key of [
    "LLM_USER_DAILY_REQUEST_LIMIT",
    "LLM_GLOBAL_DAILY_REQUEST_LIMIT",
    "LLM_USER_DAILY_ATTEMPT_LIMIT",
    "LLM_GLOBAL_DAILY_ATTEMPT_LIMIT",
  ])
    assert.throws(
      () => spec({ ...value, [key]: "unlimited" }),
      /Invalid mounted/,
    );
});

test("v12 assistant modes require their own mounted notice and production bundle without new credentials", (t) => {
  const directory = fixture(t);
  const marker =
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-v1";
  const prior =
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-v1";
  const read = (suffix) =>
    JSON.parse(
      readFileSync(
        join(
          root,
          "deploy/fixtures",
          `routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited${suffix}-profile.fixture.json`,
        ),
        "utf8",
      ),
    );
  const value = read("-assistant-modes"),
    legacy = read("");
  const additions = [
    "AI_ASSISTANT_MODES",
    "AI_MAXIMUM_REASONING_EFFORT",
    "AI_MODES_DATA_NOTICE",
    "AI_MODES_PRODUCTION_POLICY_ID",
  ];
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(value).filter(([key]) => !additions.includes(key)),
    ),
    legacy,
  );
  const spec = (data, profile = marker, mode = "api", ambient = {}) => {
    writeFileSync(join(directory, "api.json"), JSON.stringify(data));
    return containerSpec(
      mode,
      {
        CITYGO_MOUNTED_CONFIG: "1",
        CITYGO_AI_PROFILE: profile,
        LLM_PROVIDER: "routerai",
        ...ambient,
      },
      directory,
      directory,
    );
  };
  const configured = spec(value).env;
  assert.equal(configured.AI_ASSISTANT_MODES, "enabled");
  assert.equal(configured.AI_MAXIMUM_REASONING_EFFORT, "medium");
  assert.equal(
    configured.AI_MODES_PRODUCTION_POLICY_ID,
    value.AI_MODES_PRODUCTION_POLICY_ID,
  );
  assert.equal(configured.AI_CREDIT_RESERVATION_MODE, "fixed5_overdraft");
  assert.equal(configured.AI_CREDIT_MODE, "routerai_citygo_10x");
  assert.equal(
    configured.YOOKASSA_FISCAL_PROFILE,
    "citygo_service_full_payment_v1",
  );
  assert.equal(configured.PHONE_VERIFICATION_MODE, "prosto_sms");
  assert.equal(configured.PHONE_SMS_GLOBAL_TOTAL_LIMIT, "unlimited");
  assert.equal(configured.GIGACHAT_CREDENTIALS, undefined);
  assert.equal(configured.AI_MINIMUM_FIXED_FEE, undefined);
  for (const key of additions) {
    const missing = { ...value };
    delete missing[key];
    assert.throws(() => spec(missing), /Invalid mounted/);
    assert.throws(
      () => spec(value, marker, "api", { [key]: value[key] }),
      /Invalid mounted verification/,
    );
    assert.throws(
      () => spec(legacy, prior, "api", { [key]: value[key] }),
      /Invalid mounted verification/,
    );
  }
  for (const change of [
    { AI_ASSISTANT_MODES: "disabled" },
    { AI_MAXIMUM_REASONING_EFFORT: "high" },
    { AI_MODES_PRODUCTION_POLICY_ID: "b".repeat(63) },
    { AI_MODES_PRODUCTION_POLICY_ID: "B".repeat(64) },
    { AI_MODES_DATA_NOTICE: "" },
    { AI_MODES_DATA_NOTICE: "line\nextra" },
    { AI_MODES_DATA_NOTICE: "x".repeat(4001) },
    { AI_MODES_DATA_NOTICE: "😀".repeat(2001) },
    { GIGACHAT_CREDENTIALS: "synthetic-forbidden" },
    { AI_MINIMUM_FIXED_FEE: "enabled" },
    { OPENAI_API_KEY: "synthetic-forbidden" },
    { AI_MODES_ENDPOINT: "https://invalid.test" },
    { PHONE_SMS_GLOBAL_DAILY_LIMIT: "1" },
    { AI_CREDIT_MODE: "routerai_at_cost" },
    { YOOKASSA_FISCAL_PROFILE: "disabled" },
  ])
    assert.throws(() => spec({ ...value, ...change }), /Invalid mounted/);
  for (const mode of ["web", "worker", "migrate", "migrate-release"])
    assert.throws(
      () => spec(value, marker, mode),
      /Invalid container AI profile/,
    );
  assert.throws(() => spec(value, prior), /Invalid mounted/);
  assert.throws(() => spec(legacy), /Invalid mounted/);
  assert.doesNotThrow(() => spec(legacy, prior));
});

test("v13 fixes the Ultra/PERS flat3 transport and preserves every prior mounted profile", (t) => {
  const directory = fixture(t);
  const marker =
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-gigachat-flat3-v1";
  const prior =
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-v1";
  const read = (name) =>
    JSON.parse(readFileSync(join(root, "deploy/fixtures", name), "utf8"));
  const priorFile =
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-profile.fixture.json";
  const value = read(
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-gigachat-flat3-profile.fixture.json",
  );
  const legacy = read(priorFile);
  const newKeys = [
    "AI_MINIMUM_FIXED_FEE",
    "GIGACHAT_MODEL",
    "GIGACHAT_SCOPE",
    "GIGACHAT_CA_BUNDLE_FILE",
    "LLM_REQUEST_TIMEOUT_MS",
    "GIGACHAT_CREDENTIALS",
  ];
  assert.deepEqual(
    {
      ...Object.fromEntries(
        Object.entries(value).filter(([key]) => !newKeys.includes(key)),
      ),
      AI_MODES_DATA_NOTICE: legacy.AI_MODES_DATA_NOTICE,
    },
    legacy,
  );
  const certDirectory = join(directory, "certs");
  mkdirSync(certDirectory);
  const certFile = join(certDirectory, "russian-trusted-root.crt");
  const certificate = readFileSync(
    join(root, "deploy/certificates/russian-trusted-root.crt"),
  );
  writeFileSync(certFile, certificate);
  const spec = (data, profile = marker, mode = "api", ambient = {}) => {
    writeFileSync(join(directory, "api.json"), JSON.stringify(data));
    return containerSpec(
      mode,
      {
        CITYGO_MOUNTED_CONFIG: "1",
        CITYGO_AI_PROFILE: profile,
        LLM_PROVIDER: "routerai",
        ...ambient,
      },
      directory,
      directory,
    );
  };
  const env = spec(value).env;
  for (const [key, setting] of Object.entries(value))
    assert.equal(env[key], setting);
  assert.equal(env.NODE_ENV, "production");
  assert.equal(env.AI_MINIMUM_FIXED_FEE, "enabled");
  assert.equal(env.AI_CREDIT_MODE, "routerai_citygo_10x");
  assert.equal(env.AI_CREDIT_RESERVATION_MODE, "fixed5_overdraft");
  assert.equal(env.YOOKASSA_MODE, "live");
  assert.equal(env.YOOKASSA_FISCAL_PROFILE, "citygo_service_full_payment_v1");
  assert.equal(env.EMAIL_REGISTRATION_MODE, "required");
  assert.equal(env.PHONE_VERIFICATION_MODE, "prosto_sms");
  assert.equal(env.PHONE_SMS_GLOBAL_DAILY_LIMIT, "unlimited");
  assert.equal(env.PHONE_SMS_GLOBAL_TOTAL_LIMIT, "unlimited");
  assert.equal(env.LLM_REQUEST_TIMEOUT_MS, "60000");
  assert.equal(env.GIGACHAT_MODEL, "GigaChat-3-Ultra");
  assert.equal(env.GIGACHAT_SCOPE, "GIGACHAT_API_PERS");
  assert.equal(
    env.GIGACHAT_CA_BUNDLE_FILE,
    "/app/certs/russian-trusted-root.crt",
  );
  for (const key of Object.keys(value)) {
    const missing = { ...value };
    delete missing[key];
    assert.throws(() => spec(missing), /Invalid mounted/);
  }
  for (const change of [
    { AI_MINIMUM_FIXED_FEE: "disabled" },
    { AI_MINIMUM_FIXED_FEE: "true" },
    { GIGACHAT_MODEL: "GigaChat-3-Pro" },
    { GIGACHAT_SCOPE: "GIGACHAT_API_B2B" },
    { GIGACHAT_CA_BUNDLE_FILE: "/tmp/unreviewed.pem" },
    { GIGACHAT_CA_BUNDLE_FILE: "https://unreviewed.test/ca.crt" },
    { LLM_REQUEST_TIMEOUT_MS: "60001" },
    { LLM_REQUEST_TIMEOUT_MS: "59999" },
    { LLM_REQUEST_TIMEOUT_MS: "unlimited" },
    { LLM_MAX_OUTPUT_TOKENS: "500" },
    { GIGACHAT_BASE_URL: "https://unreviewed.test" },
    { GIGACHAT_AUTH_URL: "https://unreviewed.test/oauth" },
    { NODE_TLS_REJECT_UNAUTHORIZED: "0" },
    { NODE_EXTRA_CA_CERTS: "/tmp/unreviewed.pem" },
    { HTTP_PROXY: "http://unreviewed.test" },
    { HTTPS_PROXY: "http://unreviewed.test" },
    { AI_MAXIMUM_REASONING_EFFORT: "high" },
    { AI_MODES_PRODUCTION_POLICY_ID: "B".repeat(64) },
    { AI_MODES_DATA_NOTICE: "" },
    { AI_CREDIT_MODE: "disabled" },
    { AI_CREDIT_RESERVATION_MODE: "full" },
    { YOOKASSA_FISCAL_PROFILE: "disabled" },
    { PHONE_SMS_GLOBAL_TOTAL_LIMIT: "1" },
    { OPENAI_API_KEY: "synthetic-forbidden" },
  ])
    assert.throws(() => spec({ ...value, ...change }), /Invalid mounted/);
  const encode = (data) => Buffer.from(data).toString("base64");
  for (const credentials of [
    "",
    "synthetic-not-base64",
    "Basic " + value.GIGACHAT_CREDENTIALS,
    value.GIGACHAT_CREDENTIALS + "=",
    "YTpzZWNyZXR=",
    encode("missing-colon"),
    encode(":secret"),
    encode("client:"),
    encode("client with space:secret"),
    encode("клиент:secret"),
    encode("client:секрет"),
    encode("client:secret\n"),
    encode("client:secret\0"),
    encode("client:secret\u007f"),
    encode("client:secret with space"),
    encode("x".repeat(201) + ":secret"),
    "A".repeat(4097),
    0,
    true,
    null,
    [],
    {},
  ])
    assert.throws(
      () => spec({ ...value, GIGACHAT_CREDENTIALS: credentials }),
      (error) => {
        assert.match(error.message, /Invalid mounted/);
        assert.doesNotMatch(error.message, /synthetic|client|secret|base64/i);
        return true;
      },
    );
  for (const decoded of [
    "a:s",
    "client:secret:with:colon",
    "x".repeat(200) + ":~",
  ])
    assert.equal(
      spec({ ...value, GIGACHAT_CREDENTIALS: encode(decoded) }).env
        .GIGACHAT_CREDENTIALS,
      encode(decoded),
    );
  const unpadded = value.GIGACHAT_CREDENTIALS.replace(/=+$/, "");
  assert.equal(
    spec({ ...value, GIGACHAT_CREDENTIALS: unpadded }).env.GIGACHAT_CREDENTIALS,
    unpadded,
  );
  for (const mode of ["web", "worker", "migrate", "migrate-release"])
    assert.throws(
      () => spec(value, marker, mode),
      /Invalid container AI profile/,
    );
  for (const [oldMarker, file] of [
    ["routerai-credit-v1", "routerai-profile.fixture.json"],
    ["routerai-citygo-10x-v1", "routerai-citygo-10x-profile.fixture.json"],
    ...liveMountedProfiles.map(([oldMarker, file]) => [oldMarker, file]),
    [prior, priorFile],
  ]) {
    const old = read(file);
    assert.doesNotThrow(() => spec(old, oldMarker));
    assert.throws(() => spec(value, oldMarker), /Invalid mounted/);
    assert.throws(() => spec(old), /Invalid mounted/);
    for (const key of newKeys)
      assert.throws(
        () => spec({ ...old, [key]: value[key] }, oldMarker),
        /Invalid mounted/,
      );
    assert.throws(
      () => spec(old, oldMarker, "api", { AI_MINIMUM_FIXED_FEE: "enabled" }),
      /Invalid mounted verification/,
    );
  }
  for (const key of newKeys)
    assert.throws(
      () => spec(value, marker, "api", { [key]: value[key] }),
      /Invalid (?:mounted|container AI)/,
    );
  for (const scope of ["web", "build", "mobile", "worker", "migrator"]) {
    const isolated = serviceEnv(scope, {
      directory,
      inherited: env,
      loadFiles: false,
    });
    for (const key of newKeys) assert.equal(isolated[key], undefined);
  }
  const isolated = spec(value, marker, "api", {
    NODE_TLS_REJECT_UNAUTHORIZED: "0",
    NODE_EXTRA_CA_CERTS: "/tmp/unreviewed.pem",
    HTTP_PROXY: "http://unreviewed.test",
    HTTPS_PROXY: "http://unreviewed.test",
  }).env;
  for (const key of [
    "NODE_TLS_REJECT_UNAUTHORIZED",
    "NODE_EXTRA_CA_CERTS",
    "HTTP_PROXY",
    "HTTPS_PROXY",
  ])
    assert.equal(isolated[key], undefined);
  rmSync(certFile);
  assert.throws(() => spec(value), /Invalid mounted/);
  assert.doesNotThrow(() => spec(legacy, prior));
  writeFileSync(certFile, "unreviewed certificate bytes");
  assert.throws(() => spec(value), /Invalid mounted/);
  writeFileSync(certFile, certificate);
  assert.doesNotThrow(() => spec(value));
});

test("v14 explicitly mounts postpay while every legacy profile keeps its exact billing keys", (t) => {
  const directory = fixture(t);
  const marker = "postpay-actual-v1";
  const prior =
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-gigachat-flat3-v1";
  const read = (file) =>
    JSON.parse(readFileSync(join(root, "deploy/fixtures", file), "utf8"));
  const legacy = read(
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-gigachat-flat3-profile.fixture.json",
  );
  const additions = {
    AI_CUSTOMER_BILLING_MODE: "postpay_actual_v1",
    AI_REQUEST_COST_LIMIT_MODE: "operator_ceiling",
  };
  const value = { ...legacy, ...additions };
  mkdirSync(join(directory, "certs"));
  copyFileSync(
    join(root, "deploy/certificates/russian-trusted-root.crt"),
    join(directory, "certs/russian-trusted-root.crt"),
  );
  const spec = (data, profile = marker, mode = "api", ambient = {}) => {
    writeFileSync(join(directory, "api.json"), JSON.stringify(data));
    return containerSpec(
      mode,
      {
        CITYGO_MOUNTED_CONFIG: "1",
        CITYGO_AI_PROFILE: profile,
        LLM_PROVIDER: "routerai",
        ...ambient,
      },
      directory,
      directory,
    );
  };
  const env = spec(value).env;
  for (const [key, setting] of Object.entries(value))
    assert.equal(env[key], setting);
  assert.equal(env.AI_MINIMUM_FIXED_FEE, "enabled");
  assert.equal(env.YOOKASSA_FISCAL_PROFILE, "citygo_service_full_payment_v1");
  assert.equal(env.PHONE_VERIFICATION_MODE, "prosto_sms");
  for (const key of Object.keys(value)) {
    const missing = { ...value };
    delete missing[key];
    assert.throws(() => spec(missing), /Invalid mounted/);
  }
  for (const change of [
    { AI_CUSTOMER_BILLING_MODE: "legacy" },
    { AI_CUSTOMER_BILLING_MODE: "postpay" },
    { AI_REQUEST_COST_LIMIT_MODE: "user_balance" },
    { AI_ASSISTANT_MODES: "disabled" },
    { AI_MINIMUM_FIXED_FEE: "disabled" },
    { AI_CREDIT_RESERVATION_MODE: "full" },
    { AI_CREDIT_MODE: "routerai_at_cost" },
    { YOOKASSA_FISCAL_PROFILE: "disabled" },
    { PHONE_SMS_GLOBAL_TOTAL_LIMIT: "1" },
    { OPENAI_API_KEY: "synthetic-forbidden" },
  ])
    assert.throws(() => spec({ ...value, ...change }), /Invalid mounted/);
  for (const [oldMarker, file] of [
    ["routerai-credit-v1", "routerai-profile.fixture.json"],
    ["routerai-citygo-10x-v1", "routerai-citygo-10x-profile.fixture.json"],
    ...liveMountedProfiles.map(([oldMarker, file]) => [oldMarker, file]),
    [
      "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-v1",
      "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-profile.fixture.json",
    ],
    [
      prior,
      "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-gigachat-flat3-profile.fixture.json",
    ],
  ]) {
    const old = read(file);
    assert.doesNotThrow(() => spec(old, oldMarker));
    assert.throws(() => spec(value, oldMarker), /Invalid mounted/);
    assert.throws(() => spec(old), /Invalid mounted/);
    for (const [key, setting] of Object.entries(additions)) {
      assert.throws(
        () => spec({ ...old, [key]: setting }, oldMarker),
        /Invalid mounted/,
      );
      assert.throws(
        () => spec(old, oldMarker, "api", { [key]: setting }),
        /Invalid mounted verification/,
      );
    }
  }
  for (const [key, setting] of Object.entries(additions))
    assert.throws(
      () => spec(value, marker, "api", { [key]: setting }),
      /Invalid mounted verification/,
    );
  for (const mode of ["web", "worker", "migrate", "migrate-release"])
    assert.throws(
      () => spec(value, marker, mode),
      /Invalid container AI profile/,
    );
  for (const scope of ["web", "build", "mobile", "worker", "migrator"])
    for (const key of Object.keys(additions))
      assert.equal(
        serviceEnv(scope, { directory, inherited: env, loadFiles: false })[key],
        undefined,
      );
});

test("v15 mounts only the explicit 64 KiB context profile while v14 keeps 8 KiB", (t) => {
  const directory = fixture(t);
  const marker = "postpay-context64-v1";
  const read = (file) =>
    JSON.parse(readFileSync(join(root, "deploy/fixtures", file), "utf8"));
  const value = read("postpay-context64-profile.fixture.json");
  const v13 = read(
    "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-gigachat-flat3-profile.fixture.json",
  );
  const v14 = {
    ...v13,
    AI_CUSTOMER_BILLING_MODE: "postpay_actual_v1",
    AI_REQUEST_COST_LIMIT_MODE: "operator_ceiling",
  };
  assert.deepEqual(value, { ...v14, LLM_MAX_INPUT_BYTES: "65536" });
  mkdirSync(join(directory, "certs"));
  copyFileSync(
    join(root, "deploy/certificates/russian-trusted-root.crt"),
    join(directory, "certs/russian-trusted-root.crt"),
  );
  const spec = (data, profile = marker, mode = "api", ambient = {}) => {
    writeFileSync(join(directory, "api.json"), JSON.stringify(data));
    return containerSpec(
      mode,
      {
        CITYGO_MOUNTED_CONFIG: "1",
        CITYGO_AI_PROFILE: profile,
        LLM_PROVIDER: "routerai",
        ...ambient,
      },
      directory,
      directory,
    );
  };
  const env = spec(value).env;
  for (const [key, setting] of Object.entries(value))
    assert.equal(env[key], setting);
  assert.equal(env.ROUTERAI_MAX_OUTPUT_TOKENS, "4096");
  assert.equal(env.AI_MAXIMUM_REASONING_EFFORT, "medium");
  assert.equal(env.AI_MINIMUM_FIXED_FEE, "enabled");
  assert.equal(env.YOOKASSA_FISCAL_PROFILE, "citygo_service_full_payment_v1");
  assert.equal(env.PHONE_VERIFICATION_MODE, "prosto_sms");
  for (const key of Object.keys(value)) {
    const missing = { ...value };
    delete missing[key];
    assert.throws(() => spec(missing), /Invalid mounted/);
  }
  for (const change of [
    { LLM_MAX_INPUT_BYTES: "8192" },
    { LLM_MAX_INPUT_BYTES: "65535" },
    { LLM_MAX_INPUT_BYTES: "65537" },
    { LLM_MAX_INPUT_BYTES: "64000" },
    { ROUTERAI_MAX_OUTPUT_TOKENS: "8192" },
    { AI_MAXIMUM_REASONING_EFFORT: "high" },
    { AI_CUSTOMER_BILLING_MODE: "legacy" },
    { AI_REQUEST_COST_LIMIT_MODE: "user_balance" },
    { AI_ASSISTANT_MODES: "disabled" },
    { AI_MINIMUM_FIXED_FEE: "disabled" },
    { YOOKASSA_FISCAL_PROFILE: "disabled" },
    { PHONE_SMS_GLOBAL_TOTAL_LIMIT: "1" },
    { OPENAI_API_KEY: "synthetic-forbidden" },
  ])
    assert.throws(() => spec({ ...value, ...change }), /Invalid mounted/);
  assert.equal(spec(v14, "postpay-actual-v1").env.LLM_MAX_INPUT_BYTES, "8192");
  assert.throws(() => spec(value, "postpay-actual-v1"), /Invalid mounted/);
  assert.throws(() => spec(v14), /Invalid mounted/);
  for (const [oldMarker, file] of [
    ["routerai-credit-v1", "routerai-profile.fixture.json"],
    ["routerai-citygo-10x-v1", "routerai-citygo-10x-profile.fixture.json"],
    ...liveMountedProfiles.map(([oldMarker, file]) => [oldMarker, file]),
    [
      "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-v1",
      "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-profile.fixture.json",
    ],
    [
      "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-gigachat-flat3-v1",
      "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-gigachat-flat3-profile.fixture.json",
    ],
  ]) {
    const old = read(file);
    assert.doesNotThrow(() => spec(old, oldMarker));
    assert.throws(() => spec(value, oldMarker), /Invalid mounted/);
    assert.throws(() => spec(old), /Invalid mounted/);
  }
  for (const [key, setting] of Object.entries({
    LLM_MAX_INPUT_BYTES: "65536",
    AI_CUSTOMER_BILLING_MODE: "postpay_actual_v1",
    AI_REQUEST_COST_LIMIT_MODE: "operator_ceiling",
  }))
    assert.throws(
      () => spec(value, marker, "api", { [key]: setting }),
      /Invalid (?:mounted|container AI)/,
    );
  for (const mode of ["web", "worker", "migrate", "migrate-release"])
    assert.throws(
      () => spec(value, marker, mode),
      /Invalid container AI profile/,
    );
  for (const scope of ["web", "build", "mobile", "worker", "migrator"])
    for (const key of ["LLM_MAX_INPUT_BYTES", "AI_CUSTOMER_BILLING_MODE"])
      assert.equal(
        serviceEnv(scope, { directory, inherited: env, loadFiles: false })[key],
        undefined,
      );
});

test("v16 requires its explicit memory profile without changing legacy profiles or scoped secrets", (t) => {
  const directory = fixture(t);
  const read = (file) =>
    JSON.parse(readFileSync(join(root, "deploy/fixtures", file), "utf8"));
  const marker = "postpay-memory-v1";
  const value = read("postpay-memory-profile.fixture.json");
  const previous = read("postpay-context64-profile.fixture.json");
  const additions = {
    LLM_MAX_INPUT_BYTES: "8388608",
    AI_CONTEXT_STRATEGY: "model_window_memory_v1",
  };
  assert.deepEqual(value, { ...previous, ...additions });
  mkdirSync(join(directory, "certs"));
  copyFileSync(
    join(root, "deploy/certificates/russian-trusted-root.crt"),
    join(directory, "certs/russian-trusted-root.crt"),
  );
  const spec = (data, profile = marker, mode = "api", ambient = {}) => {
    writeFileSync(join(directory, "api.json"), JSON.stringify(data));
    return containerSpec(
      mode,
      {
        CITYGO_MOUNTED_CONFIG: "1",
        CITYGO_AI_PROFILE: profile,
        LLM_PROVIDER: "routerai",
        ...ambient,
      },
      directory,
      directory,
    );
  };
  const env = spec(value).env;
  for (const [key, setting] of Object.entries(value))
    assert.equal(env[key], setting);
  for (const key of Object.keys(value)) {
    const missing = { ...value };
    delete missing[key];
    assert.throws(() => spec(missing), /Invalid mounted/);
  }
  for (const change of [
    { LLM_MAX_INPUT_BYTES: "65536" },
    { LLM_MAX_INPUT_BYTES: "8388607" },
    { LLM_MAX_INPUT_BYTES: "8388609" },
    { AI_CONTEXT_STRATEGY: "legacy" },
    { AI_CONTEXT_STRATEGY: "unlimited" },
    { AI_CUSTOMER_BILLING_MODE: "legacy" },
    { AI_REQUEST_COST_LIMIT_MODE: "user_balance" },
    { AI_ASSISTANT_MODES: "disabled" },
    { AI_MINIMUM_FIXED_FEE: "disabled" },
    { ROUTERAI_MAX_OUTPUT_TOKENS: "8192" },
    { AI_MAXIMUM_REASONING_EFFORT: "high" },
    { YOOKASSA_FISCAL_PROFILE: "disabled" },
    { PHONE_SMS_GLOBAL_TOTAL_LIMIT: "1" },
    { OPENAI_API_KEY: "synthetic-forbidden" },
  ])
    assert.throws(() => spec({ ...value, ...change }), /Invalid mounted/);
  for (const [oldMarker, file, override] of [
    ["routerai-credit-v1", "routerai-profile.fixture.json"],
    ["routerai-citygo-10x-v1", "routerai-citygo-10x-profile.fixture.json"],
    ...liveMountedProfiles.map(([oldMarker, file]) => [oldMarker, file]),
    [
      "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-v1",
      "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-profile.fixture.json",
    ],
    [
      "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-gigachat-flat3-v1",
      "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-gigachat-flat3-profile.fixture.json",
    ],
    [
      "postpay-actual-v1",
      "postpay-context64-profile.fixture.json",
      { LLM_MAX_INPUT_BYTES: "8192" },
    ],
    ["postpay-context64-v1", "postpay-context64-profile.fixture.json"],
  ]) {
    const old = { ...read(file), ...override };
    assert.doesNotThrow(() => spec(old, oldMarker));
    assert.throws(() => spec(value, oldMarker), /Invalid mounted/);
    assert.throws(() => spec(old), /Invalid mounted/);
    assert.throws(
      () =>
        spec(
          { ...old, AI_CONTEXT_STRATEGY: additions.AI_CONTEXT_STRATEGY },
          oldMarker,
        ),
      /Invalid mounted/,
    );
    assert.throws(
      () =>
        spec(old, oldMarker, "api", {
          AI_CONTEXT_STRATEGY: additions.AI_CONTEXT_STRATEGY,
        }),
      /Invalid mounted verification/,
    );
  }
  for (const [key, setting] of Object.entries(additions))
    assert.throws(
      () => spec(value, marker, "api", { [key]: setting }),
      /Invalid (?:mounted|container AI)/,
    );
  for (const mode of ["web", "worker", "migrate", "migrate-release"])
    assert.throws(
      () => spec(value, marker, mode),
      /Invalid container AI profile/,
    );
  for (const scope of ["web", "build", "mobile", "worker", "migrator"])
    for (const key of Object.keys(additions))
      assert.equal(
        serviceEnv(scope, { directory, inherited: env, loadFiles: false })[key],
        undefined,
      );
});

test("v17 native search is separately mounted and cannot enter an older profile or ambient scope", (t) => {
  const directory = fixture(t);
  const read = (file) =>
    JSON.parse(readFileSync(join(root, "deploy/fixtures", file), "utf8"));
  const marker = "postpay-native-search-v1";
  const value = read("postpay-native-search-profile.fixture.json");
  const previous = read("postpay-memory-profile.fixture.json");
  assert.deepEqual(value, {
    ...previous,
    AI_MAXIMUM_WEB_SEARCH: "routerai_native_postpay_v1",
    AI_MODES_DATA_NOTICE:
      "Synthetic offline native-web-search production-profile fixture only, not an operator notice or release approval. No provider requests or customer charges are permitted.",
  });
  mkdirSync(join(directory, "certs"));
  copyFileSync(
    join(root, "deploy/certificates/russian-trusted-root.crt"),
    join(directory, "certs/russian-trusted-root.crt"),
  );
  const spec = (data, profile = marker, mode = "api", ambient = {}) => {
    writeFileSync(join(directory, "api.json"), JSON.stringify(data));
    return containerSpec(
      mode,
      {
        CITYGO_MOUNTED_CONFIG: "1",
        CITYGO_AI_PROFILE: profile,
        LLM_PROVIDER: "routerai",
        ...ambient,
      },
      directory,
      directory,
    );
  };
  const env = spec(value).env;
  for (const [key, setting] of Object.entries(value))
    assert.equal(env[key], setting);
  for (const key of Object.keys(value)) {
    const missing = { ...value };
    delete missing[key];
    assert.throws(() => spec(missing), /Invalid mounted/);
  }
  for (const change of [
    { AI_MAXIMUM_WEB_SEARCH: "disabled" },
    { AI_MAXIMUM_WEB_SEARCH: "routerai_native_candidate_v1" },
    { AI_MAXIMUM_WEB_SEARCH: "routerai_native_postpay_test_v1" },
    { AI_MAXIMUM_WEB_SEARCH: "unknown" },
    { AI_CONTEXT_STRATEGY: "legacy" },
    { LLM_MAX_INPUT_BYTES: "65536" },
    { AI_CUSTOMER_BILLING_MODE: "legacy" },
    { AI_REQUEST_COST_LIMIT_MODE: "user_balance" },
    { AI_CREDIT_RESERVATION_MODE: "full" },
    { AI_MINIMUM_FIXED_FEE: "disabled" },
    { AI_MAXIMUM_REASONING_EFFORT: "high" },
    { ROUTERAI_MAX_OUTPUT_TOKENS: "8192" },
    { YOOKASSA_FISCAL_PROFILE: "disabled" },
    { PHONE_SMS_GLOBAL_TOTAL_LIMIT: "1" },
    { OPENAI_API_KEY: "synthetic-forbidden" },
  ])
    assert.throws(() => spec({ ...value, ...change }), /Invalid mounted/);
  for (const [oldMarker, file, override] of [
    ["routerai-credit-v1", "routerai-profile.fixture.json"],
    ["routerai-citygo-10x-v1", "routerai-citygo-10x-profile.fixture.json"],
    ...liveMountedProfiles.map(([oldMarker, file]) => [oldMarker, file]),
    [
      "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-v1",
      "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-profile.fixture.json",
    ],
    [
      "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-gigachat-flat3-v1",
      "routerai-citygo-10x-yookassa-live-cn-fiscal-overdraft-postbox-email-prostosms-unlimited-assistant-modes-gigachat-flat3-profile.fixture.json",
    ],
    [
      "postpay-actual-v1",
      "postpay-context64-profile.fixture.json",
      { LLM_MAX_INPUT_BYTES: "8192" },
    ],
    ["postpay-context64-v1", "postpay-context64-profile.fixture.json"],
    ["postpay-memory-v1", "postpay-memory-profile.fixture.json"],
  ]) {
    const old = { ...read(file), ...override };
    assert.doesNotThrow(() => spec(old, oldMarker));
    assert.throws(() => spec(value, oldMarker), /Invalid mounted/);
    assert.throws(
      () =>
        spec(
          { ...old, AI_MAXIMUM_WEB_SEARCH: value.AI_MAXIMUM_WEB_SEARCH },
          oldMarker,
        ),
      /Invalid mounted/,
    );
    assert.throws(
      () =>
        spec(old, oldMarker, "api", {
          AI_MAXIMUM_WEB_SEARCH: value.AI_MAXIMUM_WEB_SEARCH,
        }),
      /Invalid mounted verification/,
    );
  }
  assert.throws(() => spec(previous), /Invalid mounted/);
  assert.throws(
    () =>
      spec(value, marker, "api", {
        AI_MAXIMUM_WEB_SEARCH: value.AI_MAXIMUM_WEB_SEARCH,
      }),
    /Invalid mounted verification/,
  );
  for (const mode of ["web", "worker", "migrate", "migrate-release"])
    assert.throws(
      () => spec(value, marker, mode),
      /Invalid container AI profile/,
    );
  for (const scope of ["web", "build", "mobile", "worker", "migrator"])
    assert.equal(
      serviceEnv(scope, { directory, inherited: env, loadFiles: false })
        .AI_MAXIMUM_WEB_SEARCH,
      undefined,
    );
});

test("v18 mounts only a valid MAX bot token without widening v17", (t) => {
  const directory = fixture(t);
  const oldMarker = "postpay-native-search-v1";
  const marker = "postpay-native-search-max-v1";
  const key = "MAX_MINI_APP_BOT_TOKEN";
  const telegramKey = "TELEGRAM_MINI_APP_BOT_TOKEN";
  const baseline = JSON.parse(
    readFileSync(
      join(root, "deploy/fixtures/postpay-native-search-profile.fixture.json"),
      "utf8",
    ),
  );
  mkdirSync(join(directory, "certs"));
  copyFileSync(
    join(root, "deploy/certificates/russian-trusted-root.crt"),
    join(directory, "certs/russian-trusted-root.crt"),
  );
  const spec = (data, profile = marker, mode = "api", ambient = {}) => {
    writeFileSync(join(directory, "api.json"), JSON.stringify(data));
    return containerSpec(
      mode,
      {
        CITYGO_MOUNTED_CONFIG: "1",
        CITYGO_AI_PROFILE: profile,
        LLM_PROVIDER: "routerai",
        ...ambient,
      },
      directory,
      directory,
    );
  };
  const token = "offline-synthetic-max-token";
  const mounted = { ...baseline, [key]: token };
  const env = spec(mounted).env;
  assert.equal(env[key], token);
  assert.equal(env.MAX_AI_CHAT_MODE, undefined);
  const chatProfile = "postpay-native-search-max-chat-v1";
  assert.deepEqual(spec(mounted, chatProfile).env, {
    ...env,
    MAX_AI_CHAT_MODE: "postpay_actual_v1",
  });
  assert.throws(() => spec(baseline, chatProfile), /Invalid mounted/);
  assert.throws(
    () =>
      spec(mounted, marker, "api", { MAX_AI_CHAT_MODE: "postpay_actual_v1" }),
    /dedicated API profile/,
  );
  assert.equal(env[telegramKey], undefined);
  for (const [name, value] of Object.entries(baseline))
    assert.equal(env[name], value);
  assert.equal(spec(baseline, oldMarker).env[key], undefined);
  assert.throws(() => spec(mounted, oldMarker), /Invalid mounted/);
  assert.throws(() => spec(baseline), /Invalid mounted/);
  assert.throws(
    () => spec({ ...mounted, [telegramKey]: token }),
    /Invalid mounted/,
  );
  for (const invalid of [
    "",
    "x".repeat(15),
    "x".repeat(513),
    `${token} `,
    `${token}\u00e9`,
    `${token}\n`,
  ])
    assert.throws(
      () => spec({ ...mounted, [key]: invalid }),
      /Invalid mounted/,
    );
  for (const length of [16, 512])
    assert.equal(
      spec({ ...mounted, [key]: "x".repeat(length) }).env[key].length,
      length,
    );
  for (const mode of ["web", "worker", "migrate", "migrate-release"])
    assert.throws(
      () => spec(mounted, marker, mode),
      /Invalid container AI profile/,
    );
  for (const scope of ["web", "build", "mobile", "worker", "migrator"])
    assert.equal(
      serviceEnv(scope, { directory, inherited: env, loadFiles: false })[key],
      undefined,
    );
});

test("all mounted profiles, including disabled, refuse ambient verification prefixes", (t) => {
  const directory = fixture(t);
  for (const mode of ["api", "worker", "migrate"])
    writeFileSync(
      join(directory, `${mode}.json`),
      JSON.stringify({ DATABASE_URL: db }),
    );
  for (const mode of ["api", "web", "worker", "migrate", "migrate-release"])
    for (const key of [
      "EMAIL_REGISTRATION_MODE",
      "EMAIL_UNREVIEWED",
      "POSTBOX_ACCESS_KEY_ID",
      "PHONE_VERIFICATION_MODE",
      "SMS_RU_MODE",
      "SMS_UNREVIEWED",
      "PROSTOSMS_MODE",
      "PROSTOSMS_API_KEY",
      "PROSTOSMS_UNREVIEWED",
      "AI_ASSISTANT_MODES",
      "AI_MINIMUM_FIXED_FEE",
      "AI_MAXIMUM_REASONING_EFFORT",
      "AI_MODES_DATA_NOTICE",
      "AI_MODES_PRODUCTION_POLICY_ID",
      "AI_CONTEXT_STRATEGY",
      "AI_MAXIMUM_WEB_SEARCH",
      "MAX_MINI_APP_BOT_TOKEN",
      "TELEGRAM_MINI_APP_BOT_TOKEN",
    ])
      assert.throws(
        () =>
          containerSpec(
            mode,
            {
              CITYGO_MOUNTED_CONFIG: "1",
              LLM_PROVIDER: "disabled",
              [key]: "synthetic-ambient-secret",
            },
            directory,
            directory,
          ),
        /Invalid mounted verification/,
      );
  for (const [marker, file] of [
    ["routerai-credit-v1", "routerai-profile.fixture.json"],
    ...liveMountedProfiles.map(([marker, file]) => [marker, file]),
  ]) {
    writeFileSync(
      join(directory, "api.json"),
      readFileSync(join(root, "deploy/fixtures", file)),
    );
    for (const prefix of ["EMAIL_", "POSTBOX_", "PHONE_", "SMS_", "PROSTOSMS_"])
      assert.throws(
        () =>
          containerSpec(
            "api",
            {
              CITYGO_MOUNTED_CONFIG: "1",
              CITYGO_AI_PROFILE: marker,
              LLM_PROVIDER: "routerai",
              [`${prefix}UNREVIEWED`]: "synthetic-ambient-secret",
            },
            directory,
            directory,
          ),
        /Invalid mounted verification/,
      );
  }
});

test("Nginx rendering rejects directives and sets bounded streaming/header rules", () => {
  for (const host of [
    "",
    "localhost",
    "127.0.0.1",
    "https://pilot.example.test",
    "*.example.test",
    "host.test;",
    "host.test\ninclude /tmp/evil;",
    "host.test:443",
  ])
    assert.throws(() => renderNginx(host));
  const config = renderNginx("pilot.example.test");
  assert.doesNotMatch(config, /__CITYGO_HOST__|proxy_add_x_forwarded_for/);
  assert.match(config, /proxy_set_header X-Forwarded-For \$remote_addr;/);
  assert.match(config, /proxy_read_timeout 300s;/);
  assert.match(config, /proxy_buffering off;/);
  assert.match(config, /proxy_next_upstream off;/);
  const next = readFileSync(join(root, "apps/web/next.config.mjs"), "utf8");
  assert.match(next, /proxyTimeout: 300000/);
});

test("container runtime ignores local env files and requires injected PostgreSQL for every DB mode", (t) => {
  const directory = fixture(t);
  for (const name of [".env", ".env.api", ".env.worker", ".env.migrator"])
    writeFileSync(
      join(directory, name),
      `DATABASE_URL=${db}\nOPENAI_API_KEY=never-load`,
    );
  for (const mode of ["api", "worker", "migrate", "migrate-release"]) {
    for (const DATABASE_URL of [
      undefined,
      "",
      "pglite://:memory:",
      "invalid-secret",
    ])
      assert.throws(
        () => containerSpec(mode, { DATABASE_URL }, directory),
        /injected PostgreSQL/,
      );
    const spec = containerSpec(
      mode,
      { DATABASE_URL: db, NODE_ENV: "development" },
      directory,
    );
    assert.equal(spec.env.NODE_ENV, "production");
    assert.equal(spec.env.OPENAI_API_KEY, undefined);
    assert.equal(spec.env.DATABASE_URL, db);
    assert.ok(!spec.args.some((arg) => /pnpm|build|tsx/.test(arg)));
  }
});

test("standalone routing flag is explicitly scoped and participates in build cache", (t) => {
  const directory = fixture(t);
  const injected = {
    CITYGO_WEB_STANDALONE: "1",
    API_INTERNAL_URL: "http://api:4000",
  };
  for (const scope of ["build", "web"])
    assert.equal(
      serviceEnv(scope, { directory, inherited: injected })
        .CITYGO_WEB_STANDALONE,
      "1",
    );
  for (const scope of ["api", "migrator", "worker", "test", "mobile"])
    assert.equal(
      serviceEnv(scope, { directory, inherited: injected })
        .CITYGO_WEB_STANDALONE,
      undefined,
    );
  const turbo = JSON.parse(readFileSync(join(root, "turbo.json"), "utf8"));
  assert.ok(
    turbo.tasks["@citygo/web#build"].env.includes("CITYGO_WEB_STANDALONE"),
  );
});

test("container commands and environment are closed allowlists", (t) => {
  const directory = fixture(t);
  const inherited = {
    DATABASE_URL: db,
    OPENAI_API_KEY: "test-secret",
    ADMIN_USER_IDS: "1",
    NODE_OPTIONS: "--require malicious",
    NODE_TLS_REJECT_UNAUTHORIZED: "0",
    HTTP_PROXY: "http://invalid",
    NEXT_PUBLIC_KEY: "test-secret",
    NODE_ENV: "test",
  };
  for (const mode of ["api", "web", "migrate", "migrate-release", "worker"]) {
    const { env } = containerSpec(mode, inherited, directory);
    assert.equal(env.NODE_ENV, "production");
    for (const key of [
      "NODE_OPTIONS",
      "NODE_TLS_REJECT_UNAUTHORIZED",
      "HTTP_PROXY",
      "NEXT_PUBLIC_KEY",
    ])
      assert.equal(env[key], undefined);
    if (mode !== "api") {
      assert.equal(env.OPENAI_API_KEY, undefined);
      assert.equal(env.ADMIN_USER_IDS, undefined);
    }
    if (mode === "web") {
      assert.equal(env.DATABASE_URL, undefined);
      assert.equal(env.HOSTNAME, "0.0.0.0");
    }
  }
  for (const mode of [
    "constructor",
    "__proto__",
    "sh",
    "migrate;echo secret",
    undefined,
  ])
    assert.throws(
      () => containerSpec(mode, inherited, directory),
      /Unknown container mode/,
    );
});

test("real container launcher runs ready code without pnpm and never passes AI secrets to jobs", (t) => {
  const directory = fixture(t);
  mkdirSync(join(directory, "scripts"));
  mkdirSync(join(directory, "node_modules/@citygo/db/dist"), {
    recursive: true,
  });
  for (const file of [
    "env.mjs",
    "process.mjs",
    "gigachat-ca.mjs",
    "container-runtime.mjs",
  ])
    copyFileSync(join(root, "scripts", file), join(directory, "scripts", file));
  writeFileSync(
    join(directory, "node_modules/@citygo/db/dist/cli.js"),
    `
    const assert = require('node:assert/strict');
    assert.equal(process.env.NODE_ENV, 'production');
    assert.equal(process.env.OPENAI_API_KEY, undefined);
    assert.equal(process.env.DATABASE_URL, ${JSON.stringify(db)});
    console.log('prebuilt migrator reached');
  `,
  );
  const result = spawnSync(
    process.execPath,
    [join(directory, "scripts/container-runtime.mjs"), "migrate"],
    {
      cwd: directory,
      encoding: "utf8",
      timeout: 10000,
      windowsHide: true,
      env: {
        ...serviceEnv("test", { directory }),
        DATABASE_URL: db,
        OPENAI_API_KEY: "do-not-leak",
      },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /prebuilt migrator reached/);
  assert.doesNotMatch(result.stdout + result.stderr, /do-not-leak/);
});

test("context audit rejects nested secret files and synthetic secret content", (t) => {
  const directory = fixture(t);
  const run = () =>
    spawnSync(
      process.execPath,
      [join(root, "scripts/check-container-context.mjs"), directory],
      {
        encoding: "utf8",
        timeout: 10000,
        windowsHide: true,
        env: serviceEnv("test", { directory }),
      },
    );
  assert.equal(run().status, 0);
  const nested = join(directory, "apps");
  mkdirSync(nested);
  writeFileSync(join(nested, ".env.api"), "OPENAI_API_KEY=do-not-print");
  assert.equal(run().status, 1);
  rmSync(join(nested, ".env.api"));
  writeFileSync(
    join(nested, "source.txt"),
    "citygo-container-context-canary-20260923",
  );
  const result = run();
  assert.equal(result.status, 1);
  assert.doesNotMatch(
    result.stderr,
    /do-not-print|citygo-container-context-canary-20260923/,
  );
  rmSync(join(nested, "source.txt"));
  for (const file of ["copied.age", "backup-storage.json"]) {
    writeFileSync(join(nested, file), "synthetic fixture");
    assert.equal(run().status, 1);
    rmSync(join(nested, file));
  }
  writeFileSync(
    join(nested, "identity.txt"),
    "AGE-SECRET-KEY-1" + "A".repeat(58),
  );
  const keyResult = run();
  assert.equal(keyResult.status, 1);
  assert.doesNotMatch(keyResult.stderr, /AGE-SECRET-KEY/);
});
