import { createClient } from "@citygo/api-client";

export function isMaxWebFrame() {
  return (
    typeof window !== "undefined" &&
    window.top !== window &&
    window.location.pathname === "/mini/max"
  );
}

export function createWebClient(
  options?: Omit<
    NonNullable<Parameters<typeof createClient>[1]>,
    "native" | "token" | "fetch"
  >,
) {
  return createClient("/api", {
    ...options,
    fetch(input, init) {
      if (!isMaxWebFrame()) return fetch(input, init);
      const headers = new Headers(init?.headers);
      headers.set("X-CityGo-Session-Context", "max-web");
      return fetch(input, { ...init, headers, redirect: "error" });
    },
  });
}
