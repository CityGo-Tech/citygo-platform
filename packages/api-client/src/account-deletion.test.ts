import assert from "node:assert/strict";
import test from "node:test";
import { ApiError, createClient, createSessionGuard } from "./index.js";
import { deleteAccountInputSchema } from "@citygo/contracts";

const receipt = { ok: true, reference: "118c307b-a62c-4928-8693-0dde6fb92d61" };
const confirmation = {
  password: "  synthetic password  ",
  confirm: true as const,
};

test("only explicit owner confirmation sends an authenticated single deletion", async () => {
  const calls: string[] = [];
  const client = createClient("https://citygo.example.test", {
    native: true,
    token: () => "synthetic-token",
    fetch: async (url, init) => {
      calls.push(String(url));
      assert.equal(init?.method, "POST");
      assert.equal(
        new Headers(init.headers).get("Authorization"),
        "Bearer synthetic-token",
      );
      assert.deepEqual(JSON.parse(String(init.body)), confirmation);
      return Response.json(receipt);
    },
  });
  assert.equal(calls.length, 0);
  for (const invalid of [
    { ...confirmation, confirm: false },
    { ...confirmation, password: "" },
    { password: confirmation.password },
    { ...confirmation, userId: "another" },
  ])
    assert.equal(deleteAccountInputSchema.safeParse(invalid).success, false);
  await assert.rejects(client.deleteAccount({ ...confirmation, password: "" }));
  assert.equal(calls.length, 0);
  assert.deepEqual(await client.deleteAccount(confirmation), receipt);
  assert.deepEqual(calls, ["https://citygo.example.test/v1/account/delete"]);
});

test("rejection, conflict and ambiguous replies do not confirm deletion or get retried", async () => {
  for (const [status, response] of [
    [401, { error: "expired" }],
    [403, { error: "rejected" }],
    [409, { error: "pending" }],
    [200, { ok: false }],
    [200, { ok: true }],
    [200, { ok: true, reference: "bad-reference" }],
    [200, { ...receipt, password: "redacted" }],
  ] as const) {
    let calls = 0;
    const client = createClient("https://citygo.example.test", {
      fetch: async () => {
        calls++;
        return Response.json(response, { status });
      },
    });
    await assert.rejects(
      client.deleteAccount(confirmation),
      (error: unknown) =>
        error instanceof ApiError &&
        error.status === status &&
        (status !== 200 ||
          error.message.includes("Подтверждение удаления не получено")),
    );
    assert.equal(calls, 1);
  }
});

test("late acknowledgement cannot clear a replacement account", async () => {
  const guard = createSessionGuard();
  const ticket = guard.capture();
  let resolve!: (response: Response) => void;
  const client = createClient("https://citygo.example.test", {
    signal: () => ticket.signal,
    fetch: async () =>
      new Promise<Response>((done) => {
        resolve = done;
      }),
  });
  const pending = client.deleteAccount(confirmation);
  const check = assert.rejects(
    pending,
    (error: unknown) => error instanceof ApiError && error.code === "aborted",
  );
  guard.reset("replacement");
  resolve(Response.json(receipt));
  await check;
});
