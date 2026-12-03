import assert from "node:assert/strict";
import test from "node:test";
import { readConfig } from "@citygo/config";
import { CONTRACT_VERSION_HEADER } from "@citygo/contracts";
import { ServiceConsents, connectDatabase, migrate } from "@citygo/db";
import { buildApp } from "./app.js";
import { hashPassword, newToken, tokenHash } from "./auth.js";
import { syntheticServiceConsents } from "./test-service-consents.js";

test("self-deletion reauthenticates, rejects another owner, revokes all devices and allows a new account", async (t) => {
  const db = await connectDatabase("pglite://:memory:");
  t.after(() => db.close());
  await migrate(db);
  const accounts = new ServiceConsents(db);
  const token = newToken(),
    token2 = newToken(),
    outsider = newToken(),
    password = "synthetic-correct-password";
  const hash = await hashPassword(password);
  const owner = await accounts.register(
    "erase@example.test",
    hash,
    tokenHash(token),
    syntheticServiceConsents,
  );
  const other = await accounts.register(
    "other@example.test",
    hash,
    tokenHash(outsider),
    syntheticServiceConsents,
  );
  await db.query(
    "insert into sessions(token_hash,user_id,expires_at) values($1,$2,now()+interval '1 day')",
    [tokenHash(token2), owner.id],
  );
  const app = await buildApp({
    db,
    testing: true,
    config: readConfig({ NODE_ENV: "test", LLM_PROVIDER: "disabled" }),
  });
  t.after(() => app.close());
  const headers = (auth?: string) => ({
    origin: "http://localhost:3000",
    [CONTRACT_VERSION_HEADER]: "1",
    ...(auth ? { authorization: "Bearer " + auth } : {}),
  });
  const payload = { password, confirm: true };
  const post = (auth: string | undefined, body: object, ip: string) =>
    app.inject({
      method: "POST",
      url: "/v1/account/delete",
      headers: headers(auth),
      payload: body,
      remoteAddress: ip,
    });
  const profile = (auth: string) =>
    app.inject({ url: "/v1/account/profile", headers: headers(auth) });
  assert.equal((await post(undefined, payload, "127.0.0.1")).statusCode, 401);
  assert.equal(
    (await post(token, { ...payload, userId: other.id }, "127.0.0.2"))
      .statusCode,
    400,
  );
  assert.equal(
    (await post(token, { ...payload, confirm: false }, "127.0.0.3")).statusCode,
    400,
  );
  assert.equal(
    (await post(token, { ...payload, password: "wrong-password" }, "127.0.0.4"))
      .statusCode,
    403,
  );
  assert.equal((await profile(token2)).statusCode, 200);
  await db.query("update users set role='admin' where id=$1", [other.id]);
  assert.equal((await post(outsider, payload, "127.0.0.5")).statusCode, 403);
  const deleted = await post(token, payload, "127.0.0.6");
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.equal(deleted.json().ok, true);
  assert.match(deleted.json().reference, /^[0-9a-f-]{36}$/);
  assert.deepEqual(
    (
      await db.query(
        "select reference::text from account_deletions where user_id=$1",
        [owner.id],
      )
    ).rows,
    [{ reference: deleted.json().reference }],
  );
  assert.equal(deleted.headers["cache-control"], "no-store");
  for (const old of [token, token2]) {
    assert.equal((await profile(old)).statusCode, 401);
    assert.equal((await post(old, payload, "127.0.0.7")).statusCode, 401);
  }
  assert.equal((await profile(outsider)).statusCode, 200);
  const again = await accounts.register(
    "erase@example.test",
    hash,
    tokenHash(newToken()),
    syntheticServiceConsents,
  );
  assert.notEqual(again.id, owner.id);
  assert.deepEqual(
    (await db.query("select count(*)::int as n from account_deletions")).rows,
    [{ n: 1 }],
  );
});
