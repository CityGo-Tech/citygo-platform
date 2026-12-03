import assert from "node:assert/strict";
import test from "node:test";
import { createSessionGuard } from "@citygo/api-client";
import {
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  type Dashboard,
  type TopupOrder,
} from "@citygo/contracts";
import {
  createMobileWalletProfile,
  clearDeletedAccountWallet,
  walletAttemptKey,
  parseWalletAttempt,
  walletAmountKopeks,
  walletCheckoutUrl,
  walletPhoneClock,
  type MobileWalletState,
  type WalletAttemptStore,
} from "./wallet-profile-state.js";

const orderId = "20000000-1111-4111-8111-111111111111";
const challengeId = "30000000-1111-4111-8111-111111111111";
const challenge = {
  challengeId,
  proof: "ab".repeat(32),
  expiresAt: "2099-01-01T12:00:00.000Z",
  resendAfterSeconds: 60,
};
const gift = {
  operationId: "40000000-1111-4111-8111-111111111111",
  grantedMicros: 500_000_000,
  alreadyGranted: false,
};
const order = (changes: Partial<TopupOrder> = {}): TopupOrder => ({
  orderId,
  amountKopeks: 10_000,
  creditMicros: 100_000_000,
  currency: "RUB",
  test: false,
  status: "pending",
  credited: false,
  confirmationUrl: "https://checkout.example.test/pay",
  createdAt: "2026-11-02T10:00:00Z",
  updatedAt: "2026-11-02T10:00:00Z",
  ...changes,
});
const board = (userId = "1"): Dashboard => ({
  user: {
    id: userId,
    email: "synthetic@citygo-mail.ru",
    serviceConsentRequired: false,
  },
  profile: null,
  xp: 0,
  quests: [],
  thread: null,
  provider: "unconfigured",
  aiAccess: { granted: true, dailyLimit: 0, policy: null },
});
const json = (value: unknown, status = 200) =>
  Response.json(value, {
    status,
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION },
  });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
