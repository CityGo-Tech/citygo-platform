import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { readConfig } from "@citygo/config";
import { CONTRACT_VERSION_HEADER } from "@citygo/contracts";
import { connectDatabase, migrate } from "@citygo/db";
import { buildApp } from "../app.js";
import { syntheticConsentsFor } from "../test-service-consents.js";

const tokens = {
  telegram: "synthetic-telegram-account-token",
  max: "synthetic-max-account-token",
};
const password = "synthetic-password";
const sign = (provider: keyof typeof tokens, age = 0) => {
  const fields = {
    auth_date: String(Math.floor(Date.now() / 1000) - age),
    query_id: randomUUID(),
    start_param: "housing",
    user: '{"id":123456789,"first_name":"Synthetic","email":"untrusted@example.test"}',
  };
  const entries = Object.entries(fields);
  const key = createHmac("sha256", "WebAppData")
    .update(tokens[provider])
    .digest();
  const hash = createHmac("sha256", key)
    .update(
      entries
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([k, v]) => k + "=" + v)
        .join("\n"),
    )
    .digest("hex");
  return new URLSearchParams([...entries, ["hash", hash]]).toString();
};

test("MAX web keeps its partitioned session and product permissions separate from CityGo Web", async (t) => {
  const db = await connectDatabase("pglite://:memory:");
  t.after(() => db.close());
  await migrate(db);
  const origin = "https://citygo.example.test";
  const codes = new Map<string, string>();
  const app = await buildApp({
    db,
    testing: true,
    config: readConfig({
      NODE_ENV: "test",
      WEB_ORIGIN: origin,
      LLM_PROVIDER: "disabled",
      EMAIL_REGISTRATION_MODE: "required",
      EMAIL_REGISTRATION_SECRET: "a".repeat(64),
      TELEGRAM_MINI_APP_BOT_TOKEN: tokens.telegram,
      MAX_MINI_APP_BOT_TOKEN: tokens.max,
    }),
    emailRegistrationDelivery: async ({ email, code }) => {
      codes.set(email, code);
    },
  });
  t.after(() => app.close());

  const send = (
    method: "GET" | "POST" | "DELETE",
    url: string,
    input: {
      maxWeb?: boolean;
      cookie?: string;
      payload?: object;
      header?: Record<string, string>;
    } = {},
  ) =>
    app.inject({
      method,
      url,
      payload: input.payload,
      headers: {
        origin,
        [CONTRACT_VERSION_HEADER]: "1",
        ...(input.maxWeb ? { "x-citygo-session-context": "max-web" } : {}),
        ...(input.cookie ? { cookie: input.cookie } : {}),
        ...input.header,
      },
    });
  const assertPartitioned = (headers: { [key: string]: unknown }) => {
    const cookie = headers["set-cookie"];
    assert.equal(typeof cookie, "string");
    const value = String(cookie);
    assert.match(value, /^__Host-citygo-max=/);
    for (const attribute of [
      "Secure",
      "HttpOnly",
      "Partitioned",
      "SameSite=None",
      "Path=/",
    ]) {
      assert.match(value, new RegExp(`; ${attribute}(?:;|$)`, "i"));
    }
    assert.doesNotMatch(value, /; Domain=/i);
    return value.split(";")[0]!;
  };

  const email = "max-web@example.test";
  const registration = await send("POST", "/v1/auth/email/register", {
    maxWeb: true,
    payload: { email, password, consents: await syntheticConsentsFor(app) },
  });
  assert.equal(registration.statusCode, 200, registration.body);
  assert.equal(registration.headers["set-cookie"], undefined);
  const { challengeId, proof } = registration.json<{
    challengeId: string;
    proof: string;
  }>();
  const confirmed = await send("POST", "/v1/auth/email/confirm", {
    maxWeb: true,
    payload: { challengeId, proof, code: codes.get(email)! },
  });
  assert.equal(confirmed.statusCode, 200, confirmed.body);
  const emailCookie = assertPartitioned(confirmed.headers);
  assert.equal(confirmed.json().token, undefined);
  const ownerId = confirmed.json<{ user: { id: string } }>().user.id;

  const webLogin = await send("POST", "/v1/auth/login", {
    payload: { email, password },
  });
  assert.equal(webLogin.statusCode, 200, webLogin.body);
  const webSetCookie = String(webLogin.headers["set-cookie"]);
  assert.match(webSetCookie, /^citygo=.*; SameSite=Lax/);
  assert.doesNotMatch(webSetCookie, /Partitioned/i);
  const webCookie = webSetCookie.split(";")[0]!;
  const readContext = "/v1/account/consents";
  for (const [cookie, maxWeb] of [
    [webCookie, true],
    [emailCookie, false],
    [emailCookie.replace("__Host-citygo-max=", "citygo="), false],
    [webCookie.replace("citygo=", "__Host-citygo-max="), true],
  ] as const) {
    assert.equal(
      (await send("GET", readContext, { cookie, maxWeb })).statusCode,
      401,
    );
  }
  const rawMaxToken = emailCookie.slice("__Host-citygo-max=".length);
  assert.equal(
    (
      await send("GET", readContext, {
        header: { authorization: `Bearer ${rawMaxToken}` },
      })
    ).statusCode,
    401,
  );
  const frame = { cookie: `${webCookie}; ${emailCookie}`, maxWeb: true };
  assert.equal((await send("GET", readContext, frame)).statusCode, 200);
  for (const path of [
    "/v1/payments/receipts",
    "/v1/payments/refunds",
    "/v1/payments/sources",
  ]) {
    const read = await send("GET", path, frame);
    assert.equal(read.statusCode, 200, read.body);
  }
  for (const path of [
    "/v1/phone-verification/start",
    "/v1/payments/topups",
    "/v1/threads/1/messages",
  ]) {
    assert.equal(
      (await send("POST", path, { ...frame, payload: {} })).statusCode,
      403,
    );
  }
  for (const path of ["/v1/admin/accounts", "/v1/mini-apps/telegram/chat"]) {
    assert.equal((await send("GET", path, frame)).statusCode, 403);
  }
  assert.equal(
    (
      await send(
        "GET",
        `/v1/mini-apps/max/threads/1/messages/${randomUUID()}`,
        frame,
      )
    ).statusCode,
    403,
  );
  for (const attemptedOrigin of ["https://web.max.ru", "null"]) {
    const denied = await send("POST", "/v1/auth/login", {
      maxWeb: true,
      header: { origin: attemptedOrigin },
      payload: { email, password },
    });
    assert.equal(denied.statusCode, 403);
    assert.equal(denied.headers["set-cookie"], undefined);
  }
  const mixed = await send("POST", "/v1/auth/login", {
    maxWeb: true,
    header: { "x-citygo-client": "native" },
    payload: { email, password },
  });
  assert.equal(mixed.statusCode, 400);
  assert.equal(mixed.headers["set-cookie"], undefined);

  const initData = sign("max");
  const prepare = await send("POST", "/v1/mini-apps/max/link/prepare", {
    ...frame,
    payload: { initData, password },
  });
  assert.equal(prepare.statusCode, 200, prepare.body);
  const linked = await send("POST", "/v1/mini-apps/max/link", {
    ...frame,
    payload: {
      initData,
      userId: ownerId,
      confirmation: prepare.json().confirmation,
    },
  });
  assert.equal(linked.statusCode, 200, linked.body);
  const conflict = await send("POST", "/v1/mini-apps/max/sign-in", {
    ...frame,
    payload: { initData: sign("max") },
  });
  assert.equal(conflict.statusCode, 409);
  const logout = await send("POST", "/v1/auth/logout", frame);
  assert.equal(logout.statusCode, 200);
  assert.equal(assertPartitioned(logout.headers), "__Host-citygo-max=");
  assert.equal((await send("GET", readContext, frame)).statusCode, 401);
  assert.equal(
    (await send("GET", readContext, { cookie: webCookie })).statusCode,
    200,
  );

  const passwordLogin = await send("POST", "/v1/auth/login", {
    maxWeb: true,
    payload: { email, password },
  });
  assert.equal(passwordLogin.statusCode, 200, passwordLogin.body);
  const passwordCookie = assertPartitioned(passwordLogin.headers);
  assert.equal(passwordLogin.json().token, undefined);
  assert.equal(
    (
      await send("POST", "/v1/auth/logout", {
        maxWeb: true,
        cookie: passwordCookie,
      })
    ).statusCode,
    200,
  );

  const launch = sign("max");
  const signedLogin = await send("POST", "/v1/mini-apps/max/sign-in", {
    maxWeb: true,
    cookie: webCookie,
    payload: { initData: launch },
  });
  assert.equal(signedLogin.statusCode, 200, signedLogin.body);
  const signedCookie = assertPartitioned(signedLogin.headers);
  assert.deepEqual(signedLogin.json(), {
    user: { id: ownerId, email },
    purpose: "housing",
  });
  assert.equal(
    (await send("GET", readContext, { maxWeb: true, cookie: signedCookie }))
      .statusCode,
    200,
  );
  const replay = await send("POST", "/v1/mini-apps/max/sign-in", {
    maxWeb: true,
    payload: { initData: launch },
  });
  assert.equal(replay.statusCode, 409);
  assert.equal(replay.headers["set-cookie"], undefined);

  const revoked = await send("POST", "/v1/account/messenger-links/max/revoke", {
    cookie: webCookie,
  });
  assert.equal(revoked.statusCode, 200, revoked.body);
  assert.equal(
    (await send("GET", readContext, { maxWeb: true, cookie: signedCookie }))
      .statusCode,
    401,
  );
  assert.equal(
    (await send("GET", readContext, { cookie: webCookie })).statusCode,
    200,
  );
});

