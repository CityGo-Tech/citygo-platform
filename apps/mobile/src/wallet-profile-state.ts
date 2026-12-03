import { ApiError, createClient, type SessionTicket } from "@citygo/api-client";
import {
  createTopupSchema,
  russianMobilePhoneSchema,
  topupOrderSchema,
  type BalanceHistoryEntry,
  type CreateTopupInput,
  type EmailRegistrationChallenge,
  type OwnerNpdReceiptTask,
  type OwnerPaymentRefund,
  type PhoneVerificationReceipt,
  type TopupOrder,
} from "@citygo/contracts";

export type MobileWalletAccess = {
  token: string;
  userId: string;
  sessionTicket: SessionTicket;
};
type PhonePolicy = Awaited<
  ReturnType<ReturnType<typeof createClient>["phoneVerificationPolicy"]>
>;
export type WalletPaymentAttempt = {
  version: 1;
  userId: string;
  requestId: string;
  amountKopeks: number;
  orderId?: string;
};
export type WalletAttemptStore = {
  load(): Promise<string | null>;
  save(value: string): Promise<void>;
  clear(): Promise<void>;
};
// Serialize owner-scoped device storage across closing/reopening views. A late
// native write must finish before the next view reads or replaces that record.
const storageQueues = new Map<string, Promise<void>>();
export const walletAttemptKey = (userId: string) =>
  `citygo.wallet.attempt.${userId}`;

export async function clearDeletedAccountWallet(
  userId: string,
  remove: (key: string) => Promise<void>,
) {
  // The caller has already invalidated this owner's session.
  await storageQueues.get(userId);
  await remove(walletAttemptKey(userId));
}

export type MobileWalletState = {
  closed: boolean;
  busy: boolean;
  error: string;
  notice: string;
  paymentReady: boolean;
  paymentsAvailable: boolean;
  attempt: WalletPaymentAttempt | null;
  order: TopupOrder | null;
  canResumeCreation: boolean;
  resumeNeedsEmail: boolean;
  phonePolicy: PhonePolicy | null;
  phoneChallenge: { expiresAt: string; resendAt: number } | null;
  phoneRetryAt: number;
  giftReceipt: PhoneVerificationReceipt | null;
  history: BalanceHistoryEntry[];
  historyLoaded: boolean;
  nextHistoryCursor: string | null;
  receipts: OwnerNpdReceiptTask[];
  refunds: OwnerPaymentRefund[];
  documentsLoaded: boolean;
};

export const emptyMobileWalletState = (): MobileWalletState => ({
  closed: false,
  busy: false,
  error: "",
  notice: "",
  paymentReady: false,
  paymentsAvailable: false,
  attempt: null,
  order: null,
  canResumeCreation: false,
  resumeNeedsEmail: false,
  phonePolicy: null,
  phoneChallenge: null,
  phoneRetryAt: 0,
  giftReceipt: null,
  history: [],
  historyLoaded: false,
  nextHistoryCursor: null,
  receipts: [],
  refunds: [],
  documentsLoaded: false,
});

/** Decimal parsing only: monetary settlement and tariffs always belong to the server. */
export function walletAmountKopeks(value: string) {
  const match = /^(\d{1,5})(?:[.,](\d{1,2}))?$/.exec(value.trim());
  if (!match) return null;
  const amount =
    Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(amount) && amount >= 100 && amount <= 1_000_000
    ? amount
    : null;
}

/** Storage contains only opaque payment identity/amount, never contact or credentials. */
export function parseWalletAttempt(
  raw: string | null,
  userId: string,
): WalletPaymentAttempt | null {
  if (raw === null) return null;
  if (raw.length > 2048) throw new Error("Invalid saved payment");
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid saved payment");
  const row = value as Record<string, unknown>;
  if (
    Object.keys(row).some(
      (key) =>
        !["version", "userId", "requestId", "amountKopeks", "orderId"].includes(
          key,
        ),
    ) ||
    row.version !== 1 ||
    row.userId !== userId
  )
    throw new Error("Invalid saved payment");
  const parsed = createTopupSchema.safeParse({
    requestId: row.requestId,
    amountKopeks: row.amountKopeks,
  });
  if (
    !parsed.success ||
    (row.orderId !== undefined &&
      !createTopupSchema.shape.requestId.safeParse(row.orderId).success)
  )
    throw new Error("Invalid saved payment");
  return {
    version: 1,
    userId,
    requestId: parsed.data.requestId,
    amountKopeks: parsed.data.amountKopeks,
    ...(typeof row.orderId === "string" ? { orderId: row.orderId } : {}),
  };
}