type Call = {
  path: string;
  method: string;
  body: Record<string, unknown> | null;
  signal: AbortSignal;
};
function setup(
  options: {
    intercept?: (call: Call) => Response | Promise<Response> | undefined;
    owner?: () => Dashboard;
    initialStore?: string | null;
    saveFails?: boolean;
    beforeSave?: () => Promise<void>;
  } = {},
) {
  const session = createSessionGuard();
  session.reset("1");
  let saved = options.initialStore ?? null,
    clock = 1_000_000,
    uuidCalls = 0,
    refreshed = 0,
    denied = 0;
  let currentOrder = order();
  const policy = {
    phoneVerification: "required",
    deliveryProvider: "prosto_sms",
    giftAmountMicros: 500_000_000,
    giftStatus: "eligible",
  };
  const calls: Call[] = [],
    views: MobileWalletState[] = [],
    opened: string[] = [],
    writes: string[] = [];
  const store: WalletAttemptStore = {
    load: async () => saved,
    save: async (value) => {
      await options.beforeSave?.();
      if (options.saveFails) throw new Error("synthetic storage failure");
      saved = value;
      writes.push(value);
    },
    clear: async () => {
      saved = null;
    },
  };
  const make = () =>
    createMobileWalletProfile({
      base: "https://synthetic.invalid/api",
      access: {
        token: "synthetic-wallet-credential",
        userId: "1",
        sessionTicket: session.capture(),
      },
      store,
      now: () => clock,
      requestId: () =>
        `${String(++uuidCalls).padStart(8, "0")}-1111-4111-8111-111111111111`,
      onBalanceChanged: async () => {
        refreshed++;
      },
      onAccessDenied: () => {
        denied++;
      },
      publish: (value) => views.push(value),
      openCheckout: async (url) => {
        opened.push(url);
      },
      fetch: async (url, init) => {
        const headers = new Headers(init?.headers);
        assert.equal(
          headers.get("Authorization"),
          "Bearer synthetic-wallet-credential",
        );
        assert.equal(headers.get("X-CityGo-Client"), "native");
        assert.equal(headers.get(CONTRACT_VERSION_HEADER), CONTRACT_VERSION);
        assert.ok(init?.signal);
        const path = new URL(String(url)).pathname;
        const call: Call = {
          path,
          method: init?.method ?? "GET",
          body: init?.body ? JSON.parse(String(init.body)) : null,
          signal: init.signal,
        };
        calls.push(call);
        const intercepted = options.intercept?.(call);
        if (intercepted !== undefined) return intercepted;
        if (path.endsWith("/dashboard"))
          return json(options.owner?.() ?? board());
        if (path.endsWith("/payments/availability"))
          return json({ available: true });
        if (path.endsWith("/phone-verification/policy")) return json(policy);
        if (
          path.endsWith("/phone-verification/start") ||
          path.endsWith("/phone-verification/resend")
        )
          return json(challenge);
        if (path.endsWith("/phone-verification/confirm")) {
          policy.giftStatus = "granted";
          return json(gift);
        }
        if (path.endsWith("/payments/topups") && call.method === "POST") {
          assert.ok(
            saved,
            "attempt must be persisted before the only create POST",
          );
          assert.equal(
            parseWalletAttempt(saved, "1")?.requestId,
            call.body?.requestId,
          );
          return json(currentOrder);
        }
        if (
          path.includes("/payments/topups/") ||
          path.includes("/payments/topup-attempts/")
        )
          return json(currentOrder);
        if (path.endsWith("/ai/credit/history"))
          return json({
            userId: "1",
            filter: "all",
            entries: [],
            nextCursor: null,
          });
        if (path.endsWith("/payments/receipts")) return json({ tasks: [] });
        if (path.endsWith("/payments/refunds")) return json({ refunds: [] });
        assert.fail("Unexpected synthetic wallet route");
      },
    });
  const resource = make();
  return {
    resource,
    make,
    session,
    calls,
    views,
    opened,
    writes,
    saved: () => saved,
    refreshed: () => refreshed,
    denied: () => denied,
    uuidCalls: () => uuidCalls,
    advance: (ms: number) => {
      clock += ms;
    },
    setOrder: (value: TopupOrder) => {
      currentOrder = value;
    },
    posts: (suffix: string) =>
      calls.filter(
        (call) => call.method === "POST" && call.path.endsWith(suffix),
      ),
  };
}

test(
  "deletion clears only the deleted owner's key after an in-flight native write",
  { timeout: 5000 },
  async () => {
    const started = deferred<void>();
    const release = deferred<void>();
    const f = setup({
      beforeSave: async () => {
        started.resolve();
        await release.promise;
      },
    });
    await f.resource.load();
    const creating = f.resource.createPayment(
      "100",
      "synthetic@citygo-mail.ru",
    );
    await started.promise;
    f.session.reset();
    const removed: string[] = [];
    const cleanup = clearDeletedAccountWallet("1", async (key) => {
      removed.push(key);
      assert.equal(f.writes.length, 1);
    });
    assert.equal(removed.length, 0);
    release.resolve();
    await Promise.all([cleanup, creating]);
    assert.deepEqual(removed, [walletAttemptKey("1")]);
    assert.notEqual(removed[0], walletAttemptKey("2"));
    f.resource.dispose();
  },
);

test("wallet decimal input respects exact kopeks and server bounds without guessing AI prices", () => {
  assert.equal(walletAmountKopeks("100,25"), 10025);
  assert.equal(walletAmountKopeks("1"), 100);
  assert.equal(walletAmountKopeks("10000.00"), 1_000_000);
  for (const value of [
    "0",
    "0.99",
    "10000.01",
    "1e3",
    "3.333",
    "-1",
    "Infinity",
  ])
    assert.equal(walletAmountKopeks(value), null);
});

