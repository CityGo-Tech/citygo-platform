import assert from "node:assert/strict";
import test from "node:test";
import { nativeRuntimeConfig } from "./native-config.js";

test("installed app defaults to public HTTPS API, never device localhost", () => {
  assert.deepEqual(nativeRuntimeConfig(undefined, undefined), {
    api: "https://pilot.xn--c1ajazlh.xn--p1ai/api",
    web: "https://pilot.xn--c1ajazlh.xn--p1ai",
  });
});
test("release rejects cleartext, credentials, fragments and query routes", () => {
  for (const url of [
    "http://localhost:4000",
    "javascript:alert(1)",
    "https://user:pass@example.com",
    "https://example.com/api?key=abc",
    "https://example.com/api#x",
  ]) {
    assert.throws(() => nativeRuntimeConfig(url, undefined));
  }
  assert.throws(() =>
    nativeRuntimeConfig(undefined, "https://example.com/login"),
  );
});
test("only explicit local development may use emulator HTTP", () => {
  assert.equal(
    nativeRuntimeConfig("http://10.0.2.2:4000", "http://localhost:3000", true)
      .api,
    "http://10.0.2.2:4000",
  );
  assert.throws(() =>
    nativeRuntimeConfig("http://example.com", undefined, true),
  );
});
