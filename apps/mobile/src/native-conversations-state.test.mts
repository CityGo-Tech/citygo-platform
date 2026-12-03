import assert from "node:assert/strict";
import test from "node:test";
import { createSessionGuard } from "@citygo/api-client";
import {
  CHAT_MAX_CHARACTERS,
  aiModeIds,
  aiModeLabels,
  type Dashboard,
  type Message,
} from "@citygo/contracts";
import {
  createNativeConversations,
  orderedNativeMessages,
  type NativeConversationsState,
} from "./native-conversations-state.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function board(): Dashboard {
  return {
    user: { id: "1", email: "native@example.test" },
    profile: null,
    quests: [],
    xp: 0,
    thread: null,
    provider: "routerai",
    aiAccess: {
      policy: {
        id: "a".repeat(64),
        version: "test",
        provider: "routerai",
        model: "synthetic/model",
        recipient: "synthetic",
        routing: "synthetic",
        data: "synthetic",
      },
      granted: true,
      dailyLimit: 0,
      modes: {
        catalogId: "b".repeat(64),
        defaultMode: "balanced",
        options: aiModeIds.map((id) => ({
          id,
          label: aiModeLabels[id],
          available: true,
          ...(id === "minimum"
            ? {
                price: {
                  kind: "fixed" as const,
                  currency: "RUB" as const,
                  amountMicros: 3_000_000 as const,
                },
              }
            : {}),
        })),
      },
      credit: {
        currency: "RUB",
        bonusGranted: false,
        grantedMicros: 20_000_000,
        heldMicros: 0,
        spentMicros: 0,
        availableMicros: 20_000_000,
        reservationMode: "fixed5_overdraft",
        minimumRequestBalanceMicros: 5_000_000,
        chargingStatus: "routerai_citygo_10x",
        topUpAvailable: true,
        history: [],
      },
    },
  };
}
const message = (id: string): Message => ({
  id,
  role: "assistant",
  content: "synthetic message " + id,
  agentKey: "support",
  status: "complete",
});
const thread = {
  id: "12",
  agentKey: "support" as const,
  assistantKey: "support" as const,
  closed: false,
  messages: [],
};
const summary = {
  id: "12",
  agentKey: "support",
  assistantKey: "support",
  closed: false,
  updatedAt: "2026-11-02T00:00:00Z",
  preview: "synthetic",
};
function setup(
  handler?: (path: string, init?: RequestInit) => Promise<Response | undefined>,
) {
  const guard = createSessionGuard();
  guard.reset("1");
  const published: NativeConversationsState[] = [];
  const requests: {
    path: string;
    body: Record<string, unknown> | undefined;
    signal?: AbortSignal | null;
  }[] = [];
  let uuidCount = 0,
    denied = 0,
    refreshed = 0;
  const resource = createNativeConversations({
    base: "https://native.example.test/api",
    board: board(),
    access: {
      token: "synthetic-private-session",
      userId: "1",
      sessionTicket: guard.capture(),
    },
    uuid: () => {
      uuidCount++;
      return "00000000-0000-4000-8000-000000000001";
    },
    publish: (state) => published.push(state),
    onAccessDenied: () => {
      denied++;
    },
    onBalanceChanged: async () => {
      refreshed++;
    },
    fetch: async (url, init) => {
      const path =
        new URL(String(url)).pathname.replace(/^\/api/, "") +
        new URL(String(url)).search;
      assert.equal(
        new Headers(init?.headers).get("Authorization"),
        "Bearer synthetic-private-session",
      );
      assert.equal(new Headers(init?.headers).get("X-CityGo-Client"), "native");
      requests.push({
        path,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        signal: init?.signal,
      });
      const handled = await handler?.(path, init);
      if (handled) return handled;
      if (path === "/v1/dashboard") return Response.json(board());
      if (path === "/v1/conversations")
        return Response.json({
          userId: "1",
          conversations: [summary],
          nextCursor: null,
        });
      if (path === "/v1/conversations/12")
        return Response.json({ userId: "1", thread });
      if (path === "/v1/conversations/12/messages")
        return Response.json({
          userId: "1",
          threadId: "12",
          messages: [message("200")],
          nextCursor: null,
        });
      assert.fail("Unexpected request: " + path);
    },
  });
  return {
    resource,
    guard,
    published,
    requests,
    uuidCount: () => uuidCount,
    denied: () => denied,
    refreshed: () => refreshed,
  };
}
function sse(text = "synthetic answer") {
  return new Response(
    `data: ${JSON.stringify({ type: "delta", text })}\n\ndata: ${JSON.stringify({ type: "done", messageId: "201" })}\n\n`,
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

test("general and pinned coordinator conversations retain independent IDs and histories", async () => {
  const harness = setup(async (path) => {
    if (path === "/v1/conversations")
      return Response.json({
        userId: "1",
        conversations: [summary, { ...summary, id: "11", assistantKey: null }],
        nextCursor: null,
      });
    if (path === "/v1/conversations/11")
      return Response.json({
        userId: "1",
        thread: { ...thread, id: "11", assistantKey: null },
      });
    if (path === "/v1/conversations/11/messages")
      return Response.json({
        userId: "1",
        threadId: "11",
        messages: [message("100")],
        nextCursor: null,
      });
    return undefined;
  });
  await harness.resource.load();
  assert.deepEqual(
    harness.resource.snapshot().conversations.map((item) => item.id),
    ["12", "11"],
  );
  await harness.resource.open("12");
  assert.equal(harness.resource.snapshot().thread!.assistantKey, "support");
  assert.deepEqual(
    harness.resource.snapshot().messages.map((item) => item.id),
    ["200"],
  );
  await harness.resource.open("11");
  assert.equal(harness.resource.snapshot().thread!.assistantKey, null);
  assert.deepEqual(
    harness.resource.snapshot().messages.map((item) => item.id),
    ["100"],
  );
  assert.equal(
    harness.requests.filter((request) => request.body !== undefined).length,
    0,
  );
  harness.resource.dispose();
});

test("native history prepends every old page in exact ID order without truncating or rounding IDs", async () => {
  const newer = Array.from({ length: 100 }, (_, index) =>
    message(String(9007199254741000n + BigInt(index))),
  );
  const older = [message("9007199254740999")];
  const harness = setup(async (path) => {
    if (path === "/v1/conversations/12/messages")
      return Response.json({
        userId: "1",
        threadId: "12",
        messages: newer,
        nextCursor: newer[0]!.id,
      });
    if (path === "/v1/conversations/12/messages?before=" + newer[0]!.id)
      return Response.json({
        userId: "1",
        threadId: "12",
        messages: older,
        nextCursor: null,
      });
    return undefined;
  });
  await harness.resource.open("12");
  assert.equal(harness.resource.snapshot().messages.length, 100);
  await harness.resource.older();
  assert.equal(harness.resource.snapshot().messages.length, 101);
  assert.deepEqual(
    harness.resource.snapshot().messages.map((row) => row.id),
    [...older, ...newer].map((row) => row.id),
  );
  await harness.resource.refresh();
  assert.equal(harness.resource.snapshot().messages.length, 101);
  assert.equal(harness.resource.snapshot().nextMessage, null);
  assert.deepEqual(
    orderedNativeMessages([newer[0]!], [older[0]!, newer[0]!]).map(
      (row) => row.id,
    ),
    [older[0]!.id, newer[0]!.id],
  );
  harness.resource.dispose();
});

test("one explicit send captures UUID, mode/catalog/policy and fixed5 echo, prevents double tap and never guesses a charge", async () => {
  const started = deferred<void>(),
    response = deferred<Response>();
  const harness = setup(async (path) => {
    if (path === "/v1/threads/12/messages") {
      started.resolve();
      return response.promise;
    }
    return undefined;
  });
  await harness.resource.open("12");
  harness.resource.mode("maximum");
  harness.resource.draft("Последний контрольный вопрос");
  const sending = harness.resource.send();
  await started.promise;
  harness.resource.mode("minimum");
  await harness.resource.send();
  assert.equal(harness.uuidCount(), 1);
  assert.equal(
    harness.requests.filter((row) => row.path === "/v1/threads/12/messages")
      .length,
    1,
  );
  assert.deepEqual(
    harness.requests.find((row) => row.path === "/v1/threads/12/messages")!
      .body,
    {
      text: "Последний контрольный вопрос",
      requestId: "00000000-0000-4000-8000-000000000001",
      policyId: "a".repeat(64),
      creditReservationMode: "fixed5_overdraft",
      aiMode: "maximum",
      aiModeCatalogId: "b".repeat(64),
    },
  );
  response.resolve(sse());
  await sending;
  assert.equal(harness.resource.snapshot().busy, null);
  assert.equal(harness.resource.snapshot().mode, "maximum");
  assert.equal(harness.resource.snapshot().pendingText, "");
  assert.equal(harness.refreshed(), 1);
  assert.equal(
    harness.resource.snapshot().board.aiAccess.credit!.spentMicros,
    0,
    "Only the server readback sets balances; no local ×10/fixed-price mutation",
  );
  harness.resource.dispose();
});

test("each public mode is submitted unchanged; consent-required and unavailable modes cannot silently fall back", async () => {
  for (const mode of aiModeIds) {
    const harness = setup(async (path) =>
      path === "/v1/threads/12/messages" ? sse() : undefined,
    );
    await harness.resource.open("12");
    harness.resource.mode(mode);
    harness.resource.draft("Synthetic " + mode);
    await harness.resource.send();
    assert.equal(
      harness.requests.find((row) => row.path === "/v1/threads/12/messages")!
        .body!.aiMode,
      mode,
    );
    harness.resource.dispose();
  }
  const blocked = setup(async (path) => {
    if (path !== "/v1/dashboard") return undefined;
    const current = board();
    current.aiAccess.modes!.options.forEach((option) => {
      option.consentRequired = true;
    });
    return Response.json(current);
  });
  await blocked.resource.load();
  await blocked.resource.open("12");
  blocked.resource.mode("maximum");
  blocked.resource.draft("Do not send");
  await blocked.resource.send();
  assert.equal(blocked.uuidCount(), 0);
  assert.equal(blocked.requests.filter((row) => row.body?.requestId).length, 0);
  blocked.resource.dispose();
});

test("stop aborts exactly the existing stream, then reads history and balance without a second POST", async () => {
  const started = deferred<void>();
  const harness = setup(async (path, init) => {
    if (path !== "/v1/threads/12/messages") return undefined;
    started.resolve();
    return new Promise<Response>((_resolve, reject) =>
      init!.signal!.addEventListener(
        "abort",
        () => reject(new DOMException("Stopped", "AbortError")),
        { once: true },
      ),
    );
  });
  await harness.resource.open("12");
  harness.resource.draft("Synthetic stop");
  const sending = harness.resource.send();
  await started.promise;
  harness.resource.stop();
  await sending;
  assert.equal(
    harness.requests.filter((row) => row.path === "/v1/threads/12/messages")
      .length,
    1,
  );
  assert.equal(harness.refreshed(), 1);
  assert.equal(harness.resource.snapshot().busy, null);
  assert.match(harness.resource.snapshot().notice, /остановлен/);
  harness.resource.dispose();
});

test("session switch cancels old reads and suppresses late foreign results/401 side effects", async () => {
  const response = deferred<Response>();
  const harness = setup(async (path) =>
    path === "/v1/conversations/12/messages" ? response.promise : undefined,
  );
  const opening = harness.resource.open("12");
  harness.guard.reset("2");
  response.resolve(
    Response.json({
      userId: "1",
      threadId: "12",
      messages: [message("200")],
      nextCursor: null,
    }),
  );
  await opening;
  assert.equal(harness.resource.snapshot().phase, "closed");
  assert.equal(harness.resource.snapshot().messages.length, 0);
  assert.equal(
    harness.denied(),
    0,
    "A cancelled old request cannot terminate the next account",
  );
  assert.equal(harness.refreshed(), 0);
});

test("wrong-owner detail or history is rejected before any private messages become visible", async () => {
  const harness = setup(async (path) =>
    path === "/v1/conversations/12/messages"
      ? Response.json({
          userId: "2",
          threadId: "12",
          messages: [message("200")],
          nextCursor: null,
        })
      : undefined,
  );
  await harness.resource.open("12");
  assert.equal(harness.resource.snapshot().phase, "closed");
  assert.equal(harness.resource.snapshot().messages.length, 0);
  assert.equal(harness.denied(), 1);
  assert.equal(
    harness.published.some((state) => state.messages.length > 0),
    false,
  );
});

test("uncertain server error is not retried and failed readback requires explicit refresh before another send", async () => {
  let sent = false,
    allowRefresh = false;
  const harness = setup(async (path) => {
    if (path === "/v1/threads/12/messages") {
      sent = true;
      return Response.json({ error: "Временная ошибка" }, { status: 503 });
    }
    if (sent && !allowRefresh && path === "/v1/conversations/12/messages")
      return Response.json({ error: "Временная ошибка" }, { status: 503 });
    return undefined;
  });
  await harness.resource.open("12");
  harness.resource.draft("Synthetic uncertainty");
  await harness.resource.send();
  assert.equal(harness.resource.snapshot().needsRefresh, true);
  harness.resource.draft("Do not repeat while uncertain");
  await harness.resource.send();
  assert.equal(
    harness.requests.filter((row) => row.path === "/v1/threads/12/messages")
      .length,
    1,
  );
  allowRefresh = true;
  await harness.resource.refresh();
  assert.equal(harness.resource.snapshot().needsRefresh, false);
  assert.equal(harness.resource.snapshot().pendingText, "");
  harness.resource.dispose();
});

test("disposing an active stream aborts it without reading balance/history or publishing a late response", async () => {
  const started = deferred<void>();
  const harness = setup(async (path, init) => {
    if (path !== "/v1/threads/12/messages") return undefined;
    started.resolve();
    return new Promise<Response>((_resolve, reject) =>
      init!.signal!.addEventListener(
        "abort",
        () => reject(new DOMException("Closed", "AbortError")),
        { once: true },
      ),
    );
  });
  await harness.resource.open("12");
  harness.resource.draft("Synthetic dispose");
  const sending = harness.resource.send();
  await started.promise;
  const before = harness.requests.length;
  harness.resource.dispose();
  await sending;
  assert.equal(harness.requests.length, before);
  assert.equal(harness.refreshed(), 0);
  assert.equal(harness.resource.snapshot().messages.length, 0);
});

test("post-stream readback updates server-closed conversation without discarding older loaded messages", async () => {
  let complete = false;
  const harness = setup(async (path) => {
    if (path === "/v1/threads/12/messages") {
      complete = true;
      return sse();
    }
    if (complete && path === "/v1/conversations/12")
      return Response.json({
        userId: "1",
        thread: { ...thread, closed: true },
      });
    return undefined;
  });
  await harness.resource.open("12");
  harness.resource.draft("Synthetic final question");
  await harness.resource.send();
  assert.equal(harness.resource.snapshot().thread!.closed, true);
  harness.resource.draft("No second request into closed conversation");
  await harness.resource.send();
  assert.equal(
    harness.requests.filter((row) => row.path === "/v1/threads/12/messages")
      .length,
    1,
  );
  assert.equal(harness.resource.snapshot().messages[0]!.id, "200");
  harness.resource.dispose();
});

test("upgraded native composer keeps the full main chat limit and never sends an invalid paste", async () => {
  const harness = setup();
  await harness.resource.open("12");
  const valid = "🌍".repeat(CHAT_MAX_CHARACTERS);
  harness.resource.draft(valid);
  assert.equal(harness.resource.snapshot().draft, valid);
  assert.equal(harness.resource.snapshot().draftError, "");
  harness.resource.draft(valid + "x");
  assert.ok(harness.resource.snapshot().draftError);
  await harness.resource.send();
  assert.equal(harness.uuidCount(), 0);
  harness.resource.draft("x".repeat(CHAT_MAX_CHARACTERS + 1));
  assert.ok(harness.resource.snapshot().draftError);
  await harness.resource.send();
  assert.equal(harness.uuidCount(), 0);
  harness.resource.draft("исправлено");
  assert.equal(harness.resource.snapshot().draftError, "");
  harness.resource.dispose();
});