test("saved payment identities reject another owner, malformed ids and contact/credential fields", () => {
  const row = {
    version: 1,
    userId: "1",
    requestId: "10000000-1111-4111-8111-111111111111",
    amountKopeks: 10000,
  };
  assert.deepEqual(parseWalletAttempt(JSON.stringify(row), "1"), row);
  for (const value of [
    { ...row, userId: "2" },
    { ...row, requestId: "bad" },
    { ...row, receiptEmail: "synthetic@citygo-mail.ru" },
    { ...row, token: "synthetic" },
    { ...row, proof: "ab".repeat(32) },
  ])
    assert.throws(() => parseWalletAttempt(JSON.stringify(value), "1"));
});

test("checkout accepts only the shared pending HTTPS DTO and never canceled or credential-bearing URLs", () => {
  assert.equal(walletCheckoutUrl(order()), "https://checkout.example.test/pay");
  for (const value of [
    order({ status: "canceled" }),
    order({ confirmationUrl: "http://checkout.example.test/pay" }),
    order({
      confirmationUrl: "https://name:password@checkout.example.test/pay",
    }),
    order({ creditMicros: 1 }),
  ])
    assert.equal(walletCheckoutUrl(value), null);
});

test("wallet load is native-authenticated, pinned to the owner and sends no payment or SMS mutation", async () => {
  const f = setup();
  await f.resource.load();
  assert.equal(f.resource.snapshot().paymentReady, true);
  assert.equal(f.resource.snapshot().phonePolicy?.giftStatus, "eligible");
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 0);
  assert.equal(f.refreshed(), 0);
  assert.equal(f.opened.length, 0);
  f.resource.dispose();
});

test("reserved receipt placeholders are rejected before storage, payment POST or bank launch", async () => {
  const f = setup();
  await f.resource.load();
  await f.resource.createPayment("100", "synthetic@example.test");
  assert.equal(f.posts("/payments/topups").length, 0);
  assert.equal(f.writes.length, 0);
  assert.equal(f.opened.length, 0);
  assert.equal(f.resource.snapshot().attempt, null);
  assert.match(f.resource.snapshot().error, /почту для чека/);
  f.resource.dispose();
});

test("creating a topup persists identity first, sends one UUID-bound POST and never treats a redirect as credit", async () => {
  const f = setup();
  await f.resource.load();
  await Promise.all([
    f.resource.createPayment("100", " synthetic@citygo-mail.ru "),
    f.resource.createPayment("100", "synthetic@citygo-mail.ru"),
  ]);
  assert.equal(f.posts("/payments/topups").length, 1);
  assert.equal(f.uuidCalls(), 1);
  assert.equal(
    f.posts("/payments/topups")[0]?.body?.receiptEmail,
    "synthetic@citygo-mail.ru",
  );
  assert.equal(f.opened.length, 1);
  assert.equal(f.refreshed(), 0);
  for (const value of f.writes)
    assert.doesNotMatch(
      value,
      /receiptEmail|synthetic@citygo-mail|token|proof|phone/,
    );
  await f.resource.createPayment("500", "another@citygo-mail.ru");
  assert.equal(f.posts("/payments/topups").length, 1);
  f.resource.dispose();
});

test("an uncertain payment stays blocked across remount, recovers by GET and never replays POST or reopens checkout", async () => {
  let failCreate = true;
  const f = setup({
    intercept: (call) => {
      if (
        call.path.endsWith("/payments/topups") &&
        call.method === "POST" &&
        failCreate
      )
        throw new Error("synthetic uncertain transport");
      return undefined;
    },
  });
  await f.resource.load();
  await f.resource.createPayment("100", "synthetic@citygo-mail.ru");
  const attempt = f.resource.snapshot().attempt;
  assert.ok(attempt);
  assert.equal(f.resource.snapshot().order, null);
  await f.resource.createPayment("100", "synthetic@citygo-mail.ru");
  assert.equal(f.posts("/payments/topups").length, 1);
  f.resource.dispose();
  failCreate = false;
  const restored = f.make();
  await restored.load();
  assert.equal(restored.snapshot().order?.orderId, orderId);
  assert.ok(
    f.calls.some(
      (call) =>
        call.method === "GET" &&
        call.path.endsWith("/topup-attempts/" + attempt.requestId),
    ),
  );
  assert.equal(f.posts("/payments/topups").length, 1);
  assert.equal(f.opened.length, 0);
  restored.dispose();
});