test("messenger account access requires email confirmation, owner preview and a fresh launch", async (t) => {
  const db = await connectDatabase("pglite://:memory:");
  t.after(() => db.close());
  await migrate(db);
  const codes = new Map<string, string>();
  const app = await buildApp({
    db,
    testing: true,
    config: readConfig({
      NODE_ENV: "test",
      LLM_PROVIDER: "disabled",
      EMAIL_REGISTRATION_MODE: "required",
      EMAIL_REGISTRATION_SECRET: "a".repeat(64),
      TELEGRAM_MINI_APP_BOT_TOKEN: tokens.telegram,
      MAX_MINI_APP_BOT_TOKEN: tokens.max,
    }),
    emailRegistrationDelivery: async (data) => {
      codes.set(data.email, data.code);
    },
  });
  t.after(() => app.close());
  const send = (
    method: "GET" | "POST" | "DELETE",
    url: string,
    payload?: Record<string, string>,
    cookie?: string,
  ) =>
    app.inject({
      method,
      url,
      payload,
      headers: {
        origin: "http://localhost:3000",
        [CONTRACT_VERSION_HEADER]: "1",
        ...(cookie ? { cookie } : {}),
      },
    });
  const session = (response: { headers: { [key: string]: unknown } }) => {
    const cookie = response.headers["set-cookie"];
    assert.equal(typeof cookie, "string");
    return String(cookie).split(";")[0]!;
  };
  async function register(email: string) {
    const started = await app.inject({
      method: "POST",
      url: "/v1/auth/email/register",
      headers: {
        origin: "http://localhost:3000",
        [CONTRACT_VERSION_HEADER]: "1",
      },
      payload: { email, password, consents: await syntheticConsentsFor(app) },
    });
    assert.equal(started.statusCode, 200, started.body);
    assert.equal(started.headers["set-cookie"], undefined);
    assert.ok(codes.get(email));
    const { challengeId, proof } = started.json<{
      challengeId: string;
      proof: string;
    }>();
    const confirmed = await send("POST", "/v1/auth/email/confirm", {
      challengeId,
      proof,
      code: codes.get(email)!,
    });
    assert.equal(confirmed.statusCode, 200, confirmed.body);
    return {
      cookie: session(confirmed),
      id: confirmed.json<{ user: { id: string } }>().user.id,
      email,
    };
  }

  const owner = await register("owner@example.test");
  const other = await register("untrusted@example.test");

  for (const provider of ["telegram", "max"] as const) {
    const prefix = `/v1/mini-apps/${provider}`;
    const original = sign(provider);
    const unlinked = await send("POST", prefix + "/sign-in", {
      initData: original,
    });
    assert.ok(unlinked.statusCode >= 400);
    assert.equal(unlinked.headers["set-cookie"], undefined);
    const aged = await send("POST", prefix + "/sign-in", {
      initData: sign(provider, 360),
    });
    assert.equal(aged.statusCode, 400);

    const wrong = await send(
      "POST",
      prefix + "/link/prepare",
      { initData: original, password: "wrong" },
      owner.cookie,
    );
    assert.equal(wrong.statusCode, 403);
    const prepared = await send(
      "POST",
      prefix + "/link/prepare",
      { initData: original, password },
      owner.cookie,
    );
    assert.equal(prepared.statusCode, 200, prepared.body);
    const target = prepared.json<{
      id: string;
      email: string;
      confirmation: string;
    }>();
    assert.equal(target.id, owner.id);
    assert.equal(target.email, owner.email);
    const linkedBody = {
      initData: original,
      userId: target.id,
      confirmation: target.confirmation,
    };
    assert.equal(
      (await send("POST", prefix + "/link", linkedBody, other.cookie))
        .statusCode,
      409,
    );
    assert.deepEqual(
      (
        await send(
          "GET",
          "/v1/account/messenger-links",
          undefined,
          owner.cookie,
        )
      ).json(),
      { providers: [] },
    );
    assert.equal(
      (await send("POST", prefix + "/link", linkedBody, owner.cookie))
        .statusCode,
      200,
    );
    assert.equal(
      (await send("POST", prefix + "/link", linkedBody, owner.cookie))
        .statusCode,
      409,
    );
    const consumed = await send("POST", prefix + "/sign-in", {
      initData: original,
    });
    assert.equal(consumed.statusCode, 409);
    assert.equal(consumed.headers["set-cookie"], undefined);

    const launch = sign(provider);
    const active = await send(
      "POST",
      prefix + "/sign-in",
      { initData: launch },
      other.cookie,
    );
    assert.equal(active.statusCode, 409);
    const signin = await send("POST", prefix + "/sign-in", {
      initData: launch,
    });
    assert.equal(signin.statusCode, 200, signin.body);
    assert.deepEqual(signin.json(), {
      user: { id: owner.id, email: owner.email },
      purpose: "housing",
    });
    const messengerCookie = session(signin);
    assert.equal(
      (
        await send(
          "GET",
          "/v1/account/messenger-links",
          undefined,
          messengerCookie,
        )
      ).statusCode,
      200,
    );
    const repeated = await send("POST", prefix + "/sign-in", {
      initData: launch,
    });
    assert.equal(repeated.statusCode, 409);
    assert.equal(repeated.headers["set-cookie"], undefined);

    const path = `/v1/account/messenger-links/${provider}`;
    assert.equal(
      (await send("POST", path + "/revoke", undefined, owner.cookie))
        .statusCode,
      200,
    );
    assert.equal(
      (
        await send(
          "GET",
          "/v1/account/messenger-links",
          undefined,
          messengerCookie,
        )
      ).statusCode,
      401,
    );
    assert.deepEqual(
      (
        await send(
          "GET",
          "/v1/account/messenger-links",
          undefined,
          owner.cookie,
        )
      ).json(),
      { providers: [provider] },
    );
    const reopened = await send("POST", prefix + "/sign-in", {
      initData: sign(provider),
    });
    assert.equal(reopened.statusCode, 200);
    const launchesRecorded = await db.query(
      "select name,user_id from analytics_events where name=$1 order by id",
      [`mini_${provider}_sign_in_confirmed`],
    );
    assert.deepEqual(
      launchesRecorded.rows,
      Array.from({ length: 2 }, () => ({
        name: `mini_${provider}_sign_in_confirmed`,
        user_id: null,
      })),
    );
    const reopenedCookie = session(reopened);
    assert.equal(
      (await send("DELETE", path, undefined, owner.cookie)).statusCode,
      200,
    );
    assert.equal(
      (
        await send(
          "GET",
          "/v1/account/messenger-links",
          undefined,
          reopenedCookie,
        )
      ).statusCode,
      401,
    );
    assert.deepEqual(
      (
        await send(
          "GET",
          "/v1/account/messenger-links",
          undefined,
          owner.cookie,
        )
      ).json(),
      { providers: [] },
    );
  }
});
