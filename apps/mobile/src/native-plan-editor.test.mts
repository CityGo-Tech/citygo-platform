import assert from "node:assert/strict";
import test from "node:test";
import { ApiError, createClient, createSessionGuard } from "@citygo/api-client";
import type { PersonalPlanItem } from "@citygo/contracts";
import {
  createNativePlanEditor,
  type NativePlanEditorState,
} from "./native-plan-editor.js";

type Options = Parameters<typeof createNativePlanEditor>[0];
type Api = ReturnType<Options["api"]>;
const item: PersonalPlanItem = {
  id: "1",
  revision: 1,
  title: "Synthetic step",
  details: "Synthetic details",
  status: "pending",
  source: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};
const receipt = { userId: "1", item };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function fixture(overrides: Partial<Api> = {}) {
  const parent = createSessionGuard(),
    sessionTicket = parent.capture();
  const views: NativePlanEditorState[] = [],
    signals: AbortSignal[] = [];
  let uuids = 0,
    refreshes = 0,
    denied = 0,
    allowed = true;
  const api: Api = {
    createPersonalPlanItem: async () => receipt,
    updatePersonalPlanItem: async (_id, body) => ({
      userId: "1",
      item: { ...item, ...body, revision: body.expectedRevision + 1 },
    }),
    removePersonalPlanItem: async (itemId) => ({
      userId: "1",
      itemId,
      removed: true,
    }),
    ...overrides,
  };
  const editor = createNativePlanEditor({
    userId: "1",
    sessionTicket,
    api: (signal) => {
      signals.push(signal);
      return api;
    },
    uuid: () => `00000000-0000-4000-8000-${String(++uuids).padStart(12, "0")}`,
    canMutate: () => allowed,
    refresh: async () => {
      refreshes++;
      return true;
    },
    publish: (value) => views.push(value),
    onAccessDenied: () => {
      denied++;
    },
  });
  return {
    editor,
    parent,
    views,
    signals,
    api,
    counts: () => ({ uuids, refreshes, denied }),
    allow: (value: boolean) => {
      allowed = value;
    },
  };
}

test("native manual plan creation, revision edit and confirmed deletion use the shared native APIs", async () => {
  const parent = createSessionGuard();
  const calls: {
    path: string;
    method: string;
    body: Record<string, unknown>;
    native: string | null;
  }[] = [];
  let refreshes = 0;
  let current = item;
  const editor = createNativePlanEditor({
    userId: "1",
    sessionTicket: parent.capture(),
    uuid: () => "00000000-0000-4000-8000-000000000001",
    canMutate: () => true,
    refresh: async () => {
      refreshes++;
      return true;
    },
    publish: () => {},
    onAccessDenied: () => assert.fail("Unexpected denial"),
    api: (signal) =>
      createClient("https://synthetic.example.test", {
        native: true,
        signal: () => signal,
        token: () => "synthetic-token",
        fetch: async (url, init) => {
          const path = new URL(String(url)).pathname,
            method = init?.method ?? "GET",
            body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          calls.push({
            path,
            method,
            body,
            native: new Headers(init?.headers).get("X-CityGo-Client"),
          });
          if (method === "DELETE")
            return Response.json({
              userId: "1",
              itemId: current.id,
              removed: true,
            });
          current = {
            ...current,
            title: String(body.title),
            details: String(body.details),
            ...(method === "PATCH"
              ? {
                  status: body.status as "completed",
                  revision: current.revision + 1,
                }
              : {}),
          };
          return Response.json({ userId: "1", item: current });
        },
      }),
  });
  editor.startCreate();
  editor.change({ title: "  New step  ", details: "  New description  " });
  await editor.save();
  assert.deepEqual(calls[0], {
    path: "/v1/personal-plan",
    method: "POST",
    body: {
      operationId: "00000000-0000-4000-8000-000000000001",
      sourceMessageId: null,
      title: "New step",
      details: "New description",
    },
    native: "native",
  });
  editor.startItem(current, "edit");
  editor.change({
    title: "Edited",
    details: "Edited details",
    status: "completed",
  });
  await editor.save();
  assert.deepEqual(calls[1]!.body, {
    expectedRevision: 1,
    title: "Edited",
    details: "Edited details",
    status: "completed",
  });
  editor.startItem(current, "remove");
  assert.equal(calls.length, 2);
  await editor.remove();
  assert.deepEqual(calls[2], {
    path: "/v1/personal-plan/1",
    method: "DELETE",
    body: { expectedRevision: 2 },
    native: "native",
  });
  assert.equal(refreshes, 3);
  assert.equal(editor.snapshot().mode, "closed");
  editor.dispose();
});

test("an uncertain create only retries its frozen body and operation, even after closing its editor", async () => {
  const bodies: unknown[] = [];
  const f = fixture({
    createPersonalPlanItem: async (body) => {
      bodies.push({ ...body });
      if (bodies.length === 1)
        throw new ApiError(0, "synthetic-private-detail", "timeout");
      // An idempotent replay may return the current version edited elsewhere.
      return {
        userId: "1",
        item: { ...item, title: "Current server title", revision: 3 },
      };
    },
  });
  f.editor.startCreate();
  f.editor.change({ title: "Frozen title", details: "Frozen details" });
  await f.editor.save();
  assert.equal(f.editor.snapshot().uncertain, true);
  assert.equal(f.editor.snapshot().error.includes("synthetic-private"), false);
  assert.equal(bodies.length, 1);
  f.editor.change({ title: "Must not replace the old operation" });
  f.editor.cancel();
  f.editor.startCreate();
  assert.equal(f.editor.snapshot().title, "Frozen title");
  await f.editor.save();
  assert.deepEqual(bodies[1], bodies[0]);
  assert.equal(f.counts().uuids, 1);
  assert.equal(f.counts().refreshes, 1);
  assert.equal(f.editor.snapshot().uncertain, false);
  f.editor.dispose();
});

