import { PostpayCharges } from "@citygo/db";
import {
  selectPostpayRouterAdapter,
  type PostpayRouterProfile,
} from "./postpay-router-profile.js";
import { chatDeltaChunks } from "./chat-delta-chunks.js";
import { assistantInstructionOptions } from "./assistant-instruction-options.js";
import {
  PostpayReconciler,
  type PostpayReconcileScheduler,
} from "./postpay-reconciler.js";
import { registerBalanceHistoryApi } from "./balance-history.js";
import { registerConversationExport } from "./conversation-export.js";
import { registerAssistantContext } from "./assistant-context.js";
import Fastify, {
  type FastifyReply,
  type FastifyRequest,
  type RouteHandlerMethod,
  type RouteShorthandOptions,
} from "fastify";
import { registerResultDiscussionApi } from "./result-discussion.js";
import { registerConversationMessageSearch } from "./conversation-message-search.js";
import { registerConversationTitles } from "./conversation-titles.js";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  chatInputSchema,
  completionSchema,
  questStartSchema,
  registrationWithConsentsSchema,
  serviceConsentChoiceSchema,
  aiModesConsentChoiceSchema,
  loginSchema,
  changePasswordSchema,
  changeRoleSchema,
  messageIdSchema,
  messengerProviderSchema,
  setMessageFavoriteSchema,
  favoriteMessagesQuerySchema,
  conversationStartSchema,
  conversationListQuerySchema,
  conversationMessagesQuerySchema,
  conversationMessageContextParamsSchema,
  conversationMessageContextQuerySchema,
  conversationHistoryIdSchema,
  conversationIdSchema,
  questionnaireSchema,
  aiConsentSchema,
  aiRoutingInputSchema,
  aiBudgetInputSchema,
  aiCreditGrantSchema,
  aiCreditReconcileSchema,
  CITYGO_10X_TARIFF,
  LEGACY_AT_COST_TARIFF,
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  REQUEST_ID_HEADER,
  supportsContractVersion,
  errorMetadata,
  errorCodeForStatus,
  validateWebSourcesForAnswer,
  type WebSources,
  type StreamEvent,
  type ModelGeneration,
  type AiPolicy,
  type AiRouting,
  type HousingStorageLimits,
  type MessengerProvider,
} from "@citygo/contracts";
import {
  Repository,
  ConversationMemory,
  AccountAccess,
  ServiceConsents,
  MessageFavorites,
  ensureConversation,
  DomainError,
  AiCreditLedger,
  AiCreditCharges,
  GigaChatFixedFees,
  PaymentRefunds,
  PaymentAdmission,
  assertRealAiDatabaseSafety,
  assertTestPaymentsDatabaseSafety,
  type Database,
  HousingStoredDataError,
  verifyHousingReadiness,
} from "@citygo/db";
import {
  readConfig,
  effectiveLlmLimits,
  validateMaximumWebSearchConfig,
  validateCreditReservationConfig,
  validateVerificationDeliveryConfig,
} from "@citygo/config";
import { instructions, profileContext, routeAgent } from "@citygo/agents";
import { redactPaths } from "@citygo/observability";
import {
  RouterAIInsufficientFundsError,
  type StreamingProvider,
} from "@citygo/llm";
import {
  hashPassword,
  verifyPassword,
  tokenHash,
  maxWebSessionHash,
  newToken,
} from "./auth.js";
import { createAiControl } from "./ai-control.js";
import type { ProviderMap } from "./provider.js";
import { createAiExecution } from "./ai-execution.js";
import { createAssistantModes, type ModeProviders } from "./ai-modes.js";
import { ApiDrain, registerDrain } from "./shutdown.js";
import { buildConversationContext } from "./conversation-context.js";
import { buildModelConversationContext } from "./model-conversation-context.js";
import {
  observeChatClientDisconnect,
  recoverCompletedChatCharge,
  LegacyCompletedChargeRecovery,
} from "./ai-credit-recovery.js";
import { registerSyntheticHousingApi } from "./housing.js";
import { registerHousingWorkspaceApi } from "./housing-workspace.js";
import { registerPersonalPlanApi } from "./personal-plan.js";
import { registerPlanChecklistApi } from "./plan-checklist.js";
import { registerHumanSupportApi } from "./human-support.js";
import {
  preparePayments,
  registerPaymentTopups,
  type PaymentClient,
} from "./payments.js";
import { registerNpdReceipts } from "./npd-receipts.js";
import {
  prepareRefunds,
  registerPaymentRefunds,
  type RefundClient,
} from "./payment-refunds.js";
import {
  registerR1SyntheticPermissionHttp,
  type R1SyntheticPermissionHttpOptions,
} from "./r1-permission-http.js";
import {
  PaymentNotificationInbox,
  PAYMENT_NOTIFICATION_PATH,
  MAX_TEST_PAYMENT_NOTIFICATION_PATH,
  registerPaymentNotifications,
} from "./payment-notifications.js";
import {
  createPaymentAdmissionBinding,
  registerPaymentAdmission,
  registerPaymentReconciliation,
} from "./payment-admission.js";
import type { PaymentReconcileScheduler } from "./payment-reconciler.js";
import {
  registerEmailRegistration,
  type RegistrationEmailDelivery,
} from "./email-registration.js";
import {
  configuredEmailDelivery,
  configuredPasswordRecoveryDelivery,
  configuredPhoneDelivery,
} from "./verification-delivery/configured.js";
import {
  registerPasswordRecovery,
  type PasswordRecoveryEmailDelivery,
} from "./password-recovery.js";
import {
  registerPhoneVerification,
  type PhoneVerificationDelivery,
} from "./phone-verification.js";
import { registerAccountProfile } from "./account-profile.js";
import { registerAdminPhoneContacts } from "./admin-phone-contacts.js";
import { registerMiniAppLaunch } from "./mini-app-launch/http.js";
import { registerMessengerAccounts } from "./mini-app-launch/account.js";
import { registerMiniAppFunnel } from "./mini-app-funnel.js";
import {
  registerTelegramStarsTest,
  TELEGRAM_STARS_TEST_WEBHOOK_PATH,
} from "./telegram-stars/http.js";
import {
  registerCustomerObservability,
  serializeRequestLog,
} from "./customer-observability.js";