test("a crash before API creation recovers a 404 only after explicit same-UUID creation with reentered receipt email", async () => {
  const requestId = "10000000-1111-4111-8111-111111111111";
  const f = setup({
    initialStore: JSON.stringify({
      version: 1,
      userId: "1",
      requestId,
      amountKopeks: 10000,
    }),
    intercept: (call) =>
      call.path.includes("/payments/topup-attempts/")
        ? json({ error: "Synthetic not found" }, 404)
        : undefined,
  });
  await f.resource.load();
  assert.equal(f.resource.snapshot().canResumeCreation, true);
  assert.equal(f.resource.snapshot().resumeNeedsEmail, true);
  assert.equal(f.posts("/payments/topups").length, 0);
  await f.resource.resumePayment("synthetic@citygo-mail.ru");
  assert.deepEqual(f.posts("/payments/topups")[0]?.body, {
    requestId,
    amountKopeks: 10000,
    receiptEmail: "synthetic@citygo-mail.ru",
  });
  assert.equal(f.posts("/payments/topups").length, 1);
  assert.equal(f.uuidCalls(), 0);
  assert.equal(f.opened.length, 1);
  assert.doesNotMatch(f.saved()!, /receiptEmail|synthetic@citygo-mail/);
  f.resource.dispose();
});

test("an incomplete durable creating order can explicitly resume the original identity without generic replay of pending orders", async () => {
  const requestId = "10000000-1111-4111-8111-111111111111";
  const f = setup({
    initialStore: JSON.stringify({
      version: 1,
      userId: "1",
      requestId,
      amountKopeks: 10000,
      orderId,
    }),
    intercept: (call) =>
      call.method === "POST" && call.path.endsWith("/payments/topups")
        ? json(order())
        : undefined,
  });
  f.setOrder(order({ status: "creating", confirmationUrl: undefined }));
  await f.resource.load();
  assert.equal(f.resource.snapshot().canResumeCreation, true);
  await f.resource.resumePayment("synthetic@citygo-mail.ru");
  assert.equal(f.posts("/payments/topups").length, 1);
  assert.equal(f.posts("/payments/topups")[0]?.body?.requestId, requestId);
  assert.equal(f.resource.snapshot().order?.status, "pending");
  await f.resource.resumePayment("different@citygo-mail.ru");
  assert.equal(f.posts("/payments/topups").length, 1);
  assert.equal(f.uuidCalls(), 0);
  f.resource.dispose();
});

test("a delayed original order appearing during fresh recovery prevents an extra create POST and automatic bank launch", async () => {
  let missing = true;
  const f = setup({
    initialStore: JSON.stringify({
      version: 1,
      userId: "1",
      requestId: "10000000-1111-4111-8111-111111111111",
      amountKopeks: 10000,
    }),
    intercept: (call) =>
      missing && call.path.includes("/payments/topup-attempts/")
        ? json({ error: "Synthetic not found" }, 404)
        : undefined,
  });
  await f.resource.load();
  missing = false;
  await f.resource.resumePayment("synthetic@citygo-mail.ru");
  assert.equal(f.resource.snapshot().order?.orderId, orderId);
  assert.equal(f.posts("/payments/topups").length, 0);
  assert.equal(f.opened.length, 0);
  assert.equal(f.uuidCalls(), 0);
  f.resource.dispose();
});

