import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import {
  AccountReset,
  ClosedAccountRestart,
  FreshAccountReset,
  EmailRegistration,
  AiCreditLedger,
  DomainError,
  ServiceConsents,
  PhoneVerification,
  PaymentTopupOrders,
  Repository,
  configurePhoneVerification,
  connectDatabase,
  migrate,
  type PhoneVerificationPolicy,
} from "./index.js";
import { syntheticServiceConsents } from "./test-service-consents.js";

async function database(t: TestContext) {
  const base = process.env.TEST_DATABASE_URL;
  if (!base) {
    const db = await connectDatabase("pglite://:memory:");
    t.after(() => db.close());
    return db;
  }
  const url = new URL(base);
  assert(["postgresql:", "postgres:"].includes(url.protocol));
  assert(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
  assert(
    (url.port === "55438" && url.pathname === "/citygo_synthetic") ||
      ((url.port || "5432") === "5432" && url.pathname === "/citygo_test"),
  );
  assert.equal(url.search + url.hash, "");
  const name = "cg_delete_" + randomUUID().replaceAll("-", "");
  const admin = await connectDatabase(base);
  await admin.exec("create database " + name + " template template0");
  url.pathname = "/" + name;
  const db = await connectDatabase(url.toString());
  t.after(async () => {
    try {
      await db.close();
      await admin.exec("drop database " + name);
    } finally {
      await admin.close();
    }
  });
  return db;
}
const pendingQuestionnaire = {
  originCity: "Synthetic origin",
  targetCity: "Synthetic destination",
  monthlyBudget: 50000,
  moveTargetDate: "2099-01-01",
  household: "solo",
  aiConsent: true,
} as const;
const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
test("synthetic self-erasure preserves the phone gift and other owners; late failure rolls back the complete transaction", async (t) => {
  const db = await database(t);
  await migrate(db);
  const session = digest("deletion-session"),
    password = "synthetic-digest",
    otherSession = digest("other-deletion-session");
  const registration = new EmailRegistration(db);
  const challengeEmail = {
    consents: syntheticServiceConsents,
    id: randomUUID(),
    email: "former@example.test",
    passwordHash: password,
    proofHash: digest("email-proof"),
    codeHash: digest("email-code"),
    recipientKey: digest("email-recipient"),
    ipKey: digest("email-ip"),
  };
  await registration.begin(challengeEmail);
  await registration.markSent(challengeEmail.id, challengeEmail.codeHash);
  const owner = await registration.confirm({
    id: challengeEmail.id,
    proofHash: challengeEmail.proofHash,
    codeHash: challengeEmail.codeHash,
    sessionHash: session,
  });
  const otherChallenge = {
    ...challengeEmail,
    id: randomUUID(),
    email: "other@example.test",
    recipientKey: digest("other-email-recipient"),
    codeHash: digest("other-email-code"),
    proofHash: digest("other-email-proof"),
  };
  await registration.begin(otherChallenge);
  await registration.markSent(otherChallenge.id, otherChallenge.codeHash);
  const other = await registration.confirm({
    id: otherChallenge.id,
    proofHash: otherChallenge.proofHash,
    codeHash: otherChallenge.codeHash,
    sessionHash: otherSession,
  });
  await db.query(
    "insert into agent_threads(user_id,agent_key,context) values($1,'housing','{\"city\":\"Synthetic\"}'),($2,'housing','{\"city\":\"Elsewhere\"}')",
    [owner.id, other.id],
  );
  await db.exec(
    "insert into messages(thread_id,role,content) select id,'user','private thread content' from agent_threads",
  );
  await db.exec(
    "insert into personal_plan_items(user_id,source_message_id,operation_id,create_request_hash,title,details) select t.user_id,null,gen_random_uuid(),repeat('a',64),'synthetic plan','test details' from agent_threads t join messages m on m.thread_id=t.id",
  );
  const policy: PhoneVerificationPolicy = {
    identityKeyFingerprint: digest("synthetic-key"),
    normalizationVersion: "e164-v1",
    limits: {
      userHourly: 3,
      phoneHourly: 3,
      ipHourly: 10,
      cooldownSeconds: 0,
      globalDaily: 20,
      globalTotal: 100,
    },
  };
  await configurePhoneVerification(db, policy);
  const phone = new PhoneVerification(db, policy);
  const ctx = { userId: owner.id, sessionTokenHash: session };
  const challenge = {
    id: randomUUID(),
    phoneKey: digest("test-phone"),
    proofHash: digest("test-proof"),
    codeHash: digest("test-code"),
    ipKey: digest("test-ip"),
  };
  await phone.begin(ctx, challenge);
  await phone.markAccepted(challenge.id, challenge.codeHash);
  const gift = await phone.confirm(ctx, {
    id: challenge.id,
    phoneKey: challenge.phoneKey,
    proofHash: challenge.proofHash,
    codeHash: challenge.codeHash,
    protectedPhone:
      "pc1." +
      ["a".repeat(64), "b".repeat(24), "cc".repeat(11), "d".repeat(32)].join(
        ".",
      ),
  });
  const purchase = randomUUID();
  await new AiCreditLedger(db, "routerai_citygo_10x").topUpConfirmed(
    owner.id,
    purchase,
    {
      providerPaymentId: randomUUID(),
      merchantId: "synthetic-store",
      test: true,
      paidKopeks: 10000,
      currency: "RUB",
      verification: "server_get_succeeded",
      verifiedAt: "2026-10-18T00:00:00.000Z",
    },
  );
  const retainedPurchase = () =>
    db.query(
      "select to_jsonb(l) as lot,to_jsonb(p) as payment from credit_source_lots l join ai_credit_topups p on p.operation_id=l.paid_operation_id where l.user_id=$1 and p.operation_id=$2",
      [owner.id, purchase],
    );
  const originalPurchase = (await retainedPurchase()).rows;
  assert.equal(originalPurchase.length, 1);
  const erase = async (token = session, pw = password) =>
    (
      await db.query<{ outcome: string }>(
        "select citygo_delete_own_account($1,$2) as outcome",
        [token, pw],
      )
    ).rows[0]!.outcome;
  assert.equal(
    await erase(session, "changed-since-verification"),
    "unauthorized",
  );
  const thread = (
    await db.query<{ id: string }>(
      "select id::text from agent_threads where user_id=$1",
      [owner.id],
    )
  ).rows[0]!.id;
  await db.query(
    "insert into chat_requests(thread_id,request_id,status) values($1,$2,'running')",
    [thread, randomUUID()],
  );
  assert.equal(await erase(), "pending");
  await db.query(
    "update chat_requests set status='interrupted' where thread_id=$1",
    [thread],
  );
  await db.exec(
    "create function test_late_erase_failure() returns trigger language plpgsql as $$ begin raise exception 'late synthetic failure'; end $$; create trigger test_late_erase_failure before insert on audit_log for each row when (new.action='account.self_deleted') execute function test_late_erase_failure()",
  );
  await assert.rejects(erase(), /late synthetic failure/);
  assert.equal(
    (await db.query("select 1 from sessions where user_id=$1", [owner.id])).rows
      .length,
    1,
  );
  assert.equal(
    (await db.query("select 1 from messages where thread_id=$1", [thread])).rows
      .length,
    1,
  );
  await db.exec("drop trigger test_late_erase_failure on audit_log");
  const suffix = randomUUID().replaceAll("-", "");
  const roles = {
    citygo_api: "cg_erase_api_" + suffix,
    citygo_worker: "cg_erase_worker_" + suffix,
    citygo_backup: "cg_erase_backup_" + suffix,
  };
  const created: string[] = [];
  try {
    for (const role of Object.values(roles)) {
      await db.exec("create role " + role + " nologin");
      created.push(role);
    }
    const grants = await readFile(
      new URL("../../../deploy/postgres/grants.sql", import.meta.url),
      "utf8",
    );
    let localGrants = grants.replace(/^\\set[^\n]*\n/m, "");
    for (const [name, role] of Object.entries(roles))
      localGrants = localGrants.replaceAll(name, role);
    await db.exec(localGrants);
    const fn = "select citygo_delete_own_account($1,$2) as outcome";
    await assert.rejects(
      db.transaction(async (tx) => {
        await tx.exec("set local role " + roles.citygo_worker);
        await tx.query(fn, [session, password]);
      }),
      { code: "42501" },
    );
    await assert.rejects(
      db.transaction(async (tx) => {
        await tx.exec("set local role " + roles.citygo_api);
        await tx.exec("delete from phone_welcome_claims");
      }),
      { code: "42501" },
    );
    const eraseAsApi = () =>
      db.transaction(async (tx) => {
        await tx.exec("set local role " + roles.citygo_api);
        return (await tx.query<{ outcome: string }>(fn, [session, password]))
          .rows[0]!.outcome;
      });
    const outcomes = await Promise.all([eraseAsApi(), eraseAsApi()]);
    assert.equal(
      outcomes.filter((result) => result === "unauthorized").length,
      1,
    );
    const receipt = outcomes.find((result) => result !== "unauthorized");
    assert.ok(receipt && /^[a-f0-9-]{36}$/.test(receipt));
    assert.equal(await erase(), "unauthorized");
  } finally {
    for (const role of created.reverse()) {
      await db.exec("drop owned by " + role);
      await db.exec("drop role " + role);
    }
  }
  assert.equal(
    (
      await db.query("select 1 from personal_plan_items where user_id=$1", [
        owner.id,
      ])
    ).rows.length,
    0,
  );
  assert.equal(
    (
      await db.query("select 1 from personal_plan_items where user_id=$1", [
        other.id,
      ])
    ).rows.length,
    1,
  );
  assert.equal(
    (await db.query("select 1 from messages where thread_id=$1", [thread])).rows
      .length,
    0,
  );
  assert.equal(
    (
      await db.query(
        "select 1 from user_credentials where email='former@example.test'",
      )
    ).rows.length,
    0,
  );
  assert.deepEqual(
    (
      await db.query(
        "select distinct subject_email from service_consent_events where user_id=$1",
        [owner.id],
      )
    ).rows,
    [{ subject_email: null }],
  );
  assert.deepEqual(
    (
      await db.query(
        "select protected_phone,unlinked_at is not null as unlinked from phone_contact_bindings where user_id=$1",
        [owner.id],
      )
    ).rows,
    [{ protected_phone: null, unlinked: true }],
  );
  // A request may have read a valid session before deletion and reach its
  // command afterwards. These old owner IDs must not resurrect private state
  // or start a new checkout.
  const repo = new Repository(db);
  await assert.rejects(
    repo.questionnaire(owner.id, pendingQuestionnaire),
    /Аккаунт недоступен/,
  );
  await assert.rejects(repo.aiConsent(owner.id, null), /Аккаунт недоступен/);
  await assert.rejects(
    new PaymentTopupOrders(db).create(
      owner.id,
      randomUUID(),
      100,
      "synthetic-store",
      true,
      "https://citygo.example.test/balance",
    ),
    /Аккаунт недоступен/,
  );
  assert.deepEqual((await retainedPurchase()).rows, originalPurchase);
  await assert.rejects(
    phone.begin(
      { userId: other.id, sessionTokenHash: otherSession },
      {
        ...challenge,
        id: randomUUID(),
        proofHash: digest("different-phone-proof"),
      },
    ),
    /Разовый подарок уже использован/,
  );
  assert.deepEqual(
    (
      await db.query(
        "select amount_micros::text from ai_credit_entries where operation_id=$1",
        [gift.operationId],
      )
    ).rows,
    [{ amount_micros: "500000000" }],
  );
  assert.equal(
    (
      await db.query("select 1 from phone_welcome_claims where phone_key=$1", [
        challenge.phoneKey,
      ])
    ).rows.length,
    1,
  );
});

test(
  "a questionnaire already waiting on a Postgres erasure cannot recreate its owner's profile",
  {
    skip:
      !process.env.TEST_DATABASE_URL &&
      "requires disposable PostgreSQL row locks",
  },
  async (t) => {
    const db = await database(t);
    await migrate(db);
    const session = digest("queued-owner-session");
    const password = "synthetic-queued-password";
    const owner = await new ServiceConsents(db).register(
      "queued-owner@example.test",
      password,
      session,
      syntheticServiceConsents,
    );
    let contender: Promise<unknown> | undefined;
    let outcome: unknown;
    try {
      await db.transaction(async (tx) => {
        const holder = (
          await tx.query<{ pid: number }>("select pg_backend_pid() as pid")
        ).rows[0]!.pid;
        const result = await tx.query<{ reference: string }>(
          "select citygo_delete_own_account($1,$2) as reference",
          [session, password],
        );
        assert.match(result.rows[0]!.reference, /^[0-9a-f-]{36}$/);
        contender = new Repository(db)
          .questionnaire(owner.id, pendingQuestionnaire)
          .catch((error) => error);
        const deadline = Date.now() + 10000;
        do {
          const waiting = await db.query(
            "select 1 from pg_stat_activity where datname=current_database() and $1=any(pg_blocking_pids(pid))",
            [holder],
          );
          if (waiting.rows.length) return;
          await new Promise((resolve) => setTimeout(resolve, 25));
        } while (Date.now() < deadline);
        assert.fail(
          "PostgreSQL did not observe the questionnaire waiting for the owner's lock",
        );
      });
    } finally {
      outcome = await contender;
    }
    assert.ok(outcome instanceof DomainError && outcome.statusCode === 403);
    assert.equal(
      (
        await db.query("select from relocation_profiles where user_id=$1", [
          owner.id,
        ])
      ).rows.length,
      0,
    );
  },
);

test("maintenance plans fingerprint and retain the deleted account and its purchase reference", async (t) => {
  const db = await database(t);
  await migrate(db);
  const session = digest("retired-owner"),
    password = "synthetic-retired-owner";
  const owner = await new ServiceConsents(db).register(
    "retired@example.test",
    password,
    session,
    syntheticServiceConsents,
  );
  const options = { expectedUserCount: 1, maintenanceConfirmed: true as const };
  const closed = new ClosedAccountRestart(db),
    fresh = new FreshAccountReset(db);
  const beforeClosed = await closed.plan(options),
    beforeFresh = await fresh.plan(options);
  const result = await db.query<{ reference: string }>(
    "select citygo_delete_own_account($1,$2) as reference",
    [session, password],
  );
  const reference = result.rows[0]!.reference;
  const closedPlan = await closed.plan(options),
    freshPlan = await fresh.plan(options);
  const inventory = await new AccountReset(db).plan(options);
  for (const plan of [closedPlan, freshPlan, inventory]) {
    assert.equal(plan.counts.account_deletions, 1);
    assert.deepEqual(
      plan.blockers.find(
        (b) => b.code === "ACCOUNT_DELETION_HISTORY_REQUIRES_REVIEW",
      ),
      { code: "ACCOUNT_DELETION_HISTORY_REQUIRES_REVIEW", count: 1 },
    );
  }
  assert.ok(inventory.retained.includes("account_deletions"));
  assert.ok(closedPlan.retained.includes("account_deletions"));
  assert.ok(freshPlan.preservedTables.includes("account_deletions"));
  assert.ok(!freshPlan.erasedTables.includes("account_deletions"));
  assert.notEqual(
    closedPlan.snapshotFingerprint,
    beforeClosed.snapshotFingerprint,
  );
  assert.notEqual(
    freshPlan.snapshotFingerprint,
    beforeFresh.snapshotFingerprint,
  );
  const input = {
    ...options,
    backupReceiptSha256: "b".repeat(64),
    servicesStoppedConfirmed: true as const,
    passwordHash: "synthetic-restart-password",
  };
  await assert.rejects(
    closed.apply({
      ...input,
      retainedAuditsReviewed: true,
      expectedSnapshotFingerprint: closedPlan.snapshotFingerprint,
    }),
    { statusCode: 409 },
  );
  await assert.rejects(
    fresh.apply({
      ...input,
      destructiveResetConfirmed: true,
      expectedSnapshotFingerprint: freshPlan.snapshotFingerprint,
    }),
    { statusCode: 409 },
  );
  assert.deepEqual(
    (
      await db.query(
        "select u.status,d.reference from users u join account_deletions d on d.user_id=u.id where u.id=$1",
        [owner.id],
      )
    ).rows,
    [{ status: "deleted", reference }],
  );
  assert.equal(
    (
      await db.query("select from user_credentials where user_id=$1", [
        owner.id,
      ])
    ).rows.length,
    0,
  );
});
