import {
  createSessionGuard,
  type createClient,
  type SessionTicket,
} from "@citygo/api-client";
import {
  registrationCredentialsSchema,
  type EmailRegistrationChallenge,
  type ServiceConsentChoice,
  type ServiceConsentPolicy,
} from "@citygo/contracts";

type RegistrationApi = Pick<
  ReturnType<typeof createClient>,
  | "registrationPolicy"
  | "legalConsentPolicy"
  | "beginEmailRegistration"
  | "resendEmailRegistration"
  | "confirmEmailRegistration"
>;
type PendingRegistration = EmailRegistrationChallenge & { resendAt: number };
export type RegistrationClock = Pick<
  PendingRegistration,
  "expiresAt" | "resendAt"
>;
export type EmailRegistrationView = {
  stage: "loading" | "form" | "code" | "complete" | "unavailable";
  busy: boolean;
  policy: ServiceConsentPolicy | null;
  challenge: RegistrationClock | null;
  error: string;
  notice: string;
};
export const initialEmailRegistrationView = (): EmailRegistrationView => ({
  stage: "loading",
  busy: false,
  policy: null,
  challenge: null,
  error: "",
  notice: "",
});
export const emailRegistrationCodeValid = (code: string) =>
  /^[0-9]{6}$/.test(code);
export function emailRegistrationClock(value: RegistrationClock, now: number) {
  const expires = Date.parse(value.expiresAt);
  return {
    expired: !Number.isFinite(expires) || now >= expires,
    resendSeconds: Math.max(0, Math.ceil((value.resendAt - now) / 1000)),
  };
}
const samePolicy = (a: ServiceConsentPolicy, b: ServiceConsentPolicy) =>
  JSON.stringify(a) === JSON.stringify(b);
const statusOf = (error: unknown) =>
  error && typeof error === "object" && "status" in error ? error.status : null;

/** Only view memory holds the challenge capability; snapshots contain no proof,
 * password or session token. The owner must also guard its async token storage. */