test("email conflict retains the same attempt and requires another explicit lookup without automatic retry", async () => {
  const requestId = "10000000-1111-4111-8111-111111111111";
  const f = setup({
    initialStore: JSON.stringify({
      version: 1,
      userId: "1",
      requestId,
      amountKopeks: 10000,
    }),
    intercept: (call) =>
      call.path.includes("/payments/topup-attempts/")
        ? json({ error: "Synthetic not found" }, 404)
        : call.method === "POST" && call.path.endsWith("/payments/topups")
          ? json({ error: "Synthetic intent conflict" }, 409)
          : undefined,
  });
  await f.resource.load();
  await f.resource.resumePayment("first@citygo-mail.ru");
  const reads = f.calls.filter((call) =>
    call.path.includes("/payments/topup-attempts/"),
  ).length;
  assert.equal(f.posts("/payments/topups").length, 1);
  assert.equal(f.resource.snapshot().canResumeCreation, false);
  await f.resource.resumePayment("changed@citygo-mail.ru");
  assert.equal(f.posts("/payments/topups").length, 1);
  assert.equal(
    f.calls.filter((call) => call.path.includes("/payments/topup-attempts/"))
      .length,
    reads,
  );
  await f.resource.checkPayment();
  assert.equal(f.resource.snapshot().canResumeCreation, true);
  await f.resource.resumePayment("changed@citygo-mail.ru");
  assert.equal(f.posts("/payments/topups").length, 2);
  for (const call of f.posts("/payments/topups"))
    assert.deepEqual(call.body, {
      requestId,
      amountKopeks: 10000,
      receiptEmail: "first@citygo-mail.ru",
    });
  assert.equal(f.uuidCalls(), 0);
  assert.equal(f.resource.snapshot().attempt?.requestId, requestId);
  f.resource.dispose();
});

test("the same live view resumes an unknown result with its frozen original receipt body", async () => {
  let first = true;
  const f = setup({
    intercept: (call) => {
      if (call.path.includes("/payments/topup-attempts/"))
        return json({ error: "Synthetic not found" }, 404);
      if (
        call.method === "POST" &&
        call.path.endsWith("/payments/topups") &&
        first
      ) {
        first = false;
        throw new Error("Synthetic uncertain create");
      }
    },
  });
  await f.resource.load();
  await f.resource.createPayment("100", "original@citygo-mail.ru");
  await f.resource.checkPayment();
  await f.resource.resumePayment("changed@citygo-mail.ru");
  const posts = f.posts("/payments/topups");
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[0]?.body, posts[1]?.body);
  assert.equal(posts[1]?.body?.receiptEmail, "original@citygo-mail.ru");
  assert.equal(f.uuidCalls(), 1);
  f.resource.dispose();
});

test("manual reconciliation updates the dashboard only from confirmed credit and permits a new payment only after terminal reread", async () => {
  const f = setup();
  await f.resource.load();
  await f.resource.createPayment("100", "synthetic@citygo-mail.ru");
  await f.resource.newPayment();
  assert.ok(f.resource.snapshot().attempt);
  f.setOrder(order({ status: "succeeded", credited: true }));
  await f.resource.checkPayment();
  assert.equal(f.posts("/reconcile").length, 1);
  assert.equal(f.refreshed(), 1);
  assert.equal(f.resource.snapshot().order?.credited, true);
  await f.resource.newPayment();
  assert.equal(f.resource.snapshot().attempt, null);
  assert.equal(f.saved(), null);
  assert.equal(f.posts("/payments/topups").length, 1);
  f.resource.dispose();
});

test("storage failure prevents a payment POST and malformed restored state cannot be discarded into a fresh charge", async () => {
  const f = setup({ saveFails: true });
  await f.resource.load();
  await f.resource.createPayment("100", "synthetic@citygo-mail.ru");
  assert.equal(f.posts("/payments/topups").length, 0);
  f.resource.dispose();
  const restored = setup({ initialStore: "not-json" });
  await restored.resource.load();
  await restored.resource.createPayment("100", "synthetic@citygo-mail.ru");
  assert.equal(restored.resource.snapshot().paymentReady, false);
  assert.equal(restored.posts("/payments/topups").length, 0);
  restored.resource.dispose();
});