export async function buildApp(options: {
  db: Database;
  provider?: StreamingProvider;
  providers?: ProviderMap;
  config?: ReturnType<typeof readConfig>;
  testing?: boolean;
  drain?: ApiDrain;
  housingLimits?: Partial<HousingStorageLimits>;
  syntheticPermissions?: R1SyntheticPermissionHttpOptions;
  paymentClient?: PaymentClient;
  refundClient?: RefundClient;
  paymentReconcileScheduler?: PaymentReconcileScheduler;
  postpayReconcileScheduler?: PostpayReconcileScheduler;
  emailRegistrationDelivery?: RegistrationEmailDelivery;
  passwordRecoveryDelivery?: PasswordRecoveryEmailDelivery;
  phoneVerificationDelivery?: PhoneVerificationDelivery;
  modeProviders?: ModeProviders;
  syntheticMiniAppChat?: boolean;
  syntheticMaxPayments?: boolean;
  telegramStarsTest?: Omit<
    Parameters<typeof registerTelegramStarsTest>[1],
    "actor" | "onPaid"
  >;
}) {
  const drain = options.drain ?? new ApiDrain();
  const config = options.config ?? readConfig();
  const syntheticMaxPayments = options.syntheticMaxPayments === true;
  if (
    syntheticMaxPayments &&
    (config.NODE_ENV !== "test" ||
      options.testing !== true ||
      config.YOOKASSA_MODE !== "test" ||
      !options.paymentClient ||
      !options.refundClient)
  )
    throw new Error("MAX test payments require the isolated payment harness");
  const syntheticPaymentBrowserOrigin = "http://localhost:3000";
  if (
    options.telegramStarsTest &&
    (config.NODE_ENV !== "test" || options.testing !== true)
  ) {
    throw new Error(
      "Telegram Stars fixtures require the isolated test harness",
    );
  }
  const postpayMode = config.AI_CUSTOMER_BILLING_MODE === "postpay_actual_v1";
  if (
    options.postpayReconcileScheduler &&
    (config.NODE_ENV !== "test" || options.testing !== true)
  )
    throw new Error("Synthetic postpay scheduler requires test harness");
  validateCreditReservationConfig(config);
  validateVerificationDeliveryConfig(config);
  if (
    options.modeProviders &&
    (config.NODE_ENV !== "test" || options.testing !== true)
  )
    throw new Error(
      "Synthetic mode adapters require the isolated test harness",
    );
  if (
    options.syntheticMiniAppChat &&
    (config.NODE_ENV !== "test" ||
      options.testing !== true ||
      config.AI_ASSISTANT_MODES !== "enabled" ||
      !options.modeProviders?.maximum ||
      !options.modeProviders.balanced ||
      !options.modeProviders.minimum)
  )
    throw new Error(
      "Synthetic mini app chat requires three test mode adapters",
    );
  if (
    (options.emailRegistrationDelivery ||
      options.passwordRecoveryDelivery ||
      options.phoneVerificationDelivery) &&
    (config.NODE_ENV !== "test" || options.testing !== true)
  )
    throw new Error(
      "Synthetic registration delivery requires the isolated test harness",
    );
  if (
    options.paymentReconcileScheduler &&
    (config.NODE_ENV !== "test" || options.testing !== true)
  )
    throw new Error(
      "Synthetic payment scheduler requires the isolated test harness",
    );
  const paymentClient = preparePayments(config, {
    testing: options.testing,
    client: options.paymentClient,
  });
  const refundClient = prepareRefunds(config, {
    testing: options.testing,
    client: options.refundClient,
  });
  if (
    paymentClient &&
    config.YOOKASSA_MODE === "test" &&
    (options.provider ||
      Object.values(options.providers ?? {}).some(Boolean) ||
      Object.values(options.modeProviders ?? {}).some(Boolean))
  )
    throw new Error(
      "Test checkout cannot be combined with injected AI providers",
    );
  if (paymentClient) {
    if (config.YOOKASSA_MODE === "test")
      await assertTestPaymentsDatabaseSafety(options.db);
    else await assertRealAiDatabaseSafety(options.db);
  }
  // No environment activation or server/deploy wiring. Even an injected
  // config must have BOTH test mode and the explicit test harness flag.
  if (
    options.syntheticPermissions !== undefined &&
    (config.NODE_ENV !== "test" || options.testing !== true)
  )
    throw new Error(
      "R1 permission HTTP is available only in a synthetic test harness",
    );
  // Also guard explicitly supplied config objects, not just readConfig callers.
  if (
    config.NODE_ENV === "production" &&
    config.R1_HOUSING_API_MODE !== "disabled"
  )
    throw new Error(
      "R1 housing API is synthetic-only; production activation is not implemented",
    );
  const creditCharging = config.AI_CREDIT_MODE !== "disabled";
  const tariff =
    config.AI_CREDIT_MODE === "routerai_citygo_10x"
      ? CITYGO_10X_TARIFF
      : LEGACY_AT_COST_TARIFF;
  const chargingStatus =
    config.AI_CREDIT_MODE === "disabled"
      ? "not_connected"
      : config.AI_CREDIT_MODE;
  const paymentBinding = createPaymentAdmissionBinding(config);
  const paymentAdmission = paymentBinding
    ? new PaymentAdmission(options.db, paymentBinding)
    : undefined;
  const topUpAvailable = async () =>
    !!paymentClient &&
    (config.YOOKASSA_MODE !== "live" ||
      config.YOOKASSA_FISCAL_PROFILE === "citygo_service_full_payment_v1") &&
    (paymentAdmission ? (await paymentAdmission.statusUser()).available : true);
  const providers: ProviderMap = { ...options.providers };
  if (options.provider) providers[options.provider.name] = options.provider;
  const modes = createAssistantModes(config, options.modeProviders);
  const nativeWebProfile =
    config.AI_MAXIMUM_WEB_SEARCH === "routerai_native_candidate_v1" ||
    config.AI_MAXIMUM_WEB_SEARCH === "routerai_native_postpay_test_v1" ||
    config.AI_MAXIMUM_WEB_SEARCH === "routerai_native_postpay_v1";
  const nativeWebSourcesAllowed = () => {
    validateMaximumWebSearchConfig(config);
    if (config.AI_MAXIMUM_WEB_SEARCH === "routerai_native_postpay_v1")
      return config.AI_CREDIT_MODE === "routerai_citygo_10x" && postpayMode;
    return (
      config.NODE_ENV !== "production" &&
      ((config.AI_MAXIMUM_WEB_SEARCH === "routerai_native_candidate_v1" &&
        config.AI_CREDIT_MODE === "disabled") ||
        (config.AI_MAXIMUM_WEB_SEARCH === "routerai_native_postpay_test_v1" &&
          config.NODE_ENV === "test" &&
          config.AI_CREDIT_MODE === "routerai_citygo_10x" &&
          postpayMode))
    );
  };
  const control = createAiControl(config, providers, modes);
  const repo = new Repository(
    options.db,
    creditCharging,
    tariff,
    topUpAvailable,
    config.AI_CREDIT_RESERVATION_MODE,
    config.AI_MINIMUM_FIXED_FEE === "enabled",
    modes?.legacyBalancedCompatibility,
    config.AI_REQUEST_COST_LIMIT_MODE,
    config.AI_CUSTOMER_BILLING_MODE,
  );
  const accounts = new AccountAccess(options.db);
  const conversationMemory = new ConversationMemory(options.db);
  const registrationAiPolicy = (routing: AiRouting) =>
    control.resolve(routing).policy;
  const serviceConsents = new ServiceConsents(
    options.db,
    registrationAiPolicy,
    modes?.legacyBalancedCompatibility,
  );
  const credit = new AiCreditLedger(
    options.db,
    chargingStatus,
    topUpAvailable,
    config.AI_CREDIT_RESERVATION_MODE,
    config.AI_MINIMUM_FIXED_FEE === "enabled",
    config.AI_REQUEST_COST_LIMIT_MODE,
    config.AI_CUSTOMER_BILLING_MODE,
  );
  const charges = new AiCreditCharges(
    options.db,
    tariff,
    config.AI_CREDIT_RESERVATION_MODE,
  );
  const gigaFees =
    config.AI_MINIMUM_FIXED_FEE === "enabled"
      ? new GigaChatFixedFees(options.db, config.AI_CUSTOMER_BILLING_MODE)
      : undefined;
  // Quarantine survives process restarts and changing YOOKASSA_MODE back to
  // disabled. A per-admission DB guard also protects already running replicas.
  if (
    config.LLM_PROVIDER !== "disabled" ||
    Object.values(providers).some(Boolean)
  )
    await assertRealAiDatabaseSafety(options.db);
  async function reconcileCharge(
    userId: string,
    holdId: string,
    signal: AbortSignal = AbortSignal.timeout(5000),
    automaticLegacy = false,
  ) {
    signal.throwIfAborted();
    const charge = await charges.get(userId, holdId);
    signal.throwIfAborted();
    if (charge.receipt) return credit.status(userId);
    const adapter = [
      ...(modes?.routes.map((route) => ({
        adapter: route.provider,
        upstream: route.upstream,
      })) ?? []),
      { adapter: providers.routerai, upstream: config.ROUTERAI_UPSTREAM },
    ].find(
      (profile) =>
        profile.adapter?.name === "routerai" &&
        profile.adapter.model === charge.model &&
        profile.upstream === charge.upstream,
    )?.adapter;
    if (!charge.response_complete || !charge.generation_id)
      throw new DomainError(
        409,
        "Ответ не подтверждён как завершённый. Нужна ручная сверка с RouterAI; автоматическое освобождение запрещено.",
      );
    if (!adapter?.readCharge || adapter.model !== charge.model)
      throw new DomainError(
        409,
        "Для сверки требуется исходная конфигурация RouterAI.",
      );
    const receipt = await adapter.readCharge(
      charge.generation_id,
      holdId,
      AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    );
    signal.throwIfAborted();
    if (automaticLegacy)
      return charges.settleCompletedAutomatically(userId, holdId, receipt);
    await charges.settle(userId, holdId, receipt);
    return credit.status(userId);
  }
  const postpay = new PostpayCharges(options.db);
  async function reconcilePostpay(
    userId: string,
    id: string,
    signal: AbortSignal = AbortSignal.timeout(5000),
  ) {
    const charge = await postpay.get(userId, id);
    if (charge.state === "settled") return true;
    if (!charge.generation_id || !charge.dispatched) return false;
    const candidates: PostpayRouterProfile[] = [
      ...(modes?.routes.map((route) => ({
        adapter: route.provider,
        upstream: route.upstream,
        protocol: route.protocol,
        executionKey: route.execution.key,
        policyId: route.policy.id,
      })) ?? []),
      {
        adapter: providers.routerai,
        upstream: config.ROUTERAI_UPSTREAM,
        protocol: "chat/completions" as const,
        executionKey: null,
        policyId: null,
      },
    ];
    const adapter = selectPostpayRouterAdapter(candidates, charge);
    if (!adapter) return false;
    signal.throwIfAborted();
    const receipt = await adapter.readCharge(
      charge.generation_id,
      id,
      AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    );
    signal.throwIfAborted();
    return postpay.settleRouter(userId, id, receipt);
  }
  const executions = modes
    ? [
        ...modes.routes
          .filter((route) => route.provider)
          .map((route) => route.execution),
        ...(modes.legacyBalancedCompatibility
          ? [modes.legacyBalancedCompatibility.execution]
          : []),
      ]
    : control.options.flatMap((option) =>
        option.policy ? [createAiExecution(config, option.policy)] : [],
      );
  await repo.initializeAiRouting(
    control.options.find(
      (entry) =>
        entry.provider === (modes ? "routerai" : options.provider?.name),
    )?.policy ?? null,
  );
  const currentAi = async () => control.resolve(await repo.aiRouting());
  const app = Fastify({
    logger: options.testing
      ? false
      : { redact: redactPaths, serializers: { req: serializeRequestLog } },
    bodyLimit: 16 * 1024,
    genReqId: () => randomUUID(),
    trustProxy: config.TRUSTED_PROXY_CIDRS.length
      ? config.TRUSTED_PROXY_CIDRS
      : false,
  });
  if (postpayMode) {
    const legacyRecovery = new LegacyCompletedChargeRecovery({
      list: (after, limit) => charges.completedUnresolvedAfter(after, limit),
      reconcile: async ({ userId, holdId }, signal) =>
        (await reconcileCharge(userId, holdId, signal, true)) === true,
    });
    const reconciler = new PostpayReconciler({
      scheduler: options.postpayReconcileScheduler,
      run: async (limit, signal) => {
        let processed = 0,
          retained = 0;
        // This lane never participates in new-message admission or readiness.
        // Reserve at most ONE of the existing ten slots; a pending legacy cost
        // cannot consume the whole current-postpay queue or pause its budget.
        try {
          const legacy = await legacyRecovery.run(signal);
          processed += legacy.processed;
          retained += legacy.retained;
        } catch {
          signal.throwIfAborted();
          app.log.warn(
            { code: "AI_LEGACY_COST_PENDING" },
            "Legacy cost verification pending",
          );
        }
        for (let n = processed + retained; n < limit && !signal.aborted; n++) {
          const item = await postpay.claimDue();
          if (!item) break;
          try {
            if (
              await reconcilePostpay(
                item.attempt.user_id,
                item.attempt.id,
                signal,
              )
            )
              processed++;
            else retained++;
          } catch {
            retained++;
          } finally {
            await postpay.finishCheck(
              item.attempt.user_id,
              item.attempt.id,
              item.token,
            );
          }
        }
        return { processed, retained };
      },
    });
    app.addHook("onReady", async () => {
      reconciler.start();
    });
    app.addHook("onClose", async () => {
      await reconciler.stop();
    });
  }
  const secure = config.NODE_ENV === "production";
  registerDrain(app, drain);
  const sessionName = secure ? "__Host-citygo" : "citygo";
  const maxWebSessionName = "__Host-citygo-max";
  const maxWebSessionHeader = "x-citygo-session-context";
  const maxWebSessionAvailable =
    !!config.MAX_MINI_APP_BOT_TOKEN &&
    new URL(config.WEB_ORIGIN).protocol === "https:";
  const cookieOptions = {
    path: "/",
    httpOnly: true,
    secure,
    sameSite: "lax" as const,
  };
  const maxWebCookieOptions = {
    ...cookieOptions,
    secure: true,
    sameSite: "none" as const,
    partitioned: true,
  };
  await app.register(cookie);
  await app.register(cors, {
    origin: syntheticMaxPayments
      ? [config.WEB_ORIGIN, syntheticPaymentBrowserOrigin]
      : config.WEB_ORIGIN,
    credentials: true,
    exposedHeaders: [CONTRACT_VERSION_HEADER, REQUEST_ID_HEADER],
  });
  app.addHook("onRequest", async (request, reply) => {
    reply
      .header(CONTRACT_VERSION_HEADER, CONTRACT_VERSION)
      .header(REQUEST_ID_HEADER, request.id)
      .header("Cache-Control", "no-store");
    // CORS preflight has no version value. Health/readiness are not v1 resources.
    if (request.method === "OPTIONS" || !request.url.startsWith("/v1/")) return;
    if (
      !supportsContractVersion(
        request.headers[CONTRACT_VERSION_HEADER.toLowerCase()],
      )
    )
      throw new DomainError(
        400,
        "Версия приложения не поддерживается. Обновите приложение перед продолжением.",
        "CONTRACT_VERSION_UNSUPPORTED",
      );
  });
  // The limiter installs an onRoute hook: register it before declaring routes.
  await app.register(rateLimit, {
    max: 120,
    timeWindow: "1 minute",
  });
  const dummyHash = hashPassword(randomUUID());
  const bearer = (authorization?: string) =>
    authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined;
  type SessionRequest = Pick<FastifyRequest, "headers" | "cookies">;
  function isMaxWeb(request: SessionRequest) {
    return request.headers[maxWebSessionHeader] === "max-web";
  }
  function hashBrowserSession(request: SessionRequest, token: string) {
    return isMaxWeb(request) ? maxWebSessionHash(token) : tokenHash(token);
  }
  function sessionTokenHash(request: SessionRequest) {
    const token = isMaxWeb(request)
      ? request.cookies[maxWebSessionName]
      : (bearer(request.headers.authorization) ?? request.cookies[sessionName]);
    return token ? hashBrowserSession(request, token) : undefined;
  }
  function setBrowserSession(reply: FastifyReply, token: string) {
    const maxWeb = isMaxWeb(reply.request);
    reply.setCookie(maxWeb ? maxWebSessionName : sessionName, token, {
      ...(maxWeb ? maxWebCookieOptions : cookieOptions),
      maxAge: 7 * 86400,
    });
  }
  async function authenticateSession(
    request: SessionRequest,
    allowPasswordChange = false,
    allowConsentRecovery = false,
  ) {
    const hash = sessionTokenHash(request);
    const user = hash ? await repo.session(hash) : undefined;
    if (!user) throw new DomainError(401, "Войдите в аккаунт");
    const account = await accounts.info(user.id);
    if (!account) throw new DomainError(401, "Войдите в аккаунт");
    if (account.mustChangePassword && !allowPasswordChange)
      throw new DomainError(
        403,
        "Сначала измените временный пароль в личном кабинете",
      );
    const consent = await serviceConsents.state(account.id);
    if (
      consent.serviceConsentRequired &&
      !allowPasswordChange &&
      !allowConsentRecovery
    )
      throw new DomainError(
        403,
        "Подтвердите согласие на обработку персональных данных для использования CityGo.",
        "SERVICE_CONSENT_REQUIRED",
      );
    return {
      account: {
        ...account,
        serviceConsentRequired: consent.serviceConsentRequired,
        currentAiConsentRequired: consent.currentAiConsentRequired,
      },
      messengerProvider: user.messengerProvider,
      // The request selects a cookie, never a messenger identity. Password and
      // verified email sessions in the frame use MAX's product restrictions.
      accessProvider: isMaxWeb(request)
        ? ("max" as const)
        : user.messengerProvider,
    };
  }
  async function authenticate(
    request: SessionRequest,
    allowPasswordChange = false,
    allowConsentRecovery = false,
  ) {
    return (
      await authenticateSession(
        request,
        allowPasswordChange,
        allowConsentRecovery,
      )
    ).account;
  }
  async function authenticateAdmin(
    request: Parameters<typeof authenticate>[0],
    allowConsentRecovery = false,
  ) {
    if (isMaxWeb(request))
      throw new DomainError(403, "Действие недоступно в веб-версии MAX.");
    const user = await authenticate(request, false, allowConsentRecovery);
    if (user.role !== "admin" && user.role !== "super_admin")
      throw new DomainError(403, "Доступ только для администратора");
    return user;
  }
  app.addHook("onRequest", async (request, reply) => {
    reply
      .header("X-Content-Type-Options", "nosniff")
      .header("Cache-Control", "no-store");
    if (request.headers[maxWebSessionHeader] !== undefined) {
      if (
        !isMaxWeb(request) ||
        request.headers.authorization !== undefined ||
        request.headers["x-citygo-client"] === "native"
      ) {
        throw new DomainError(400, "Недопустимый контекст входа.");
      }
      if (!maxWebSessionAvailable) {
        throw new DomainError(503, "Вход в веб-версии MAX недоступен.");
      }
      if (
        request.routeOptions.url?.startsWith("/v1/admin/") ||
        request.url.startsWith("/v1/mini-apps/telegram/")
      ) {
        throw new DomainError(403, "Действие недоступно в веб-версии MAX.");
      }
    }
    if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return;
    // Exact machine-only webhook routes use their own payment verification.
    if (
      request.method === "POST" &&
      ((config.YOOKASSA_MODE === "live" &&
        paymentClient &&
        request.url === PAYMENT_NOTIFICATION_PATH) ||
        (syntheticMaxPayments &&
          request.url === MAX_TEST_PAYMENT_NOTIFICATION_PATH) ||
        (options.telegramStarsTest &&
          request.url === TELEGRAM_STARS_TEST_WEBHOOK_PATH)) &&
      request.headers.origin === undefined &&
      request.headers.cookie === undefined &&
      request.headers.authorization === undefined
    )
      return;
    // Cookie-authenticated writes must be same-origin. Native clients use bearer sessions.
    if (
      request.headers.origin
        ? request.headers.origin !== config.WEB_ORIGIN &&
          !(
            syntheticMaxPayments &&
            request.headers.origin === syntheticPaymentBrowserOrigin
          )
        : !bearer(request.headers.authorization) &&
          request.headers["x-citygo-client"] !== "native"
    ) {
      throw new DomainError(403, "Недопустимый источник запроса");
    }
  });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HousingStoredDataError) {
      request.log.error(
        {
          code: "HOUSING_DATA_ERROR",
          reason: error.reason,
          ...error.context,
          requestId: request.id,
        },
        "Housing data failed",
      );
      return reply.code(500).send({
        ...errorMetadata("INTERNAL_ERROR", request.id),
        error: "Не удалось выполнить запрос",
      });
    }
    if (error instanceof z.ZodError)
      return reply.code(400).send({
        ...errorMetadata("VALIDATION_ERROR", request.id),
        error: "Проверьте поля формы",
        fields: error.flatten().fieldErrors,
      });
    if (error instanceof DomainError)
      return reply.code(error.statusCode).send({
        ...errorMetadata(error.code, request.id, error.currentVersion),
        error: error.message,
      });
    const status = (error as { statusCode?: number }).statusCode;
    if (status === 429)
      return reply.code(429).send({
        ...errorMetadata("RATE_LIMITED", request.id),
        error: "Слишком много запросов. Попробуйте позже.",
      });
    if ((error as { code?: string }).code === "23505")
      return reply.code(409).send({
        ...errorMetadata("CONFLICT", request.id),
        error: "Запись уже существует",
      });
    request.log.error(
      { code: (error as { code?: string }).code, requestId: request.id },
      "Request failed",
    );
    return reply
      .code(status && status >= 400 && status < 500 ? status : 500)
      .send({
        ...errorMetadata(errorCodeForStatus(status ?? 500), request.id),
        error: "Не удалось выполнить запрос",
      });
  });
  app.setNotFoundHandler((request, reply) =>
    reply.code(404).send({
      ...errorMetadata("NOT_FOUND", request.id),
      error: "Ресурс не найден",
    }),
  );
  app.get("/health", async () => ({
    service: "citygo-api",
    status: "ok",
    timestamp: new Date().toISOString(),
  }));
  app.get("/ready", async () => {
    try {
      const result = await options.db.query(
        "select name from citygo_migrations where name in ('0006_ai_budget.sql','0007_ai_user_daily_budget.sql','0008_ai_credit.sql','0009_ai_credit_charges.sql','0010_quest_plan_expand.sql','0011_quest_plan_validate.sql','0013_account_access.sql','0014_citygo_credit.sql','0015_yookassa_orders.sql','0016_npd_receipts.sql','0017_credit_source_lots.sql','0018_payment_refunds.sql','0019_yookassa_live_orders.sql','0020_ai_budget_provider_balance.sql','0021_payment_notifications.sql','0022_payment_admission.sql','0023_payment_receipt_snapshots.sql','0024_ai_credit_overdraft.sql','0025_assistant_conversations.sql','0030_service_consents.sql','0031_account_email_confirmation.sql','0032_phone_contact_bindings.sql','0033_ai_request_modes.sql','0034_gigachat_request_fees.sql','0036_protected_phone_contacts.sql')",
      );
      if (result.rows.length !== 25) throw new Error("Pending migration");
      // Both legacy and balance-derived reservations persist these columns.
      // Do not advertise readiness on schema44 even while the new opt-in is off.
      const costLimitMigration = await options.db.query(
        "select name from citygo_migrations where name='0045_ai_balance_request_cost_limit.sql'",
      );
      if (costLimitMigration.rows.length !== 1)
        throw new Error("Pending request cost limit migration");
      await options.db.query(
        "select cost_limit_mode,balance_before_hold_micros from ai_credit_charges limit 0",
      );
      const postpayMigration = await options.db.query(
        "select name from citygo_migrations where name='0046_postpay_actual.sql'",
      );
      if (postpayMigration.rows.length !== 1)
        throw new Error("Pending postpay migration");
      const nativePostpayMigration = await options.db.query(
        "select name from citygo_migrations where name='0048_native_search_postpay.sql'",
      );
      if (nativePostpayMigration.rows.length !== 1)
        throw new Error("Pending native-search postpay migration");
      const nativeProductionMigration = await options.db.query(
        "select name from citygo_migrations where name='0049_native_search_production.sql'",
      );
      if (nativeProductionMigration.rows.length !== 1)
        throw new Error("Pending native-search production migration");
      // Both registration paths now bind first touch in the account-creation
      // transaction. Never accept traffic on schema49 or a receipt-only schema.
      const acquisitionMigration = await options.db.query(
        "select name from citygo_migrations where name='0050_landing_attribution.sql'",
      );
      if (acquisitionMigration.rows.length !== 1)
        throw new Error("Pending landing attribution migration");
      const messengerMigration = await options.db.query(
        "select name from citygo_migrations where name='0051_messenger_accounts.sql'",
      );
      if (messengerMigration.rows.length !== 1)
        throw new Error("Pending messenger accounts migration");
      await options.db.query(
        "select provider,subject,user_id from messenger_accounts limit 0",
      );
      await options.db.query(
        "select provider,fingerprint,expires_at from messenger_launch_consumptions limit 0",
      );
      await options.db.query("select messenger_provider from sessions limit 0");
      const housingWorkspaceMigration = await options.db.query(
        "select name from citygo_migrations where name='0052_housing_workspace.sql'",
      );
      if (housingWorkspaceMigration.rows.length !== 1)
        throw new Error("Pending housing workspace migration");
      await options.db.query(
        "select user_id,revision,thread_id,situation,city,commute,budget_rub,request_id,updated_at from housing_workspace_plans limit 0",
      );
      await options.db.query(
        "select user_id,revision,plan_revision,selected,payment_checked,request_id,updated_at from housing_workspace_checklists limit 0",
      );
      await options.db.query(
        "select landing_attribution from email_registrations limit 0",
      );
      await options.db.query(
        "select user_id,landing_attribution,created_at from user_acquisition limit 0",
      );
      const acquisitionGuards = await options.db.query(
        "select 1 from pg_trigger t join pg_proc p on p.oid=t.tgfoid where not t.tgisinternal and t.tgenabled='O' and not p.prosecdef and ((t.tgrelid='user_acquisition'::regclass and t.tgname='user_acquisition_identity' and p.oid='public.citygo_guard_user_acquisition()'::regprocedure) or (t.tgrelid='email_registrations'::regclass and t.tgname='email_registration_attribution_identity' and p.oid='public.citygo_guard_registration_attribution()'::regprocedure))",
      );
      if (acquisitionGuards.rows.length !== 2)
        throw new Error("Landing attribution guards are unavailable");
      const nativePostpayGuard = await options.db.query(
        "select 1 from pg_trigger t join pg_proc p on p.oid=t.tgfoid where t.tgrelid='ai_postpay_attempts'::regclass and t.tgname='ai_postpay_guard' and t.tgenabled='O' and not t.tgisinternal and p.oid='public.citygo_guard_postpay_attempt()'::regprocedure and not p.prosecdef and position('ai-mode-route-web-search-postpay-test-v1' in pg_get_functiondef(p.oid))>0 and position('ai-mode-route-web-search-postpay-v1' in pg_get_functiondef(p.oid))>0",
      );
      if (nativePostpayGuard.rows.length !== 1)
        throw new Error("Native-search postpay guard is unavailable");
      await options.db.query(
        "select id,state,response_complete,reconcile_token from ai_postpay_attempts limit 0",
      );
      await options.db.query(
        "select charge_id,principal_micros from credit_postpay_liabilities limit 0",
      );
      await options.db.query(
        "select charge_id,source_lot_id,amount_micros from credit_postpay_repayments limit 0",
      );
      await options.db.query(
        "select billing_mode from gigachat_request_fees limit 0",
      );
      const memoryMigration = await options.db.query(
        "select name from citygo_migrations where name='0047_conversation_memory.sql'",
      );
      if (memoryMigration.rows.length !== 1)
        throw new Error("Pending conversation memory migration");
      await options.db.query(
        "select message_id,ordinal,user_id,thread_id,source_sha256,start_offset,end_offset,content,search_vector from conversation_memory_fragments limit 0",
      );
      const memoryGuard = await options.db.query(
        "select 1 from pg_trigger where tgrelid='conversation_memory_fragments'::regclass and tgname in ('conversation_memory_fragment_guard','conversation_memory_update_guard') and tgenabled='O' and not tgisinternal",
      );
      if (memoryGuard.rows.length !== 2)
        throw new Error("Conversation memory guard is unavailable");
      const supportMigration = await options.db.query(
        "select name from citygo_migrations where name in ('0037_human_support_requests.sql','0038_manual_personal_plan.sql')",
      );
      if (supportMigration.rows.length !== 2)
        throw new Error("Pending support migration");
      await options.db.query(
        "select id,user_id,status,revision from human_support_requests limit 0",
      );
      await options.db.query(
        "select thread_id,request_id,mode,catalog_id from ai_request_modes limit 0",
      );
      await options.db.query(
        "select user_id,policy_version,policy_hash,purpose,decision from service_consent_events limit 0",
      );
      await options.db.query(
        "select consent_choice,consent_policy,consent_policy_hash,consent_recorded_at from email_registrations limit 0",
      );
      await options.db.query(
        "select confirmation_id from account_email_verifications limit 0",
      );
      await options.db.query(
        "select id,delivery,attempts from account_email_confirmation_challenges limit 0",
      );
      await options.db.query(
        "select id,user_id,unlinked_at,protected_phone from phone_contact_bindings limit 0",
      );
      const phoneChanges = await options.db.query<{ ready: boolean }>(
        "select to_regclass('public.phone_contact_changes') is not null as ready",
      );
      if (phoneChanges.rows[0]?.ready !== true)
        throw new Error("Pending phone contact migration");
      if (config.EMAIL_REGISTRATION_MODE === "required") {
        const verification = await options.db.query(
          "select name from citygo_migrations where name='0026_email_registration.sql'",
        );
        if (verification.rows.length !== 1)
          throw new Error("Pending verification migration");
        await options.db.query(
          "select id,delivery,attempts from email_registrations limit 0",
        );
        await options.db.query(
          "select key_hash from email_registration_rate_events limit 0",
        );
        await options.db.query(
          "select user_id from account_email_verifications limit 0",
        );
        const recovery = await options.db.query(
          "select name from citygo_migrations where name='0028_password_recovery.sql'",
        );
        if (recovery.rows.length !== 1)
          throw new Error("Pending password recovery migration");
        await options.db.query(
          "select id,delivery,attempts from password_recovery_challenges limit 0",
        );
      }
      if (config.PHONE_VERIFICATION_MODE !== "disabled") {
        const phone = await options.db.query(
          "select name from citygo_migrations where name='0027_phone_verification.sql'",
        );
        if (phone.rows.length !== 1) throw new Error("Pending phone migration");
        for (const table of [
          "phone_verification_control",
          "phone_verification_challenges",
          "phone_verification_sends",
          "phone_welcome_claims",
        ])
          await options.db.query(`select 1 from ${table} limit 0`);
      }
      if (config.R1_HOUSING_API_MODE === "synthetic")
        await verifyHousingReadiness(options.db);
    } catch {
      throw new DomainError(503, "База данных не готова: примените миграции");
    }
    return { status: "ok" };
  });
  if (config.R1_HOUSING_API_MODE === "synthetic")
    registerSyntheticHousingApi(app, {
      db: options.db,
      authenticate,
      limits: options.housingLimits,
    });
  if (options.syntheticPermissions !== undefined)
    registerR1SyntheticPermissionHttp(app, {
      db: options.db,
      webOrigin: config.WEB_ORIGIN,
      authenticate,
      limits: options.syntheticPermissions,
    });
  const funnel = registerMiniAppFunnel(app, options.db);
  const topups = registerPaymentTopups(app, {
    db: options.db,
    config,
    client: paymentClient,
    authenticate,
    authenticateCreate: async (request) => {
      const { account, accessProvider } = await authenticateSession(request);
      if (accessProvider || syntheticMaxPayments)
        throw new DomainError(403, "Пополнение через эту сессию недоступно.");
      return account;
    },
    authenticateReconciliation: (request) => authenticate(request, false, true),
    onMaxTestPayment: syntheticMaxPayments
      ? () => funnel("max", "payment_confirmed")
      : undefined,
    authenticateMaxTest: syntheticMaxPayments
      ? async (request) => {
          const { account, messengerProvider } =
            await authenticateSession(request);
          if (messengerProvider !== "max")
            throw new DomainError(
              403,
              "Войдите через MAX для тестового пополнения.",
            );
          return account;
        }
      : undefined,
  });
  registerPaymentAdmission(app, {
    admission: paymentAdmission,
    sessionTokenHash,
    authenticate,
    topUpAvailable,
  });
  registerNpdReceipts(app, {
    db: options.db,
    sessionTokenHash,
    authenticate,
  });
  registerPaymentRefunds(app, {
    db: options.db,
    config,
    sessionTokenHash,
    client: refundClient,
    authenticate,
    authenticateReconciliation: (request) => authenticate(request, false, true),
  });
  if (
    paymentClient &&
    refundClient &&
    (config.YOOKASSA_MODE === "live" || syntheticMaxPayments)
  ) {
    const refundJournal = new PaymentRefunds(options.db);
    const inbox = new PaymentNotificationInbox(options.db, {
      mode: syntheticMaxPayments ? "test" : "live",
      merchantId: config.YOOKASSA_SHOP_ID!,
      reconcile: async (item) => {
        if (item.kind === "payment") {
          return (await topups.reconcileNotification(
            item.userId,
            item.localId,
            item.objectId,
          ))
            ? "verified"
            : "retry";
        }
        const saved = await refundJournal.prepareServerReconcile(item.localId, {
          merchantId: item.merchantId,
          test: item.test,
        });
        if (saved.refundId !== item.objectId)
          throw new Error("Notification binding changed");
        const observed = await refundClient.getRefund(
          saved.refundId,
          saved.input,
        );
        const result = await refundJournal.recordObservation(
          item.localId,
          observed,
        );
        return ["succeeded", "canceled"].includes(observed.status) &&
          ["succeeded", "canceled"].includes(result.refund.status) &&
          !result.refund.reviewReason
          ? "verified"
          : "retry";
      },
    });
    registerPaymentNotifications(
      app,
      inbox,
      syntheticMaxPayments
        ? MAX_TEST_PAYMENT_NOTIFICATION_PATH
        : PAYMENT_NOTIFICATION_PATH,
    );
    if (!syntheticMaxPayments)
      registerPaymentReconciliation(app, {
        admission: paymentAdmission!,
        inbox,
        drain,
        testing: options.testing === true,
        scheduler: options.paymentReconcileScheduler,
      });
    // This bounded manual settlement drain remains usable when checkout or
    // background reconciliation is closed. The separate API lifecycle above
    // requires its explicit shared DB flag/lease, never Worker DB privileges.
    app.post(
      syntheticMaxPayments
        ? MAX_TEST_PAYMENT_NOTIFICATION_PATH + "/process"
        : "/v1/admin/payments/notifications/reconcile",
      {
        config: { rateLimit: { max: 5, timeWindow: 60_000 } },
      },
      async (request) => {
        await authenticateAdmin(request, true);
        if (syntheticMaxPayments) {
          z.strictObject({}).parse(request.body);
          return inbox.processPending();
        }
        const command = z
          .strictObject({ limit: z.number().int().min(1).max(25).default(10) })
          .parse(request.body);
        return inbox.processPending(command.limit);
      },
    );
  }
  registerMiniAppLaunch(app, {
    telegramToken: config.TELEGRAM_MINI_APP_BOT_TOKEN,
    maxToken: config.MAX_MINI_APP_BOT_TOKEN,
  });
  registerMessengerAccounts(app, {
    db: options.db,
    tokens: {
      telegram: config.TELEGRAM_MINI_APP_BOT_TOKEN,
      max: config.MAX_MINI_APP_BOT_TOKEN,
    },
    actor: async (request) => {
      const user = await authenticate(request);
      return {
        id: user.id,
        email: user.email,
        sessionTokenHash: sessionTokenHash(request)!,
      };
    },
    hasSession: async (request) => {
      const hash = sessionTokenHash(request);
      return !!(hash && (await repo.session(hash)));
    },
    hashSession: hashBrowserSession,
    setSession: setBrowserSession,
    onSignIn: (provider, request) =>
      funnel(provider, "sign_in_confirmed", request),
  });
  if (options.telegramStarsTest) {
    registerTelegramStarsTest(app, {
      ...options.telegramStarsTest,
      onPaid: () => funnel("telegram", "payment_confirmed"),
      actor: async (request) => {
        const { account, messengerProvider } =
          await authenticateSession(request);
        if (messengerProvider !== "telegram") {
          throw new DomainError(
            403,
            "Войдите через Telegram для тестовой оплаты",
          );
        }
        const { rows } = await options.db.query<{ subject: string }>(
          `select m.subject::text from sessions s
           join messenger_accounts m on m.user_id=s.user_id and m.provider=s.messenger_provider
           where s.token_hash=$1 and s.user_id=$2 and s.messenger_provider='telegram'
             and s.expires_at>statement_timestamp()`,
          [sessionTokenHash(request), account.id],
        );
        const telegramUserId = rows[0]?.subject;
        if (!telegramUserId)
          throw new DomainError(401, "Войдите снова через Telegram");
        return { userId: account.id, telegramUserId };
      },
    });
  }
  registerEmailRegistration(app, {
    db: options.db,
    policyResolver: registrationAiPolicy,
    mode: config.EMAIL_REGISTRATION_MODE,
    secret: config.EMAIL_REGISTRATION_SECRET,
    delivery:
      options.emailRegistrationDelivery ?? configuredEmailDelivery(config),
    sendLimits:
      config.EMAIL_DELIVERY_PROVIDER === "yandex_postbox"
        ? {
            daily:
              config.EMAIL_SEND_DAILY_LIMIT === "unlimited"
                ? null
                : config.EMAIL_SEND_DAILY_LIMIT,
            total:
              config.EMAIL_SEND_TOTAL_LIMIT === "unlimited"
                ? null
                : config.EMAIL_SEND_TOTAL_LIMIT,
          }
        : undefined,
    hashSession: hashBrowserSession,
    setSession: setBrowserSession,
  });
  registerPasswordRecovery(app, {
    db: options.db,
    mode: config.EMAIL_REGISTRATION_MODE,
    secret: config.EMAIL_REGISTRATION_SECRET,
    delivery:
      options.passwordRecoveryDelivery ??
      configuredPasswordRecoveryDelivery(config),
    sendLimits:
      config.EMAIL_DELIVERY_PROVIDER === "yandex_postbox"
        ? {
            daily:
              config.EMAIL_SEND_DAILY_LIMIT === "unlimited"
                ? null
                : config.EMAIL_SEND_DAILY_LIMIT,
            total:
              config.EMAIL_SEND_TOTAL_LIMIT === "unlimited"
                ? null
                : config.EMAIL_SEND_TOTAL_LIMIT,
          }
        : undefined,
  });
  registerPhoneVerification(app, {
    db: options.db,
    config,
    delivery:
      options.phoneVerificationDelivery ?? configuredPhoneDelivery(config),
    context: async (request) => {
      const { account, accessProvider } = await authenticateSession(request);
      const routeProvider = (
        request.params as { provider?: unknown } | undefined
      )?.provider;
      const provider =
        routeProvider === undefined
          ? undefined
          : messengerProviderSchema.parse(routeProvider);
      return {
        userId: account.id,
        sessionTokenHash: sessionTokenHash(request)!,
        // MAX is status-only, including when a MAX-issued session opens
        // the ordinary Web route or switches to the Telegram route.
        phoneVerificationAllowed:
          provider !== "max" && accessProvider !== "max",
      };
    },
  });
  registerAccountProfile(app, {
    db: options.db,
    config,
    emailDelivery:
      options.emailRegistrationDelivery ?? configuredEmailDelivery(config),
    phoneDelivery:
      options.phoneVerificationDelivery ?? configuredPhoneDelivery(config),
    context: async (request) => {
      const user = await authenticate(request);
      return { userId: user.id, sessionTokenHash: sessionTokenHash(request)! };
    },
  });
  for (const action of ["register", "login"] as const) {
    app.post(
      "/v1/auth/" + action,
      {
        config: {
          rateLimit: {
            max: 10,
            timeWindow: "15 minutes",
          },
        },
      },
      async (request, reply) => {
        const token = newToken();
        if (action === "register") {
          const input = registrationWithConsentsSchema.parse(request.body);
          if (config.EMAIL_REGISTRATION_MODE === "required")
            throw new DomainError(
              503,
              "Для регистрации необходимо подтверждение почты. Начните регистрацию заново.",
            );
          const user = await serviceConsents.register(
            input.email,
            await hashPassword(input.password),
            hashBrowserSession(request, token),
            input.consents,
            input.landingAttribution,
          );
          setBrowserSession(reply, token);
          return {
            user,
            ...(request.headers["x-citygo-client"] === "native"
              ? { token }
              : {}),
          };
        }
        const input = loginSchema.parse(request.body);
        let id: string;
        let expectedHash: string;
        {
          const candidate = await accounts.credentials(input.email);
          const valid = await verifyPassword(
            input.password,
            candidate?.password_hash ?? (await dummyHash),
          );
          if (!candidate || !valid)
            throw new DomainError(401, "Неверный логин или пароль");
          id = candidate.id;
          expectedHash = candidate.password_hash;
        }
        // Recheck the verified hash under the same lock as password rotation.
        // A pending login with an old password cannot mint a fresh session.
        const user = await accounts.createVerifiedSession(
          id,
          expectedHash,
          hashBrowserSession(request, token),
        );
        setBrowserSession(reply, token);
        // Native mode is explicit; browser sessions remain HttpOnly.
        return {
          user: {
            ...user,
            serviceConsentRequired: (await serviceConsents.state(user.id))
              .serviceConsentRequired,
          },
          ...(request.headers["x-citygo-client"] === "native" ? { token } : {}),
        };
      },
    );
  }
  app.get("/v1/legal/consent-policy", async () => serviceConsents.policy());
  app.get("/v1/account/consents", async (request) => {
    const user = await authenticate(request, true);
    return serviceConsents.state(user.id);
  });
  app.post("/v1/account/consents", async (request) => {
    const user = await authenticate(request, true);
    return serviceConsents.choose(
      user.id,
      serviceConsentChoiceSchema.parse(request.body),
    );
  });
  app.post("/v1/account/ai-modes-consent", async (request) => {
    const user = await authenticate(request, false, true);
    const input = aiModesConsentChoiceSchema.parse(request.body);
    if (input.expectedUserId !== user.id)
      throw new DomainError(
        409,
        "Аккаунт изменился. Обновите страницу и подтвердите выбор заново.",
        "ACCOUNT_CHANGED",
      );
    return serviceConsents.acceptAiModes(user.id, input);
  });
  app.post(
    "/v1/auth/password",
    { config: { rateLimit: { max: 10, timeWindow: "15 minutes" } } },
    async (request, reply) => {
      const user = await authenticate(request, true);
      const input = changePasswordSchema.parse(request.body);
      const current = await accounts.credentials(user.email);
      if (
        !current ||
        !(await verifyPassword(input.currentPassword, current.password_hash))
      )
        throw new DomainError(401, "Текущий пароль неверен");
      if (input.password === input.currentPassword)
        throw new DomainError(
          400,
          "Новый пароль должен отличаться от временного или текущего",
        );
      const token = newToken();
      const account = await accounts.changePassword(
        user.id,
        current.password_hash,
        await hashPassword(input.password),
        hashBrowserSession(request, token),
      );
      setBrowserSession(reply, token);
      return {
        user: {
          ...account,
          serviceConsentRequired: (await serviceConsents.state(account.id))
            .serviceConsentRequired,
        },
        ...(request.headers["x-citygo-client"] === "native" ? { token } : {}),
      };
    },
  );
  app.get("/v1/admin/accounts", async (request) => {
    const actor = await authenticateAdmin(request);
    return { users: await accounts.list(actor.id) };
  });
  registerAdminPhoneContacts(app, {
    db: options.db,
    config,
    context: async (request) => {
      const actor = await authenticateAdmin(request);
      return { userId: actor.id, sessionTokenHash: sessionTokenHash(request)! };
    },
  });
  registerCustomerObservability(app, {
    db: options.db,
    phoneVerificationSecret: config.PHONE_VERIFICATION_SECRET,
    context: async (request) => {
      const actor = await authenticate(request);
      return { userId: actor.id, sessionTokenHash: sessionTokenHash(request)! };
    },
  });
  app.post("/v1/admin/accounts/role", async (request) => {
    const actor = await authenticateAdmin(request);
    const input = changeRoleSchema.parse(request.body);
    return { user: await accounts.setRole(actor.id, input.userId, input.role) };
  });
  registerConversationMessageSearch(app, options.db, authenticate);
  registerConversationTitles(app, options.db, authenticate);
  registerConversationExport(app, options.db, authenticate);
  registerAssistantContext(
    app,
    repo,
    authenticate,
    config.LLM_MAX_INPUT_BYTES,
    config.AI_CONTEXT_STRATEGY === "model_window_memory_v1" && modes
      ? {
          memory: conversationMemory,
          resolve: (user, input) => {
            if (
              input.aiModeCatalogId !== undefined &&
              input.aiModeCatalogId !== modes.modeCatalog(user).catalogId
            )
              throw new DomainError(
                409,
                "Режимы работы изменились. Обновите страницу.",
                "AI_MODE_CHANGED",
              );
            const mode = input.aiMode ?? "balanced";
            const route = modes.routes.find((item) => item.id === mode);
            if (!route)
              throw new DomainError(
                503,
                "Режим работы недоступен.",
                "AI_UNAVAILABLE",
              );
            return {
              mode,
              maxInputBytes: route.execution.maxInputBytes,
              maxOutputTokens: route.execution.maxOutputTokens,
            };
          },
        }
      : undefined,
    (request) => drain.run(() => authenticate(request)),
    nativeWebProfile && modes
      ? (user, input) => {
          if (
            input.aiModeCatalogId !== undefined &&
            input.aiModeCatalogId !== modes.modeCatalog(user).catalogId
          )
            throw new DomainError(
              409,
              "Режимы работы изменились. Обновите страницу.",
              "AI_MODE_CHANGED",
            );
          return assistantInstructionOptions(
            config,
            input.aiMode ?? "balanced",
          );
        }
      : undefined,
  );
  registerResultDiscussionApi(app, options.db, authenticate);
  app.post("/v1/conversations/start", async (request) => {
    const user = await authenticate(request);
    const input = conversationStartSchema.parse(request.body ?? {});
    return ensureConversation(options.db, user.id, input.agentKey);
  });
  app.get("/v1/conversations", async (request) => {
    const user = await authenticate(request);
    const query = conversationListQuerySchema.parse(request.query);
    const { before, ...filters } = query;
    return repo.conversations(user.id, before, filters);
  });
  app.get("/v1/conversations/:id/messages", async (request) => {
    const user = await authenticate(request);
    const id = conversationHistoryIdSchema.parse(
      (request.params as { id: string }).id,
    );
    const query = conversationMessagesQuerySchema.parse(request.query);
    return repo.conversationMessages(user.id, id, query.before);
  });
  app.get(
    "/v1/conversations/:id/messages/:messageId/context",
    async (request) => {
      const user = await authenticate(request);
      const { id, messageId } = conversationMessageContextParamsSchema.parse(
        request.params,
      );
      conversationMessageContextQuerySchema.parse(request.query);
      return repo.conversationMessageContext(user.id, id, messageId);
    },
  );
  app.get("/v1/conversations/:id", async (request) => {
    const user = await authenticate(request);
    const id = conversationIdSchema.parse(
      (request.params as { id: string }).id,
    );
    return repo.conversation(user.id, id);
  });
  const favorites = new MessageFavorites(options.db);
  app.get("/v1/messages/favorites", async (request) => {
    const user = await authenticate(request);
    const query = favoriteMessagesQuerySchema.parse(request.query);
    const { before, ...filters } = query;
    return favorites.list(user.id, before, filters);
  });
  app.post("/v1/messages/:id/favorite", async (request) => {
    const user = await authenticate(request);
    const id = messageIdSchema.parse((request.params as { id: string }).id);
    const input = setMessageFavoriteSchema.parse(request.body);
    return favorites.set(user.id, id, input.saved);
  });
  registerPersonalPlanApi(app, { db: options.db, authenticate });
  registerPlanChecklistApi(app, { db: options.db, authenticate });
  registerHousingWorkspaceApi(app, {
    db: options.db,
    authenticate: async (request) => {
      const { account, messengerProvider } = await authenticateSession(request);
      return { id: account.id, messengerProvider };
    },
    onSaved: (request, provider) => () =>
      funnel(provider ?? null, "step_saved", request),
  });
  registerBalanceHistoryApi(app, {
    db: options.db,
    context: async (request) => {
      const user = await authenticate(request);
      return { userId: user.id, sessionTokenHash: sessionTokenHash(request)! };
    },
  });
  registerHumanSupportApi(app, {
    db: options.db,
    context: async (request) => {
      const user = await authenticate(request);
      return { userId: user.id, sessionTokenHash: sessionTokenHash(request)! };
    },
  });
  app.post("/v1/auth/logout", async (request, reply) => {
    const hash = sessionTokenHash(request);
    if (hash) await repo.logout(hash);
    const maxWeb = isMaxWeb(request);
    reply.clearCookie(
      maxWeb ? maxWebSessionName : sessionName,
      maxWeb ? maxWebCookieOptions : cookieOptions,
    );
    return { ok: true };
  });
  app.get("/v1/dashboard", async (request) => {
    const user = await authenticate(request, true);
    if (gigaFees) await gigaFees.recoverExpired({ limit: 20 });
    const active = await currentAi();
    const dashboard = await repo.dashboard(
      user,
      active.provider?.name ?? "unconfigured",
      active.policy,
      config.LLM_USER_DAILY_REQUEST_LIMIT,
    );
    const modeCapabilities = await (async () => {
      if (!modes) return {};
      const catalog = modes.modeCatalog(user);
      const budget = await repo.aiBudget(executions);
      catalog.options = catalog.options.map((option) => {
        const route = modes.catalogRoute(option.id, user);
        const approved =
          Boolean(route?.fixedFee) ||
          Boolean(
            route &&
            budget.settings.rules.some(
              (rule) =>
                rule.key === route.execution.key &&
                rule.policy.id === route.policy.id &&
                rule.policy.model === route.model &&
                rule.maxInputBytes === route.execution.maxInputBytes &&
                rule.maxOutputTokens === route.execution.maxOutputTokens,
            ),
          );
        return {
          ...option,
          available:
            option.available &&
            modes.ready(active.current) &&
            budget.settings.enabled &&
            approved,
        };
      });
      return { modes: catalog };
    })();
    const result = {
      ...dashboard,
      supportUpdatesAvailable: true,
      assistantContextAvailable: true,
      supportManagementAvailable: true,
      aiAccess: {
        ...dashboard.aiAccess,
        ...modeCapabilities,
        granted:
          dashboard.aiAccess.granted ||
          Boolean(
            modes?.legacyBalancedCompatibility &&
            user.currentAiConsentRequired &&
            !user.serviceConsentRequired,
          ),
      },
    };
    return user.serviceConsentRequired
      ? { ...result, profile: null, quests: [], thread: null, xp: 0 }
      : result;
  });
  app.post("/v1/ai/consent", async (request) => {
    const user = await authenticate(request);
    const input = aiConsentSchema.parse(request.body);
    if (input.action === "revoked") {
      await repo.aiConsent(user.id, null);
      return { ok: true };
    }
    const active = await currentAi();
    if (!active.policy || input.policyId !== active.policy.id)
      throw new DomainError(
        409,
        "AI-получатель изменился. Обновите страницу и проверьте условия.",
        "AI_POLICY_CHANGED",
      );
    await repo.aiConsent(user.id, {
      policy: active.policy,
      revision: active.current.revision,
    });
    return { ok: true };
  });
  app.post("/v1/questionnaire", async (request) => {
    const user = await authenticate(request);
    await repo.questionnaire(user.id, questionnaireSchema.parse(request.body));
    return { ok: true };
  });
  const questParams = z.object({ id: z.string().regex(/^[1-9]\d*$/) });
  app.post("/v1/quests/:id/start", async (request) => {
    const user = await authenticate(request);
    const input = questStartSchema.parse(request.body ?? {});
    return repo.start(
      user.id,
      questParams.parse(request.params).id,
      input.plan,
    );
  });
  app.post("/v1/quests/:id/complete", async (request) => {
    const user = await authenticate(request);
    const input = completionSchema.parse(request.body);
    return repo.complete(
      user.id,
      questParams.parse(request.params).id,
      input.plan,
    );
  });
  const miniAppChat = "/v1/mini-apps/:provider";
  const miniAppMessages = `${miniAppChat}/threads/:id/messages`;
  const miniAppScope = z.object({ provider: messengerProviderSchema });
  const miniAppRequest = miniAppScope.extend({
    id: conversationIdSchema,
    requestId: chatInputSchema.shape.requestId,
  });
  const syntheticMiniAppAdapters = new Set(
    Object.values(options.modeProviders ?? {}),
  );
  const maxChatEnabled =
    config.MAX_AI_CHAT_MODE === "postpay_actual_v1" &&
    maxWebSessionAvailable &&
    postpayMode &&
    config.AI_CREDIT_MODE === "routerai_citygo_10x" &&
    !!modes;
  const miniAppChatAvailable = (
    request: SessionRequest,
    session: MessengerProvider | null,
    provider: MessengerProvider,
  ) => {
    if (options.syntheticMiniAppChat)
      return canUseMiniAppChat(request, session, provider);
    // Password sign-in inside MAX uses a separate, partitioned session.
    // The context header alone cannot select a first-party Web credential.
    return (
      maxChatEnabled &&
      provider === "max" &&
      (session === "max" || (session === null && isMaxWeb(request)))
    );
  };
  const canUseMiniAppChat = (
    request: SessionRequest,
    session: MessengerProvider | null,
    provider: MessengerProvider,
  ) => session === provider || (!isMaxWeb(request) && session === null);
  function miniAppChatForbidden(): never {
    throw new DomainError(
      403,
      "Отправка сообщений из мини-приложения пока недоступна.",
    );
  }
  app.get(`${miniAppChat}/chat`, async (request) => {
    const { provider } = miniAppScope.parse(request.params);
    const { messengerProvider } = await authenticateSession(request);
    return {
      available: miniAppChatAvailable(request, messengerProvider, provider),
    };
  });
  app.get(`${miniAppMessages}/:requestId`, async (request) => {
    const { provider, id, requestId } = miniAppRequest.parse(request.params);
    const { account, messengerProvider } = await authenticateSession(request);
    if (
      !canUseMiniAppChat(request, messengerProvider, provider) &&
      !miniAppChatAvailable(request, messengerProvider, provider)
    )
      miniAppChatForbidden();
    return { status: await repo.chatRequestStatus(account.id, id, requestId) };
  });

  async function authenticateChat(request: FastifyRequest) {
    const { account, accessProvider, messengerProvider } =
      await authenticateSession(request);
    const provider =
      (request.params as { provider?: unknown }).provider === undefined
        ? null
        : miniAppScope.parse(request.params).provider;
    if (provider) {
      if (!miniAppChatAvailable(request, messengerProvider, provider))
        miniAppChatForbidden();
    } else if (accessProvider !== null) {
      // Existing Web auth retains its own access. Telegram/MAX credentials
      // cannot enable dispatch simply by addressing the regular chat URL.
      miniAppChatForbidden();
    }
    return { account, mini: provider !== null, provider };
  }
  function registerChatSend(
    route: RouteShorthandOptions,
    sendChatMessage: RouteHandlerMethod,
  ) {
    app.post("/v1/threads/:id/messages", route, sendChatMessage);
    app.post(miniAppMessages, route, sendChatMessage);
  }
  registerChatSend(
    {
      bodyLimit: 2 * 1024 * 1024,
      preParsing: async (request, _reply, payload) => {
        await drain.run(() => authenticateChat(request));
        return payload;
      },
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      const {
        account: user,
        mini,
        provider: funnelProvider,
      } = await authenticateChat(request);
      const threadId = questParams.parse(request.params).id;
      const input = chatInputSchema.parse(request.body);
      if (
        !postpayMode &&
        config.AI_CREDIT_RESERVATION_MODE === "fixed5_overdraft" &&
        input.creditReservationMode !== "fixed5_overdraft" &&
        !routeAgent(input.text, "support").human
      )
        throw new DomainError(
          409,
          "Условия списания изменились: резерв 5 ₽ CityGo не является итоговой ценой, возможен отрицательный остаток. Обновите приложение перед платным запросом.",
        );
      // Immutable snapshot for this admission. A concurrent switch is caught by
      // the repository lock/revision check before any message or quota is stored.
      const active = await currentAi();
      const aiPolicy = active.policy;
      const current = active.current;
      if (
        !modes &&
        (input.aiMode !== undefined || input.aiModeCatalogId !== undefined)
      )
        throw new DomainError(
          409,
          "Режимы ответа изменились. Обновите страницу.",
          "AI_MODE_CHANGED",
        );
      const selectedMode = modes?.resolve(current, input, user);
      const fixedFee = selectedMode?.fixedFee;
      const provider = selectedMode?.provider ?? active.provider;
      const executionPolicy = selectedMode?.policy ?? aiPolicy;
      const executionConfig = selectedMode?.config ?? config;
      const upstream = selectedMode
        ? selectedMode.upstream
        : config.ROUTERAI_UPSTREAM;
      if (!provider || !aiPolicy)
        throw new DomainError(
          503,
          "AI пока недоступен. Администратору нужно проверить выбранного провайдера и настройки сервера.",
          "AI_UNAVAILABLE",
        );
      if (
        mini &&
        options.syntheticMiniAppChat &&
        !syntheticMiniAppAdapters.has(provider)
      )
        miniAppChatForbidden();
      if (input.policyId !== aiPolicy.id)
        throw new DomainError(
          409,
          "AI-получатель изменился или не подтверждён. Обновите страницу и проверьте условия.",
          "AI_POLICY_CHANGED",
        );
      if (
        creditCharging &&
        !fixedFee &&
        (provider.name !== "routerai" || !provider.readCharge || !upstream)
      )
        throw new DomainError(
          503,
          "Для этого провайдера списание с баланса не подключено.",
          "AI_CREDIT_UNAVAILABLE",
        );
      if (fixedFee) {
        if (!gigaFees)
          throw new DomainError(
            503,
            "Режим работы сейчас недоступен.",
            "AI_UNAVAILABLE",
          );
        await gigaFees.recoverExpired({ limit: 20 });
      }
      if (!executionPolicy)
        throw new DomainError(
          503,
          "Режим работы сейчас недоступен.",
          "AI_UNAVAILABLE",
        );
      const execution =
        selectedMode?.execution ??
        createAiExecution(executionConfig, executionPolicy);
      const limits = effectiveLlmLimits(
        executionConfig,
        provider.name,
        provider.model,
      );
      const clientDisconnect = observeChatClientDisconnect(
        request.raw,
        reply.raw,
      );
      const abort = clientDisconnect.abort;
      const admissionSignal = AbortSignal.any([abort.signal, drain.signal]);
      const reservation = await (async () => {
        try {
          let fixed5CreditReadiness = false;
          if (
            creditCharging &&
            !postpayMode &&
            config.AI_CREDIT_RESERVATION_MODE === "fixed5_overdraft"
          ) {
            const preflight = await repo.chatRecoveryPreflight(
              user.id,
              threadId,
              input.requestId,
            );
            if (!routeAgent(input.text, preflight.agentKey).human) {
              if (!preflight.budgetEnabled)
                throw new DomainError(
                  503,
                  "Обращения к ИИ временно отключены.",
                  "AI_BUDGET_UNAVAILABLE",
                );
              fixed5CreditReadiness = true;
              await recoverCompletedChatCharge({
                charges: preflight.charges,
                signal: admissionSignal,
                reconcile: (holdId, signal) =>
                  reconcileCharge(user.id, holdId, signal),
                reportPending: () =>
                  request.log.warn(
                    { code: "AI_CHARGE_COST_PENDING", phase: "before_chat" },
                    "AI cost verification pending",
                  ),
              });
              if (preflight.charges.length) {
                // A cost GET can outlive logout or an administrative stop. Recheck
                // the actual session/target before accepting this NEW question.
                const account = await authenticate(request);
                if (account.id !== user.id)
                  throw new DomainError(401, "Войдите в аккаунт");
                const current = await repo.chatRecoveryPreflight(
                  user.id,
                  threadId,
                  input.requestId,
                );
                if (!current.budgetEnabled)
                  throw new DomainError(
                    503,
                    "Обращения к ИИ временно отключены.",
                    "AI_BUDGET_UNAVAILABLE",
                  );
              }
            }
          }
          admissionSignal.throwIfAborted();
          return await repo.reserveChat(
            user.id,
            threadId,
            input.requestId,
            input.text,
            {
              policyId: aiPolicy.id,
              revision: current.revision,
              userDailyLimit: config.LLM_USER_DAILY_REQUEST_LIMIT,
              globalDailyLimit: config.LLM_GLOBAL_DAILY_REQUEST_LIMIT,
              leaseMs: limits.chatLeaseMs,
              ...(config.AI_CONTEXT_STRATEGY === "model_window_memory_v1"
                ? { historyMaxBytes: 8388608 as const }
                : {}),
              ...(fixed5CreditReadiness ? { fixed5CreditReadiness: true } : {}),
              ...(selectedMode && modes
                ? {
                    modeSnapshot: {
                      mode: selectedMode.id,
                      catalogId: selectedMode.catalogId,
                      policy: executionPolicy,
                      execution,
                      ...(upstream ? { upstream } : {}),
                    },
                  }
                : {}),
            },
          );
        } catch (error) {
          clientDisconnect.dispose();
          throw error;
        }
      })();
      const routing = routeAgent(input.text, reservation.thread.agent_key);
      // A chosen assistant is a conversation boundary, not a keyword hint.
      // Keep the established human-escalation path; legacy unpinned threads
      // retain their existing automatic specialist routing.
      if (!routing.human && reservation.thread.conversation_agent_key) {
        routing.to = reservation.thread.conversation_agent_key;
        routing.reason = "Пользователь выбрал этого помощника";
      }
      const signal = AbortSignal.any([
        abort.signal,
        drain.signal,
        AbortSignal.timeout(limits.requestTimeoutMs),
      ]);
      reply.hijack();
      for (const [name, value] of Object.entries(reply.getHeaders()))
        if (value !== undefined) reply.raw.setHeader(name, value);
      reply.raw.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
      });
      const send = (event: StreamEvent) => {
        if (!reply.raw.destroyed)
          reply.raw.write("data: " + JSON.stringify(event) + "\n\n");
      };
      reply.raw.on("close", () => {
        if (!reply.raw.writableEnded) abort.abort();
      });
      clientDisconnect.dispose();
      const heartbeat = setInterval(() => {
        if (!reply.raw.destroyed) reply.raw.write(": keepalive\n\n");
      }, 15000);
      let content = "";
      let saved = false;
      let generation: ModelGeneration | undefined;
      let completedWebSources: WebSources | undefined;
      let attemptNumber = 0;
      let attemptError: DomainError | undefined;
      let creditHoldId: string | null = null;
      let adapterEntered = false;
      let attemptPreparedForCount = false;
      const reserveAttempt = async () => {
        signal.throwIfAborted();
        try {
          if (mini && attemptNumber > 0)
            throw new DomainError(
              409,
              "Для одного сообщения разрешена только одна попытка ответа. Обновите диалог.",
            );
          if (attemptNumber > 0 && content.length > 0)
            throw new DomainError(409, "Повтор после начала ответа запрещён.");
          creditHoldId = await repo.reserveAiAttempt({
            userId: user.id,
            threadId,
            requestId: input.requestId,
            lease: reservation.lease,
            attemptNumber: ++attemptNumber,
            provider: provider.name,
            model: provider.model,
            policyId: executionPolicy.id,
            ...(selectedMode && modes
              ? {
                  consentPolicyId: aiPolicy.id,
                  mode: {
                    id: selectedMode.id,
                    catalogId: selectedMode.catalogId,
                  },
                }
              : {}),
            routingRevision: current.revision,
            userDailyLimit: config.LLM_USER_DAILY_ATTEMPT_LIMIT,
            globalDailyLimit: config.LLM_GLOBAL_DAILY_ATTEMPT_LIMIT,
            execution,
            upstream,
            ...(postpayMode
              ? {
                  protocol: fixedFee
                    ? ("gigachat" as const)
                    : (selectedMode?.protocol ?? ("chat/completions" as const)),
                }
              : {}),
            ...(fixedFee ? { fixedFee } : {}),
          });
        } catch (error) {
          if (error instanceof DomainError) attemptError = error;
          abort.abort();
          throw error;
        }
        signal.throwIfAborted();
      };
      try {
        if (routing.to !== reservation.thread.agent_key || routing.human) {
          await repo.handoff(
            user.id,
            threadId,
            reservation.thread.agent_key,
            routing.to,
            routing.reason,
            routing.human,
          );
          send({
            type: "handoff",
            from: reservation.thread.agent_key,
            to: routing.to,
            reason: routing.reason,
          });
        }
        if (routing.human) {
          content =
            "Запрос на помощь человека сохранён. Живой риелтор пока не подключён к CityGo; это не отправка сообщения внешнему специалисту. Не переводите деньги и не отправляйте документы до независимой проверки.";
          send({ type: "delta", text: content });
        } else {
          let modelContext: ReturnType<typeof buildConversationContext>;
          try {
            const contextInput = {
              instructions: instructions(
                routing.to,
                assistantInstructionOptions(config, selectedMode?.id),
              ),
              profile: profileContext(reservation.profile),
              history: reservation.messages,
              currentQuestion: input.text,
              maxInputBytes: execution.maxInputBytes,
            };
            modelContext =
              config.AI_CONTEXT_STRATEGY === "model_window_memory_v1" &&
              selectedMode
                ? await buildModelConversationContext({
                    ...contextInput,
                    mode: selectedMode.id,
                    maxOutputTokens: execution.maxOutputTokens,
                    memory: await conversationMemory.snapshot(
                      user.id,
                      threadId,
                      input.text,
                      {
                        beforeMessageId: reservation.messages.at(-1)!.id,
                      },
                    ),
                    countInputTokens: provider.countInputTokens
                      ? async (...args) => {
                          // OAuth/token counting uses the same personal GigaChat slot
                          // as generation. Acquire it before any upstream POST, with
                          // zero customer hold; reuse this admission for the answer.
                          await reserveAttempt();
                          attemptPreparedForCount = true;
                          const counts = await provider.countInputTokens!(
                            ...args,
                          );
                          return counts;
                        }
                      : undefined,
                    signal,
                  })
                : buildConversationContext(contextInput);
          } catch (error) {
            if (error instanceof DomainError) attemptError = error;
            throw error;
          }
          const { instructions: modelInstructions, messages: modelMessages } =
            modelContext;
          // Bound context and reserve both attempt + money before adapter/OAuth.
          // RouterAI cost requires reconciliation; the fixed fee is settled
          // atomically with a completed, persisted GigaChat answer.
          if (!attemptPreparedForCount) await reserveAttempt();
          generation = {
            provider: provider.name,
            requestedModel: provider.model,
          };
          let completed = false;
          if (creditHoldId) {
            if (fixedFee) await gigaFees!.dispatch(user.id, creditHoldId);
            else if (postpayMode) await postpay.dispatch(user.id, creditHoldId);
            else await charges.dispatch(user.id, creditHoldId);
          }
          signal.throwIfAborted();
          adapterEntered = true;
          for await (const event of provider.stream(
            modelInstructions,
            modelMessages,
            signal,
            {
              beforeRetry: reserveAttempt,
              ...(creditHoldId && !fixedFee
                ? {
                    billing: {
                      reference: creditHoldId,
                      onGeneration: (id: string) =>
                        postpayMode
                          ? postpay.identify(user.id, creditHoldId!, id)
                          : charges.identify(user.id, creditHoldId!, id),
                    },
                  }
                : {}),
            },
          )) {
            signal.throwIfAborted();
            if (completed)
              throw new Error("Provider sent events after completion");
            if (event.type === "complete") {
              if (!event.model.trim())
                throw new Error("Provider omitted model");
              completed = true;
              generation = {
                ...generation,
                model: event.model,
                ...(event.usage ? { usage: event.usage } : {}),
              };
              if (event.webSources !== undefined) {
                if (
                  !nativeWebSourcesAllowed() ||
                  selectedMode?.id !== "maximum" ||
                  provider.name !== "routerai" ||
                  provider.model !== "openai/gpt-6.1-sol" ||
                  event.model !== provider.model
                )
                  throw new Error("Unexpected native-search source metadata");
                completedWebSources = validateWebSourcesForAnswer(
                  event.webSources,
                  content,
                );
              }
            } else {
              content += event.text;
              if (content.length > limits.maxOutputCharacters)
                throw new Error("Response too large");
              for (const text of chatDeltaChunks(event.text))
                send({ type: "delta", text });
            }
          }
          signal.throwIfAborted();
          if (!completed) throw new Error("Provider stream interrupted");
          if (!content.trim()) throw new Error("Empty response");
          if (
            nativeWebProfile &&
            config.AI_MAXIMUM_WEB_SEARCH !== "routerai_native_postpay_v1" &&
            selectedMode?.id === "maximum" &&
            !completedWebSources
          )
            throw new Error("Native-search candidate omitted source metadata");
        }
        // Sources belong only to successful persistence. The interrupted path
        // below retains the original generation without a trusted sources list.
        const completedGeneration =
          generation && completedWebSources
            ? { ...generation, webSources: completedWebSources }
            : generation;
        const messageId =
          fixedFee && creditHoldId
            ? await repo.finishGigaChat({
                userId: user.id,
                threadId,
                requestId: input.requestId,
                lease: reservation.lease,
                agent: routing.to,
                content,
                complete: true,
                generation: completedGeneration,
                holdId: creditHoldId,
              })
            : await repo.finishChat(
                threadId,
                input.requestId,
                reservation.lease,
                routing.to,
                content,
                true,
                !routing.human,
                completedGeneration,
                creditHoldId ?? undefined,
              );
        saved = true;
        if (creditHoldId && !fixedFee) {
          // Read-only cost lookup, not a second model attempt. A lost/invalid
          // receipt leaves durable billing evidence (no hold in postpay), never a guessed fee.
          await (
            postpayMode
              ? reconcilePostpay(user.id, creditHoldId)
              : reconcileCharge(user.id, creditHoldId)
          ).catch(() => {
            request.log.warn(
              { code: "AI_CHARGE_COST_PENDING", phase: "after_answer" },
              "AI cost verification pending",
            );
          });
        }
        if (!routing.human)
          await funnel(funnelProvider, "answer_succeeded", request);
        send({ type: "done", messageId });
      } catch (error) {
        if (error instanceof RouterAIInsufficientFundsError) {
          if (postpayMode)
            request.log.warn(
              { code: "AI_PROVIDER_FUNDS_UNAVAILABLE", phase: "generation" },
              "AI request unavailable",
            );
          attemptError = new DomainError(
            503,
            postpayMode
              ? "Помощник временно недоступен. Попробуйте позже. За незавершённый ответ ничего не списано; история сохранена."
              : "AI временно недоступен: баланс внешнего сервиса исчерпан или недостаточен для запроса. Администратору нужно пополнить его. Повтор автоматически не выполняется; существующий резерв требует сверки.",
            "AI_CREDIT_UNAVAILABLE",
          );
        }
        if (creditHoldId && postpayMode && !fixedFee)
          await postpay.interrupted(user.id, creditHoldId).catch(() => {});
        if (creditHoldId && !postpayMode && !adapterEntered && !fixedFee)
          await charges
            .releaseBeforeTransport(user.id, creditHoldId)
            .catch(() => {});
        const creditRefusedBeforeDispatch =
          attemptError?.code === "AI_CREDIT_EXHAUSTED" &&
          !adapterEntered &&
          !creditHoldId &&
          !generation &&
          content.length === 0 &&
          !routing.human;
        const persistedContent = creditRefusedBeforeDispatch
          ? "Недостаточно средств на балансе CityGo для отправки запроса ИИ. Пополните баланс, чтобы продолжить. Запрос не отправлен ИИ, деньги не списаны."
          : content;
        let persistenceFailed = false;
        if (!saved)
          await (
            fixedFee && creditHoldId
              ? repo.finishGigaChat({
                  userId: user.id,
                  threadId,
                  requestId: input.requestId,
                  lease: reservation.lease,
                  agent: routing.to,
                  content: persistedContent,
                  complete: false,
                  generation,
                  holdId: creditHoldId,
                })
              : repo.finishChat(
                  threadId,
                  input.requestId,
                  reservation.lease,
                  routing.to,
                  persistedContent,
                  false,
                  creditRefusedBeforeDispatch ? false : !routing.human,
                  generation,
                  undefined,
                  creditRefusedBeforeDispatch
                    ? "AI_CREDIT_EXHAUSTED"
                    : undefined,
                )
          ).catch(() => {
            persistenceFailed = true;
            drain.markSettlementFailed();
            request.log.error("Failed to persist interrupted response");
          });
        send({
          type: "error",
          ...errorMetadata(
            attemptError?.code ?? "STREAM_INTERRUPTED",
            request.id,
            attemptError?.currentVersion,
          ),
          message: persistenceFailed
            ? "Ответ прерван. Не удалось подтвердить сохранение истории. Обновите историю и обратитесь к администратору перед повторной отправкой."
            : attemptError && !adapterEntered
              ? attemptError.message
              : fixedFee && creditHoldId
                ? saved
                  ? "Ответ сохранён. Обновите историю."
                  : "Ответ прерван. За него ничего не списано. История сохранена."
                : (attemptError?.message ??
                  (creditHoldId
                    ? postpayMode
                      ? "Ответ прерван. История сохранена. За незавершённый ответ ничего не списано. Можно продолжить общение при достаточном балансе."
                      : "Ответ прерван. История сохранена. Стоимость уточняется; резерв удерживается до сверки. Не повторяйте запрос вслепую."
                    : "Ответ прерван. История сохранена; попробуйте отправить сообщение снова.")),
        });
      } finally {
        clearInterval(heartbeat);
        reply.raw.end();
      }
    },
  );
  app.get("/v1/admin/ai", async (request) => {
    await authenticateAdmin(request);
    const active = await currentAi();
    return {
      current: active.current,
      effectiveProvider: active.provider?.name ?? "unconfigured",
      environmentDisabled: control.environmentDisabled,
      automaticFallback: false,
      options: control.options,
      audit: await repo.aiRoutingAudit(),
      budget: await repo.aiBudget(executions),
      attempts: await repo.aiAttemptOverview(
        config.LLM_USER_DAILY_ATTEMPT_LIMIT,
        config.LLM_GLOBAL_DAILY_ATTEMPT_LIMIT,
      ),
    };
  });
  app.get("/v1/ai/credit", async (request) => {
    const user = await authenticate(request);
    return credit.status(user.id);
  });
  app.post("/v1/admin/ai/credit/reconcile", async (request) => {
    await authenticateAdmin(request, true);
    const input = aiCreditReconcileSchema.parse(request.body);
    return reconcileCharge(input.userId, input.holdId);
  });
  app.post("/v1/admin/ai/credit/welcome", async (request) => {
    const actor = await authenticateAdmin(request);
    if (config.AI_CREDIT_MODE === "routerai_citygo_10x")
      throw new DomainError(
        503,
        "Подарок доступен только после подтверждения телефона. Сервис подтверждения ещё не подключён.",
      );
    const input = aiCreditGrantSchema.parse(request.body);
    return credit.grantWelcome(input.userId, actor.id);
  });
  app.post("/v1/admin/ai", async (request) => {
    const user = await authenticateAdmin(request);
    const input = aiRoutingInputSchema.parse(request.body);
    let policy: AiPolicy | null = null;
    if (input.provider !== "disabled") {
      const option = control.options.find(
        (entry) => entry.provider === input.provider,
      );
      if (!option?.policy || option.policy.id !== input.policyId)
        throw new DomainError(
          409,
          "Провайдер недоступен или его настройки изменились. Обновите список.",
          "AI_POLICY_CHANGED",
        );
      policy = option.policy;
    }
    return repo.changeAiRouting(user.id, input, policy);
  });
  app.post("/v1/admin/ai/budget", async (request) => {
    const user = await authenticateAdmin(request);
    return repo.changeAiBudget(
      user.id,
      aiBudgetInputSchema.parse(request.body),
      executions,
    );
  });
  app.get("/v1/admin/overview", async (request) => {
    await authenticateAdmin(request);
    const counts = (
      await options.db.query<{ users: number; completed: number; xp: number }>(
        "select (select count(*)::integer from users) as users,(select count(*)::integer from user_quests where state='completed') as completed,(select coalesce(sum(points),0)::integer from xp_events) as xp",
      )
    ).rows[0];
    const pendingHuman = (
      await options.db.query(
        "select id::text,thread_id::text,reason,created_at from agent_handoffs where requires_human=true order by id desc limit 50",
      )
    ).rows;
    return { counts, pendingHuman };
  });
  return app;
}
