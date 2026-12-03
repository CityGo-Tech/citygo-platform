import assert from "node:assert/strict";
import test from "node:test";
import { createClient } from "@citygo/api-client";
import type { ServiceConsentPolicy } from "@citygo/contracts";
import {
  createEmailRegistrationFlow,
  emailRegistrationClock,
  emailRegistrationCodeValid,
  type EmailRegistrationView,
} from "./email-registration-state.js";

type Options = Parameters<typeof createEmailRegistrationFlow>[0];
type Api = ReturnType<Options["api"]>;
const policy: ServiceConsentPolicy = {
  version: "synthetic-v1",
  personalData: {
    label: "Synthetic required consent",
    text: "Synthetic personal data document",
    url: "/legal/personal-data-consent",
    required: true,
  },
  marketing: {
    label: "Synthetic optional consent",
    text: "Synthetic optional document",
    url: "/legal/marketing-consent",
    required: false,
  },
};
const challenge = {
  challengeId: "123e4567-e89b-42d3-a456-426614174001",
  proof: "ab".repeat(32),
  expiresAt: new Date(600_000).toISOString(),
  resendAfterSeconds: 0,
};
const input = () => ({
  email: "SYNTHETIC@EXAMPLE.TEST",
  password: "  а!b ",
  consents: {
    policyVersion: policy.version,
    personalData: true as const,
    marketing: false,
  },
});
const auth = {
  token: "synthetic-session-token",
  user: { id: "1", email: "synthetic@example.test" },
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function fixture(overrides: Partial<Api> = {}, signal?: AbortSignal) {
  let now = 1000;
  const parent = new AbortController();
  const views: EmailRegistrationView[] = [];
  const tokens: string[] = [];
  const signals: AbortSignal[] = [];
  const counts = { begin: 0, resend: 0, confirm: 0 };
  const api: Api = {
    registrationPolicy: async () => ({
      emailVerification: "required",
      consentPolicy: policy,
    }),
    legalConsentPolicy: async () => policy,
    beginEmailRegistration: async () => {
      counts.begin++;
      return challenge;
    },
    resendEmailRegistration: async () => {
      counts.resend++;
      return challenge;
    },
    confirmEmailRegistration: async () => {
      counts.confirm++;
      return auth;
    },
    ...overrides,
  };
  const flow = createEmailRegistrationFlow({
    signal: signal ?? parent.signal,
    api: (s) => {
      signals.push(s);
      return api;
    },
    onChange: (value) => views.push(value),
    onRegistered: async (token) => {
      tokens.push(token);
    },
    now: () => now,
  });
  return {
    flow,
    parent,
    views,
    tokens,
    signals,
    counts,
    api,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test("native registration uses exact APIs, explicit consent and current rotated proof; no automatic sends", async () => {
  let now = 1000;
  const parent = new AbortController();
  const calls: {
    path: string;
    method: string;
    body: unknown;
    native: string | null;
  }[] = [];
  const tokens: string[] = [];
  const rotated = {
    ...challenge,
    proof: "cd".repeat(32),
    resendAfterSeconds: 120,
  };
  const flow = createEmailRegistrationFlow({
    signal: parent.signal,
    api: (signal) =>
      createClient("https://synthetic.example.test", {
        native: true,
        signal: () => signal,
        fetch: async (url, init) => {
          const path = new URL(String(url)).pathname;
          calls.push({
            path,
            method: init?.method ?? "GET",
            body: init?.body ? JSON.parse(String(init.body)) : null,
            native: new Headers(init?.headers).get("X-CityGo-Client"),
          });
          return Response.json(
            path.endsWith("/registration-policy")
              ? { emailVerification: "required", consentPolicy: policy }
              : path.endsWith("/consent-policy")
                ? policy
                : path.endsWith("/confirm")
                  ? auth
                  : path.endsWith("/resend")
                    ? rotated
                    : challenge,
          );
        },
      }),
    onChange: () => {},
    onRegistered: async (token) => {
      tokens.push(token);
    },
    now: () => now,
  });
  await flow.load();
  assert.equal(calls.filter((x) => x.method === "POST").length, 0);
  await flow.begin({ ...input(), consents: null });
  assert.equal(calls.filter((x) => x.method === "POST").length, 0);
  await flow.begin(input());
  assert.equal(flow.snapshot().stage, "code");
  const first = calls.find((x) => x.path.endsWith("/register"))!;
  assert.deepEqual(first.body, {
    email: "synthetic@example.test",
    password: "  а!b ",
    consents: input().consents,
  });
  assert.equal(
    emailRegistrationClock(flow.snapshot().challenge!, now).resendSeconds,
    60,
  );
  await flow.resend();
  assert.equal(calls.filter((x) => x.path.endsWith("/resend")).length, 0);
  now += 60_000;
  assert.equal(calls.filter((x) => x.path.endsWith("/resend")).length, 0);
  await flow.resend();
  assert.equal(
    emailRegistrationClock(flow.snapshot().challenge!, now).resendSeconds,
    120,
  );
  await flow.confirm("012345");
  await flow.confirm("012345");
  assert.deepEqual(tokens, [auth.token]);
  assert.deepEqual(
    calls.filter((x) => x.method === "POST").map((x) => x.path),
    [
      "/v1/auth/email/register",
      "/v1/auth/email/resend",
      "/v1/auth/email/confirm",
    ],
  );
  assert.deepEqual(calls.find((x) => x.path.endsWith("/confirm"))!.body, {
    challengeId: challenge.challengeId,
    proof: rotated.proof,
    code: "012345",
  });
  assert.ok(calls.every((x) => x.native === "native"));
  for (const secret of [
    challenge.proof,
    rotated.proof,
    auth.token,
    input().password,
    challenge.challengeId,
  ])
    assert.equal(JSON.stringify(flow.snapshot()).includes(secret), false);
  flow.dispose();
});

test("a changed policy requires new explicit choices before any registration POST", async () => {
  const f = fixture();
  await f.flow.load();
  const changed = { ...policy, version: "synthetic-v2" };
  f.api.registrationPolicy = async () => ({
    emailVerification: "required",
    consentPolicy: changed,
  });
  f.api.legalConsentPolicy = async () => changed;
  await f.flow.begin(input());
  assert.equal(f.counts.begin, 0);
  assert.equal(f.flow.snapshot().stage, "form");
  assert.equal(f.flow.snapshot().policy!.version, changed.version);
  await f.flow.begin(input());
  assert.equal(f.counts.begin, 0);
  await f.flow.begin({
    ...input(),
    consents: { ...input().consents, policyVersion: changed.version },
  });
  assert.equal(f.counts.begin, 1);
  f.flow.dispose();
});

test("unavailable verification or disagreeing documents cannot fall back to unchecked registration", async () => {
  for (const mode of ["disabled", "unavailable", "mismatch"] as const) {
    const f = fixture({
      registrationPolicy: async () => ({
        emailVerification: mode === "mismatch" ? "required" : mode,
        consentPolicy: policy,
      }),
      legalConsentPolicy: async () =>
        mode === "mismatch" ? { ...policy, version: "other" } : policy,
    });
    await f.flow.load();
    await f.flow.begin(input());
    assert.equal(f.flow.snapshot().stage, "unavailable");
    assert.equal(f.counts.begin, 0);
    assert.deepEqual(f.tokens, []);
    f.flow.dispose();
  }
});

test("double send presses share one operation; back, unmount and owner change reject late challenges", async () => {
  for (const cancel of ["dispose", "abort", "restart"] as const) {
    const waiting = deferred<typeof challenge>();
    let sends = 0;
    const f = fixture({
      beginEmailRegistration: async () => {
        sends++;
        return waiting.promise;
      },
    });
    await f.flow.load();
    const first = f.flow.begin(input());
    await f.flow.begin(input());
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(sends, 1);
    const signal = f.signals.at(-1)!;
    if (cancel === "abort") f.parent.abort();
    else f.flow[cancel]();
    const count = f.views.length;
    waiting.resolve(challenge);
    await first;
    assert.equal(signal.aborted, true);
    assert.equal(f.views.length, count);
    assert.equal(f.flow.snapshot().challenge, null);
    assert.deepEqual(f.tokens, []);
    f.flow.dispose();
  }
});

test("a confirmation that ignores cancellation can never hand a late native token to the parent", async () => {
  for (const cancel of ["dispose", "abort", "restart"] as const) {
    const waiting = deferred<typeof auth>();
    const f = fixture({
      confirmEmailRegistration: async () => waiting.promise,
    });
    await f.flow.load();
    await f.flow.begin(input());
    const confirmed = f.flow.confirm("012345");
    const signal = f.signals.at(-1)!;
    if (cancel === "abort") f.parent.abort();
    else f.flow[cancel]();
    waiting.resolve(auth);
    await confirmed;
    assert.equal(signal.aborted, true);
    assert.deepEqual(f.tokens, []);
    f.flow.dispose();
  }
});

test("expiry prevents confirm/resend and clears the capability without sending a replacement", async () => {
  const f = fixture();
  await f.flow.load();
  await f.flow.begin(input());
  f.advance(600_000);
  await f.flow.confirm("012345");
  await f.flow.resend();
  assert.equal(f.flow.snapshot().stage, "form");
  assert.equal(f.flow.snapshot().challenge, null);
  assert.deepEqual(f.counts, { begin: 1, resend: 0, confirm: 0 });
  assert.equal(emailRegistrationCodeValid("012345"), true);
  for (const code of ["12345", "1234567", " 12345", "１２３４５６"])
    assert.equal(emailRegistrationCodeValid(code), false);
  f.flow.dispose();
});

test("failed resend preserves a cooldown; a foreign challenge response is not adopted", async () => {
  let sends = 0;
  const f = fixture({
    resendEmailRegistration: async () => {
      sends++;
      if (sends === 1) throw new Error("synthetic-private-delivery-detail");
      return {
        ...challenge,
        challengeId: "123e4567-e89b-42d3-a456-426614174002",
      };
    },
  });
  await f.flow.load();
  await f.flow.begin(input());
  f.advance(60_000);
  await f.flow.resend();
  await f.flow.resend();
  assert.equal(sends, 1);
  assert.equal(f.flow.snapshot().error.includes("synthetic-private"), false);
  f.advance(60_000);
  await f.flow.resend();
  assert.equal(f.flow.snapshot().stage, "form");
  assert.equal(f.flow.snapshot().challenge, null);
  assert.deepEqual(f.tokens, []);
  f.flow.dispose();
});

test("wrong codes can be corrected, while an already-aborted view sends nothing", async () => {
  let attempts = 0;
  const f = fixture({
    confirmEmailRegistration: async () => {
      if (++attempts === 1)
        throw Object.assign(new Error("synthetic-private-detail"), {
          status: 400,
        });
      return auth;
    },
  });
  await f.flow.load();
  await f.flow.begin(input());
  await f.flow.confirm("invalid");
  assert.equal(attempts, 0);
  await f.flow.confirm("000000");
  assert.equal(f.flow.snapshot().stage, "code");
  assert.equal(f.flow.snapshot().error.includes("synthetic-private"), false);
  await f.flow.confirm("012345");
  assert.deepEqual(f.tokens, [auth.token]);
  f.flow.dispose();
  const parent = new AbortController();
  parent.abort();
  const ended = fixture({}, parent.signal);
  await ended.flow.load();
  await ended.flow.begin(input());
  assert.equal(ended.flow.snapshot().stage, "unavailable");
  assert.deepEqual(ended.signals, []);
  ended.flow.dispose();
});
