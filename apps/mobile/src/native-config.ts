const pilot = "https://pilot.xn--c1ajazlh.xn--p1ai";

/** Public routing only. No provider credentials belong in a mobile bundle. */
export function nativeRuntimeConfig(
  apiValue: string | undefined,
  webValue: string | undefined,
  development = false,
) {
  function checked(value: string, api: boolean) {
    const url = new URL(value);
    const local = ["localhost", "127.0.0.1", "10.0.2.2"].includes(url.hostname);
    if (
      (url.protocol !== "https:" &&
        !(development && local && url.protocol === "http:")) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (!api && url.pathname !== "/")
    )
      throw new Error("Некорректный адрес CityGo в сборке приложения.");
    return url.toString().replace(/\/$/, "");
  }
  return {
    api: checked(apiValue ?? `${pilot}/api`, true),
    web: checked(webValue ?? pilot, false),
  };
}