test("double taps and an older cancelled result cannot unlock or publish over a later retry", async () => {
  const first = deferred<typeof receipt>(),
    second = deferred<typeof receipt>();
  let calls = 0;
  const f = fixture({
    createPersonalPlanItem: async () =>
      ++calls === 1 ? first.promise : second.promise,
  });
  f.editor.startCreate();
  f.editor.change({ title: "One step" });
  const old = f.editor.save();
  await f.editor.save();
  assert.equal(calls, 1);
  f.editor.cancel();
  f.editor.startCreate();
  const recent = f.editor.save();
  const count = f.views.length;
  first.resolve(receipt);
  await old;
  assert.equal(f.views.length, count);
  await f.editor.save();
  assert.equal(calls, 2);
  second.resolve(receipt);
  await recent;
  assert.equal(f.counts().uuids, 1);
  assert.equal(f.counts().refreshes, 1);
  f.editor.dispose();
});

test("edit pins the opened revision and a conflict requires an explicit refresh and a fresh item", async () => {
  const revisions: number[] = [];
  const f = fixture({
    updatePersonalPlanItem: async (_id, value) => {
      revisions.push(value.expectedRevision);
      if (revisions.length === 1)
        throw new ApiError(409, "synthetic-private-conflict");
      return {
        userId: "1",
        item: {
          ...item,
          title: value.title,
          details: value.details,
          status: value.status,
          revision: value.expectedRevision + 1,
        },
      };
    },
  });
  const opened = { ...item };
  f.editor.startItem(opened, "edit");
  opened.revision = 99;
  f.editor.change({ title: "Edited" });
  await f.editor.save();
  assert.deepEqual(revisions, [1]);
  assert.equal(f.editor.snapshot().needsReload, true);
  await f.editor.save();
  f.editor.startItem({ ...item, revision: 2 }, "edit");
  assert.deepEqual(revisions, [1]);
  await f.editor.refresh();
  assert.equal(f.editor.snapshot().mode, "closed");
  f.editor.startItem({ ...item, revision: 2 }, "edit");
  f.editor.change({ title: "Fresh edit" });
  await f.editor.save();
  assert.deepEqual(revisions, [1, 2]);
  f.editor.dispose();
});

test("owner change or unmount aborts an explicit delete and rejects even non-cooperating late responses", async () => {
  for (const end of ["owner", "unmount"] as const) {
    const waiting = deferred<{
      userId: string;
      itemId: string;
      removed: true;
    }>();
    const sent: number[] = [];
    const f = fixture({
      removePersonalPlanItem: async (_id, revision) => {
        sent.push(revision);
        return waiting.promise;
      },
    });
    f.editor.startItem({ ...item, revision: 4 }, "remove");
    assert.deepEqual(sent, []);
    const removing = f.editor.remove();
    await f.editor.remove();
    assert.deepEqual(sent, [4]);
    if (end === "owner") f.parent.reset("other-owner");
    else f.editor.dispose();
    const count = f.views.length;
    waiting.resolve({ userId: "1", itemId: "1", removed: true });
    await removing;
    assert.equal(f.signals.at(-1)!.aborted, true);
    assert.equal(f.views.length, count);
    assert.equal(f.counts().refreshes, 0);
    f.editor.dispose();
  }
});

test("a foreign owner receipt closes access without publishing its private item", async () => {
  const f = fixture({
    createPersonalPlanItem: async () => ({
      userId: "2",
      item: { ...item, title: "foreign-private-title" },
    }),
  });
  f.editor.startCreate();
  f.editor.change({ title: "Own draft" });
  await f.editor.save();
  assert.equal(f.counts().denied, 1);
  assert.equal(f.counts().refreshes, 0);
  assert.equal(f.editor.snapshot().mode, "closed");
  assert.equal(
    JSON.stringify(f.views).includes("foreign-private-title"),
    false,
  );
  f.editor.startCreate();
  await f.editor.save();
  assert.equal(f.counts().uuids, 1);
});

test("validation and a resource mutation gate prevent any write; an explicit rejection permits correction", async () => {
  let calls = 0;
  const f = fixture({
    createPersonalPlanItem: async () => {
      calls++;
      throw new ApiError(400, "synthetic-private-rejection");
    },
  });
  f.editor.startCreate();
  for (const draft of [
    { title: " " },
    { title: "x".repeat(121) },
    { title: "Title", details: "x".repeat(4001) },
  ]) {
    f.editor.change(draft);
    await f.editor.save();
  }
  assert.equal(calls, 0);
  f.editor.change({ title: "Title", details: "" });
  f.allow(false);
  await f.editor.save();
  assert.equal(calls, 0);
  f.allow(true);
  await f.editor.save();
  assert.equal(calls, 1);
  assert.equal(f.editor.snapshot().uncertain, false);
  f.editor.change({ title: "Corrected" });
  assert.equal(f.editor.snapshot().title, "Corrected");
  assert.equal(calls, 1);
  f.editor.dispose();
});