export function walletCheckoutUrl(value: TopupOrder) {
  const parsed = topupOrderSchema.safeParse(value);
  if (
    !parsed.success ||
    parsed.data.status !== "pending" ||
    !parsed.data.confirmationUrl
  )
    return null;
  // The shared strict DTO accepts only HTTPS and disallows URL credentials.
  return parsed.data.confirmationUrl;
}

export function walletIncompleteCreation(order: TopupOrder) {
  return (
    order.status === "creating" && !order.credited && !order.confirmationUrl
  );
}

export function walletPhoneClock(
  challenge: { expiresAt: string; resendAt: number } | null,
  now: number,
) {
  return {
    expired: !!challenge && now >= Date.parse(challenge.expiresAt),
    resendSeconds: challenge
      ? Math.max(0, Math.ceil((challenge.resendAt - now) / 1000))
      : 0,
  };
}

/** This view owns its abort signal and frozen account, not the caller's session. */
export function createMobileWalletProfile(options: {
  base: string;
  access: MobileWalletAccess;
  fetch: typeof globalThis.fetch;
  store: WalletAttemptStore;
  requestId: () => string;
  openCheckout: (url: string) => Promise<unknown>;
  onBalanceChanged: () => Promise<void>;
  onAccessDenied: () => void;
  publish: (value: MobileWalletState) => void;
  now?: () => number;
}) {
  const { token, userId, sessionTicket } = options.access;
  const now = options.now ?? Date.now;
  const controller = new AbortController();
  let disposed = false;
  let stopped = false;
  let locked = false;
  let state = emptyMobileWalletState();
  // Receipt contact exists only for this exact view's explicit create operation.
  let frozenCreate: Readonly<CreateTopupInput> | null = null;
  let phone:
    | (EmailRegistrationChallenge & {
        canonical: string;
        provider: "sms_ru" | "prosto_sms";
      })
    | null = null;
  const active = () =>
    !disposed &&
    !stopped &&
    !controller.signal.aborted &&
    sessionTicket.active();
  const check = () => {
    sessionTicket.check();
    if (!active()) throw new Error("Wallet view ended");
  };
  const client = createClient(options.base, {
    native: true,
    fetch: options.fetch,
    token: () => token,
    signal: () => controller.signal,
  });
  function storage<T>(action: () => Promise<T>) {
    const previous = storageQueues.get(userId) ?? Promise.resolve();
    const result = previous.then(() => {
      check();
      return action();
    });
    const tail = result.then(
      () => {},
      () => {},
    );
    storageQueues.set(userId, tail);
    void tail.then(() => {
      if (storageQueues.get(userId) === tail) storageQueues.delete(userId);
    });
    return result;
  }
  function commit(patch: Partial<MobileWalletState>) {
    if (!active()) return;
    state = { ...state, ...patch };
    options.publish(state);
  }
  function endView() {
    if (stopped) return;
    stopped = true;
    phone = null;
    frozenCreate = null;
    controller.abort();
    state = { ...emptyMobileWalletState(), closed: true };
    if (!disposed) options.publish(state);
  }
  const onAbort = () => endView();
  sessionTicket.signal.addEventListener("abort", onAbort, { once: true });
  if (sessionTicket.signal.aborted) endView();
  async function work(
    action: () => Promise<void>,
    failure = "Не удалось выполнить действие. Проверьте состояние и попробуйте снова.",
  ) {
    if (!active() || locked) return;
    locked = true;
    commit({ busy: true, error: "", notice: "" });
    try {
      await action();
      check();
    } catch (error) {
      if (!active()) return;
      if (
        error instanceof ApiError &&
        (error.status === 401 || error.status === 403)
      ) {
        endView();
        options.onAccessDenied();
      } else
        commit({
          error:
            error instanceof ApiError && error.status === 429
              ? "Слишком много попыток. Подождите и попробуйте позже."
              : error instanceof ApiError && error.status === 400
                ? "Проверьте введённые данные или код из последней SMS."
                : error instanceof ApiError && error.status === 409
                  ? "Состояние изменилось. Обновите данные перед повтором."
                  : failure,
        });
    } finally {
      if (active()) {
        locked = false;
        commit({ busy: false });
      }
    }
  }
  async function ownerPreflight() {
    check();
    const dashboard = await client.dashboard();
    check();
    if (dashboard.user.id !== userId) {
      endView();
      options.onAccessDenied();
      throw new Error("Wallet owner changed");
    }
    if (
      dashboard.user.mustChangePassword ||
      dashboard.user.serviceConsentRequired
    )
      throw new Error("Account action unavailable");
  }
  async function paymentOrder(value: TopupOrder) {
    check();
    const order = topupOrderSchema.parse(value);
    const attempt = state.attempt;
    if (
      !attempt ||
      order.amountKopeks !== attempt.amountKopeks ||
      (attempt.orderId && order.orderId !== attempt.orderId)
    )
      throw new Error("Payment identity mismatch");
    const saved = { ...attempt, orderId: order.orderId };
    await storage(() => options.store.save(JSON.stringify(saved)));
    check();
    const incomplete = walletIncompleteCreation(order);
    if (!incomplete) frozenCreate = null;
    commit({
      attempt: saved,
      order,
      canResumeCreation: incomplete,
      resumeNeedsEmail: incomplete && !frozenCreate,
    });
    if (order.credited) {
      await options.onBalanceChanged();
      check();
    }
  }
  async function recoverPayment() {
    const attempt = state.attempt;
    if (!attempt) return;
    let value: TopupOrder;
    try {
      value = attempt.orderId
        ? await client.topupOrder(attempt.orderId)
        : await client.topupAttempt(attempt.requestId);
      check();
    } catch (error) {
      check();
      if (
        !attempt.orderId &&
        error instanceof ApiError &&
        error.status === 404
      ) {
        commit({
          canResumeCreation: true,
          resumeNeedsEmail: !frozenCreate,
          notice:
            "Создание платежа не завершено. Можно продолжить эту попытку.",
        });
        return;
      }
      throw error;
    }
    await paymentOrder(value);
  }
  async function freshPhonePolicy() {
    const policy = await client.phoneVerificationPolicy();
    check();
    commit({ phonePolicy: policy });
    return policy;
  }
  async function phoneAdmission(expected?: "sms_ru" | "prosto_sms") {
    await ownerPreflight();
    const policy = await freshPhonePolicy();
    if (
      policy.phoneVerification !== "required" ||
      policy.giftStatus !== "eligible" ||
      policy.deliveryProvider === "none" ||
      (expected && policy.deliveryProvider !== expected)
    ) {
      phone = null;
      commit({ phoneChallenge: null });
      throw new Error("Phone admission changed");
    }
    return policy.deliveryProvider;
  }
  function rememberPhone(
    challenge: EmailRegistrationChallenge,
    canonical: string,
    provider: "sms_ru" | "prosto_sms",
  ) {
    check();
    phone = { ...challenge, canonical, provider };
    const resendAt = now() + Math.max(60, challenge.resendAfterSeconds) * 1000;
    commit({
      phoneChallenge: {
        expiresAt: challenge.expiresAt,
        resendAt,
      },
      phoneRetryAt: Math.max(state.phoneRetryAt, resendAt),
    });
  }
  async function historyPage(more: boolean) {
    const cursor = more ? state.nextHistoryCursor : null;
    if (more && !cursor) return;
    const page = await client.balanceHistory(cursor ? { cursor } : {});
    check();
    if (page.userId !== userId) throw new Error("History owner mismatch");
    const entries = more ? [...state.history, ...page.entries] : page.entries;
    if (new Set(entries.map((entry) => entry.id)).size !== entries.length)
      throw new Error("History repeated");
    commit({
      history: entries,
      historyLoaded: true,
      nextHistoryCursor: page.nextCursor,
    });
  }
  return {
    snapshot: () => state,
    load: () =>
      work(async () => {
        await ownerPreflight();
        const raw = await storage(() => options.store.load());
        check();
        const attempt = parseWalletAttempt(raw, userId);
        commit({ attempt, paymentReady: true });
        const available = await client.paymentAvailability();
        check();
        commit({ paymentsAvailable: available.available });
        await freshPhonePolicy();
        if (attempt) await recoverPayment();
      }, "Не удалось загрузить кабинет или восстановить платёж. Если вы уже оплачивали, не оплачивайте повторно."),
    refresh: () =>
      work(async () => {
        await ownerPreflight();
        const available = await client.paymentAvailability();
        check();
        commit({ paymentsAvailable: available.available });
        await freshPhonePolicy();
        await options.onBalanceChanged();
        check();
      }),
    createPayment: (amount: string, email: string) =>
      work(async () => {
        if (!state.paymentReady || state.attempt)
          throw new Error("Previous payment unresolved");
        const amountKopeks = walletAmountKopeks(amount);
        if (amountKopeks === null) {
          commit({ error: "Укажите сумму от 1 до 10 000 ₽." });
          return;
        }
        const parsed = createTopupSchema.safeParse({
          requestId: options.requestId(),
          amountKopeks,
          receiptEmail: email.trim(),
        });
        if (!parsed.success) {
          commit({ error: "Укажите корректную электронную почту для чека." });
          return;
        }
        const input: CreateTopupInput = parsed.data;
        await ownerPreflight();
        const admission = await client.paymentAvailability();
        check();
        commit({ paymentsAvailable: admission.available });
        if (!admission.available) {
          commit({ error: "Пополнение пока недоступно." });
          return;
        }
        const attempt: WalletPaymentAttempt = {
          version: 1,
          userId,
          requestId: input.requestId,
          amountKopeks: input.amountKopeks,
        };
        // Persist the non-sensitive identity before the only POST. Never store email.
        await storage(() => options.store.save(JSON.stringify(attempt)));
        check();
        frozenCreate = Object.freeze({ ...input });
        commit({
          attempt,
          order: null,
          canResumeCreation: false,
          resumeNeedsEmail: false,
        });
        const order = await client.createTopup(input);
        check();
        await paymentOrder(order);
        const url = walletCheckoutUrl(order);
        if (url) {
          check();
          await options.openCheckout(url);
          check();
          commit({
            notice: "После оплаты вернитесь сюда и проверьте её статус.",
          });
        }
      }, "Не удалось подтвердить создание платежа. Нажмите «Проверить оплату»; не создавайте повторный платёж."),
    resumePayment: (email: string) =>
      work(async () => {
        const attempt = state.attempt;
        if (
          !attempt ||
          !state.canResumeCreation ||
          (state.order && !walletIncompleteCreation(state.order))
        )
          return;
        await ownerPreflight();
        const admission = await client.paymentAvailability();
        check();
        commit({ paymentsAvailable: admission.available });
        if (!admission.available) {
          commit({ error: "Пополнение пока недоступно." });
          return;
        }
        // Re-read the exact persisted attempt immediately before any explicit POST.
        // A delayed original request may already have created a payable/final order.
        let incomplete = false;
        let current: TopupOrder | null = null;
        try {
          current = await client.topupAttempt(attempt.requestId);
          check();
        } catch (error) {
          check();
          if (
            !attempt.orderId &&
            error instanceof ApiError &&
            error.status === 404
          )
            incomplete = true;
          else throw error;
        }
        if (current) {
          await paymentOrder(current);
          incomplete = walletIncompleteCreation(current);
        }
        if (!incomplete) return;
        const parsed = createTopupSchema.safeParse(
          frozenCreate ?? {
            requestId: attempt.requestId,
            amountKopeks: attempt.amountKopeks,
            receiptEmail: email.trim(),
          },
        );
        if (!parsed.success) {
          commit({
            resumeNeedsEmail: true,
            error: "Укажите ту же почту для чека, что в исходной попытке.",
          });
          return;
        }
        const input = parsed.data;
        if (
          input.requestId !== attempt.requestId ||
          input.amountKopeks !== attempt.amountKopeks
        )
          throw new Error("Payment intent changed");
        frozenCreate = Object.freeze({ ...input });
        await storage(() => options.store.save(JSON.stringify(state.attempt)));
        check();
        commit({ canResumeCreation: false, resumeNeedsEmail: false });
        // A fresh, explicit action may repeat only the original idempotent identity.
        // A conflict does not trigger a lookup or another POST automatically.
        const value = await client.createTopup(input);
        check();
        await paymentOrder(value);
        const url = walletCheckoutUrl(value);
        if (url) {
          check();
          await options.openCheckout(url);
          check();
          commit({
            notice: "После оплаты вернитесь сюда и проверьте её статус.",
          });
        }
      }, "Создание пока не подтверждено. Проверьте эту попытку ещё раз; не создавайте новый платёж."),
    checkPayment: () =>
      work(async () => {
        const attempt = state.attempt;
        if (!attempt) return;
        await ownerPreflight();
        if (
          !attempt.orderId ||
          !state.order ||
          walletIncompleteCreation(state.order)
        ) {
          await recoverPayment();
          return;
        }
        const order = attempt.orderId
          ? await client.reconcileTopup(attempt.orderId)
          : await client.topupAttempt(attempt.requestId);
        check();
        await paymentOrder(order);
      }, "Статус оплаты пока не подтверждён. Попробуйте проверить позже; не оплачивайте повторно."),
    openPayment: () =>
      work(async () => {
        const url = state.order && walletCheckoutUrl(state.order);
        if (!url) return;
        check();
        await options.openCheckout(url);
        check();
        commit({
          notice: "После оплаты вернитесь сюда и проверьте её статус.",
        });
      }, "Не удалось открыть оплату. Попробуйте ещё раз."),
    newPayment: () =>
      work(async () => {
        if (
          !state.order ||
          (!state.order.credited && state.order.status !== "canceled")
        )
          return;
        await ownerPreflight();
        const current = await client.topupOrder(state.order.orderId);
        check();
        await paymentOrder(current);
        if (!current.credited && current.status !== "canceled") return;
        await storage(() => options.store.clear());
        check();
        frozenCreate = null;
        commit({
          attempt: null,
          order: null,
          canResumeCreation: false,
          resumeNeedsEmail: false,
        });
      }),
    startPhone: (raw: string) =>
      work(async () => {
        if (state.phoneChallenge || now() < state.phoneRetryAt) return;
        const parsed = russianMobilePhoneSchema.safeParse(raw);
        if (!parsed.success) {
          commit({
            error: "Укажите российский мобильный номер: +7 9XX XXX-XX-XX.",
          });
          return;
        }
        const provider = await phoneAdmission();
        commit({ phoneRetryAt: now() + 60_000 });
        const challenge = await client.beginPhoneVerification(
          parsed.data,
          provider,
        );
        check();
        rememberPhone(challenge, parsed.data, provider);
        commit({ notice: "Введите код из SMS." });
      }, "Отправка SMS не подтверждена. Код ещё может прийти. Подождите перед новой попыткой."),
    resendPhone: () =>
      work(async () => {
        const current = phone;
        if (
          !current ||
          !state.phoneChallenge ||
          walletPhoneClock(state.phoneChallenge, now()).expired ||
          now() < state.phoneChallenge.resendAt
        )
          return;
        await phoneAdmission(current.provider);
        commit({
          phoneRetryAt: now() + 60_000,
          phoneChallenge: {
            ...state.phoneChallenge!,
            resendAt: now() + 60_000,
          },
        });
        const challenge = await client.resendPhoneVerification(
          current.challengeId,
          current.proof,
          current.canonical,
          current.provider,
        );
        check();
        rememberPhone(challenge, current.canonical, current.provider);
        commit({ notice: "Новый код заменит предыдущий." });
      }, "Отправка новой SMS не подтверждена. Подождите: код ещё может прийти."),
    confirmPhone: (code: string) =>
      work(async () => {
        const current = phone;
        if (!current || !state.phoneChallenge) return;
        if (walletPhoneClock(state.phoneChallenge, now()).expired) {
          phone = null;
          commit({
            phoneChallenge: null,
            error: "Код истёк. Получите новый код.",
          });
          return;
        }
        if (!/^[0-9]{6}$/.test(code)) {
          commit({ error: "Введите 6 цифр из SMS." });
          return;
        }
        await ownerPreflight();
        const receipt = await client.confirmPhoneVerification(
          current.challengeId,
          current.proof,
          current.canonical,
          code,
        );
        check();
        phone = null;
        commit({
          phoneChallenge: null,
          giftReceipt: receipt,
          notice: "Телефон подтверждён. Подарок уже на балансе.",
        });
        await options.onBalanceChanged();
        check();
        await freshPhonePolicy();
      }, "Не удалось подтвердить телефон. Проверьте код или обновите статус подарка."),
    changePhone: () => {
      if (!active() || locked) return;
      phone = null;
      commit({ phoneChallenge: null, error: "", notice: "" });
    },
    loadHistory: (more = false) => work(() => historyPage(more)),
    loadDocuments: () =>
      work(async () => {
        const [receipts, refunds] = await Promise.all([
          client.npdReceipts(),
          client.paymentRefunds(),
        ]);
        check();
        if (receipts.tasks.some((receipt) => receipt.userId !== userId))
          throw new Error("Receipt owner mismatch");
        commit({
          receipts: receipts.tasks,
          refunds: refunds.refunds,
          documentsLoaded: true,
        });
      }),
    dispose() {
      if (disposed) return;
      disposed = true;
      sessionTicket.signal.removeEventListener("abort", onAbort);
      endView();
    },
  };
}