test(
  "reopening waits for a late secure-storage write and cannot replace its uncertain attempt",
  { timeout: 5000 },
  async () => {
    const started = deferred<void>(),
      release = deferred<void>();
    let first = true;
    const f = setup({
      beforeSave: async () => {
        if (first) {
          first = false;
          started.resolve();
          await release.promise;
        }
      },
      intercept: (call) =>
        call.path.includes("/payments/topup-attempts/")
          ? json({ error: "Synthetic payment not found" }, 404)
          : undefined,
    });
    await f.resource.load();
    const creating = f.resource.createPayment(
      "100",
      "synthetic@citygo-mail.ru",
    );
    await started.promise;
    f.resource.dispose();
    const restored = f.make();
    const loading = restored.load();
    release.resolve();
    await Promise.all([creating, loading]);
    assert.ok(restored.snapshot().attempt);
    await restored.createPayment("100", "synthetic@citygo-mail.ru");
    assert.equal(f.posts("/payments/topups").length, 0);
    assert.equal(f.uuidCalls(), 1);
    restored.dispose();
  },
);

test(
  "a late payment response after closing aborts the view without checkout, refresh or publication",
  { timeout: 5000 },
  async () => {
    const reply = deferred<Response>(),
      started = deferred<void>();
    const f = setup({
      intercept: (call) => {
        if (call.method === "POST" && call.path.endsWith("/payments/topups")) {
          started.resolve();
          return reply.promise;
        }
      },
    });
    await f.resource.load();
    const pending = f.resource.createPayment("100", "synthetic@citygo-mail.ru");
    await started.promise;
    const count = f.views.length;
    f.resource.dispose();
    reply.resolve(json(order()));
    await pending;
    assert.equal(f.opened.length, 0);
    assert.equal(f.refreshed(), 0);
    assert.equal(f.views.length, count);
    assert.equal(f.posts("/payments/topups")[0]?.signal.aborted, true);
  },
);

test("owner replacement in preflight blocks payment and SMS before mutation", async () => {
  let userId = "1";
  const f = setup({ owner: () => board(userId) });
  await f.resource.load();
  userId = "2";
  await f.resource.startPhone("+79990000000");
  await f.resource.createPayment("100", "synthetic@citygo-mail.ru");
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 0);
  assert.equal(f.denied(), 1);
  assert.equal(f.resource.snapshot().closed, true);
  f.resource.dispose();
});

test("SMS start and explicit resend bind the selected policy and protect cooldown without storing proof or phone", async () => {
  const f = setup();
  await f.resource.load();
  await Promise.all([
    f.resource.startPhone("8 (999) 000-00-00"),
    f.resource.startPhone("+79990000000"),
  ]);
  assert.equal(f.posts("/start").length, 1);
  assert.deepEqual(f.posts("/start")[0]?.body, {
    phone: "+79990000000",
    expectedDeliveryProvider: "prosto_sms",
  });
  assert.doesNotMatch(
    JSON.stringify(f.resource.snapshot()),
    /abababab|79990000000/,
  );
  assert.equal(f.writes.length, 0);
  await f.resource.resendPhone();
  assert.equal(f.posts("/resend").length, 0);
  f.advance(61_000);
  await f.resource.resendPhone();
  assert.equal(f.posts("/resend").length, 1);
  assert.deepEqual(f.posts("/resend")[0]?.body, {
    challengeId,
    proof: challenge.proof,
    phone: "+79990000000",
    expectedDeliveryProvider: "prosto_sms",
  });
  f.resource.dispose();
});