export function createEmailRegistrationFlow(options: {
  signal: AbortSignal;
  api: (signal: AbortSignal) => RegistrationApi;
  onChange: (view: EmailRegistrationView) => void;
  onRegistered: (token: string) => Promise<void>;
  now?: () => number;
}) {
  const lifetime = createSessionGuard();
  const now = options.now ?? Date.now;
  let view = initialEmailRegistrationView();
  let pending: PendingRegistration | null = null;
  let locked = false;
  let disposed = options.signal.aborted;
  if (disposed) view = { ...view, stage: "unavailable" };
  const alive = () => !disposed && !options.signal.aborted;
  function publish(patch: Partial<EmailRegistrationView>) {
    if (!alive()) return;
    view = { ...view, ...patch };
    options.onChange(view);
  }
  function forget() {
    pending = null;
    lifetime.reset();
    locked = false;
  }
  function dispose() {
    options.signal.removeEventListener("abort", aborted);
    disposed = true;
    forget();
  }
  function aborted() {
    dispose();
    view = { ...initialEmailRegistrationView(), stage: "unavailable" };
    options.onChange(view);
  }
  if (!disposed)
    options.signal.addEventListener("abort", aborted, { once: true });
  function active(ticket: SessionTicket) {
    return alive() && ticket.active();
  }
  function check(ticket: SessionTicket) {
    ticket.check();
    if (!alive()) throw new Error("Registration view ended");
  }
  async function operation(
    task: (api: RegistrationApi, ticket: SessionTicket) => Promise<void>,
    failed: (error: unknown) => void,
  ) {
    if (!alive() || locked) return;
    locked = true; // Synchronous: a second press cannot create another POST.
    const ticket = lifetime.capture();
    publish({ busy: true, error: "", notice: "" });
    try {
      await task(options.api(ticket.signal), ticket);
    } catch (error) {
      if (active(ticket)) failed(error);
    } finally {
      if (active(ticket)) {
        locked = false;
        publish({ busy: false });
      }
    }
  }
  async function policies(api: RegistrationApi, ticket: SessionTicket) {
    const [registration, legal] = await Promise.all([
      api.registrationPolicy(),
      api.legalConsentPolicy(),
    ]);
    check(ticket);
    if (
      registration.emailVerification !== "required" ||
      !samePolicy(registration.consentPolicy, legal)
    ) {
      publish({
        stage: "unavailable",
        policy: null,
        challenge: null,
        error: "Регистрация сейчас недоступна. Попробуйте позже.",
      });
      return null;
    }
    return registration.consentPolicy;
  }
  function acceptChallenge(value: EmailRegistrationChallenge) {
    const next = {
      ...value,
      resendAt: now() + Math.max(60, value.resendAfterSeconds) * 1000,
    };
    if (emailRegistrationClock(next, now()).expired)
      throw new Error("Registration challenge expired");
    pending = next;
    publish({
      stage: "code",
      challenge: { expiresAt: next.expiresAt, resendAt: next.resendAt },
      notice: "Код отправлен. Проверьте почту и папку «Спам».",
    });
  }
  function expire() {
    if (!alive() || !pending || !emailRegistrationClock(pending, now()).expired)
      return;
    forget();
    publish({
      stage: "form",
      busy: false,
      challenge: null,
      notice: "",
      error: "Срок кода истёк. Начните регистрацию заново.",
    });
  }
  return {
    snapshot: () => view,
    dispose,
    expire,
    restart() {
      if (!alive() || view.stage === "complete") return;
      forget();
      publish({
        stage: view.policy ? "form" : "unavailable",
        busy: false,
        challenge: null,
        error: "",
        notice: "",
      });
    },
    async load() {
      if (!alive() || locked || view.stage === "complete") return;
      pending = null;
      await operation(
        async (api, ticket) => {
          publish({ stage: "loading", policy: null, challenge: null });
          const policy = await policies(api, ticket);
          if (policy) publish({ stage: "form", policy });
        },
        () =>
          publish({
            stage: "unavailable",
            error: "Не удалось загрузить условия. Проверьте связь и повторите.",
          }),
      );
    },
    async begin(input: {
      email: string;
      password: string;
      consents: ServiceConsentChoice | null;
    }) {
      if (!alive() || locked || view.stage !== "form" || !view.policy) return;
      const parsed = registrationCredentialsSchema.safeParse(input);
      if (!parsed.success) {
        publish({
          error: "Укажите корректный email и пароль от 6 до 128 символов.",
        });
        return;
      }
      const selected = input.consents ? { ...input.consents } : null;
      if (
        !selected?.personalData ||
        selected.policyVersion !== view.policy.version
      ) {
        publish({ error: "Подтвердите согласие на обработку данных." });
        return;
      }
      const shownPolicy = view.policy;
      const credentials = parsed.data;
      try {
        await operation(
          async (api, ticket) => {
            const policy = await policies(api, ticket);
            if (!policy) return;
            if (!samePolicy(shownPolicy, policy)) {
              publish({
                stage: "form",
                policy,
                error:
                  "Условия обновились. Прочитайте их и подтвердите согласие заново.",
              });
              return;
            }
            const value = await api.beginEmailRegistration(
              credentials.email,
              credentials.password,
              selected,
            );
            check(ticket);
            acceptChallenge(value);
          },
          (error) =>
            publish({
              error:
                statusOf(error) === 429
                  ? "Слишком много попыток. Попробуйте позже."
                  : "Не удалось начать регистрацию. Попробуйте позже или вернитесь ко входу.",
            }),
        );
      } finally {
        credentials.password = "";
      }
    },
    async resend() {
      if (!alive() || locked || view.stage !== "code" || !pending) return;
      const clock = emailRegistrationClock(pending, now());
      if (clock.expired) return expire();
      if (clock.resendSeconds) return;
      const current = pending;
      // An ambiguous delivery must not allow immediate duplicate sends.
      pending = { ...current, resendAt: now() + 60_000 };
      publish({
        challenge: { expiresAt: pending.expiresAt, resendAt: pending.resendAt },
      });
      await operation(
        async (api, ticket) => {
          const value = await api.resendEmailRegistration(
            current.challengeId,
            current.proof,
          );
          check(ticket);
          if (
            value.challengeId.toLowerCase() !==
            current.challengeId.toLowerCase()
          ) {
            pending = null;
            publish({ stage: "form", challenge: null });
            throw new Error("Registration challenge binding changed");
          }
          acceptChallenge(value);
        },
        () =>
          publish({
            error:
              "Не удалось подтвердить отправку. Проверьте почту или попробуйте позже.",
          }),
      );
    },
    async confirm(code: string) {
      if (!alive() || locked || view.stage !== "code" || !pending) return;
      if (emailRegistrationClock(pending, now()).expired) return expire();
      if (!emailRegistrationCodeValid(code)) {
        publish({ error: "Введите 6 цифр из письма." });
        return;
      }
      const current = pending;
      let token = "";
      await operation(
        async (api, ticket) => {
          const result = await api.confirmEmailRegistration(
            current.challengeId,
            current.proof,
            code,
          );
          check(ticket);
          if (!result.token) throw new Error("Native session missing");
          token = result.token;
          pending = null;
          publish({
            stage: "complete",
            challenge: null,
            notice: "Почта подтверждена.",
          });
          check(ticket);
          await options.onRegistered(token);
          check(ticket);
        },
        (error) => {
          if (view.stage === "complete") {
            publish({
              error:
                "Почта подтверждена. Вернитесь ко входу, чтобы войти в аккаунт.",
            });
          } else {
            if (statusOf(error) === 410) {
              pending = null;
              publish({ stage: "form", challenge: null });
            }
            publish({
              error:
                statusOf(error) === 429
                  ? "Слишком много попыток. Попробуйте позже."
                  : "Не удалось подтвердить почту. Проверьте код или начните заново.",
            });
          }
        },
      );
      token = "";
    },
  };
}