test("only a confirmed gift receipt refreshes balance; invalid OTP and repeat gift attempts do not issue a grant", async () => {
  const f = setup();
  await f.resource.load();
  await f.resource.startPhone("+79990000000");
  await f.resource.confirmPhone("123");
  assert.equal(f.posts("/confirm").length, 0);
  assert.equal(f.refreshed(), 0);
  await f.resource.confirmPhone("123456");
  assert.deepEqual(f.resource.snapshot().giftReceipt, gift);
  assert.equal(f.refreshed(), 1);
  assert.equal(f.resource.snapshot().phoneChallenge, null);
  await f.resource.confirmPhone("123456");
  await f.resource.startPhone("+79990000000");
  assert.equal(f.posts("/confirm").length, 1);
  assert.equal(f.posts("/start").length, 1);
  assert.equal(f.writes.length, 0);
  f.resource.dispose();
});

test(
  "late SMS after session replacement cannot publish capabilities or a gift or invalidate the next session",
  { timeout: 5000 },
  async () => {
    const reply = deferred<Response>(),
      started = deferred<void>();
    const f = setup({
      intercept: (call) => {
        if (call.path.endsWith("/phone-verification/start")) {
          started.resolve();
          return reply.promise;
        }
      },
    });
    await f.resource.load();
    const pending = f.resource.startPhone("+79990000000");
    await started.promise;
    f.session.reset("2");
    const count = f.views.length;
    reply.resolve(json(challenge));
    await pending;
    assert.equal(f.views.length, count);
    assert.equal(f.resource.snapshot().phoneChallenge, null);
    assert.equal(f.refreshed(), 0);
    assert.equal(f.denied(), 0);
    assert.equal(f.posts("/start")[0]?.signal.aborted, true);
    f.resource.dispose();
  },
);

test("expired phone codes cannot be confirmed and changing the input wipes its capability", async () => {
  const f = setup();
  await f.resource.load();
  await f.resource.startPhone("+79990000000");
  const value = f.resource.snapshot().phoneChallenge!;
  assert.equal(
    walletPhoneClock(value, Date.parse(value.expiresAt)).expired,
    true,
  );
  f.advance(Date.parse(value.expiresAt));
  await f.resource.confirmPhone("123456");
  assert.equal(f.posts("/confirm").length, 0);
  assert.equal(f.resource.snapshot().phoneChallenge, null);
  f.resource.changePhone();
  await f.resource.resendPhone();
  assert.equal(f.posts("/resend").length, 0);
  f.resource.dispose();
});

test("balance history pages are owner-bound and append without repeating entries", async () => {
  const cursor = "page." + "a".repeat(43);
  const f = setup({
    intercept: (call) => {
      if (!call.path.endsWith("/ai/credit/history")) return;
      const pageIndex = f.calls.filter(
        (value) => value.path === call.path,
      ).length;
      const start = pageIndex === 1 ? 100 : 80;
      return json({
        userId: "1",
        filter: "all",
        entries: Array.from({ length: 20 }, (_, i) => ({
          id: `credit:${start - i}`,
          kind: "topup",
          direction: "credit",
          amountMicros: 100_000_000,
          createdAt: "2026-11-02T10:00:00.000000Z",
        })),
        nextCursor: pageIndex === 1 ? cursor : null,
      });
    },
  });
  await f.resource.loadHistory();
  await f.resource.loadHistory(true);
  assert.equal(f.resource.snapshot().history.length, 40);
  assert.equal(f.resource.snapshot().nextHistoryCursor, null);
  assert.equal(f.calls.filter((call) => call.method === "POST").length, 0);
  f.resource.dispose();
  const wrong = setup({
    intercept: (call) =>
      call.path.endsWith("/ai/credit/history")
        ? json({ userId: "2", filter: "all", entries: [], nextCursor: null })
        : undefined,
  });
  await wrong.resource.loadHistory();
  assert.equal(wrong.resource.snapshot().historyLoaded, false);
  wrong.resource.dispose();
});
