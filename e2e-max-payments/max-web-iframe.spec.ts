import {
  createHash,
  createHmac,
  randomUUID,
  X509Certificate,
} from "node:crypto";
import {
  request as upstreamRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createServer } from "node:https";
import {
  chromium,
  expect,
  test as base,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { fixtureCertificate } from "../deploy/fixtures/web-switch-tls.mjs";

const cityGo = "https://max-payments.example.test";
const maxWeb = "https://web.max.ru";
const otherParent = "https://embedder.example.test";
const maxSdkOrigin = "https://st.max.ru";
const webSession = "__Host-citygo";
const maxSession = "__Host-citygo-max";
const sessionContext = "x-citygo-session-context";
const signInPath = "/api/v1/mini-apps/max/sign-in";
const dashboardPath = "/api/v1/dashboard";
const fixtureEmail = "max-web-iframe@example.test";
const sandbox =
  "allow-scripts allow-same-origin allow-popups allow-forms allow-modals allow-storage-access-by-user-activation allow-downloads";
let fixtureNetworkIndex = 0;

function launchData(linked: boolean, startWithTask: boolean) {
  const fields = {
    auth_date: String(Math.floor(Date.now() / 1000)),
    query_id: randomUUID(),
    ...(startWithTask ? { start_param: "coordinator" } : {}),
    user: JSON.stringify({
      id: linked ? 1_555_001 : 1_555_002,
      first_name: "Тестовый пользователь",
    }),
  };
  const ordered = Object.entries(fields)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  const secret = createHmac("sha256", "WebAppData")
    .update("2222222222:QqPpOoNnMmLlKkJjIiHhGgFfEeDdCcBbAaZ")
    .digest();
  return new URLSearchParams({
    ...fields,
    hash: createHmac("sha256", secret).update(ordered).digest("hex"),
  }).toString();
}

type ObservedRequest = {
  method: string;
  path: string;
  marker?: string;
  cookieNames: string[];
};

function localNext(
  browserRequest: IncomingMessage,
  browserResponse: ServerResponse,
  url: URL,
  requests: ObservedRequest[],
  discardSessionCookie: boolean,
  clientAddress: string,
) {
  const headers = { ...browserRequest.headers };
  requests.push({
    method: browserRequest.method ?? "GET",
    path: url.pathname,
    marker: headers[sessionContext]?.toString(),
    cookieNames: (headers.cookie ?? "")
      .split(";")
      .map((cookie) => cookie.trim().split("=")[0]!)
      .filter(Boolean),
  });
  headers.host = "localhost:3000";
  // The trusted loopback proxy represents a different browser in each test.
  // Keep the real API's per-IP sign-in limit active within each scenario.
  headers["x-forwarded-for"] = clientAddress;
  const request = upstreamRequest(
    {
      host: "127.0.0.1",
      port: 3000,
      path: url.pathname + url.search,
      headers,
      method: browserRequest.method,
    },
    (response) => {
      const responseHeaders = { ...response.headers };
      // Simulate a browser that discards the session after a successful login.
      if (discardSessionCookie && url.pathname === signInPath) {
        delete responseHeaders["set-cookie"];
      }
      // Nginx smoke verifies the deployed headers. Replay this one framing
      // policy while leaving the Next/API response and browser transport intact.
      if (
        url.pathname === "/mini/max" &&
        response.statusCode === 200 &&
        (browserRequest.method === "GET" || browserRequest.method === "HEAD")
      ) {
        delete responseHeaders["x-frame-options"];
        responseHeaders["content-security-policy"] =
          `frame-ancestors ${maxWeb}`;
      }
      browserResponse.writeHead(response.statusCode ?? 502, responseHeaders);
      response.pipe(browserResponse);
    },
  );
  request.once("error", () => {
    browserResponse.statusCode = 502;
    browserResponse.end();
  });
  browserRequest.pipe(request);
}

async function embeddedFixture(
  linked: boolean,
  startWithTask: boolean,
  discardSessionCookie: boolean,
  clientAddress: string,
) {
  const requests: ObservedRequest[] = [];
  let initData = launchData(linked, startWithTask);
  const outboundLinks: string[] = [];
  const { certificate, key } = fixtureCertificate("web-switch.example.test");
  const publicKey = new X509Certificate(certificate).publicKey;
  const pin = createHash("sha256")
    .update(publicKey.export({ type: "spki", format: "der" }))
    .digest("base64");
  const server = createServer(
    { cert: certificate, key },
    (request, response) => {
      const origin = `https://${request.headers.host}`;
      const url = new URL(request.url ?? "/", origin);
      if (origin === maxWeb || origin === otherParent) {
        if (url.pathname === "/fixture-open-link") {
          outboundLinks.push(url.searchParams.get("url") ?? "");
          response.writeHead(204).end();
          return;
        }
        const target =
          url.searchParams.get("page") === "web" ? "/" : "/mini/max";
        response.setHeader("content-type", "text/html");
        response.end(
          `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
            <style>body { margin: 0 } iframe { display: block; width: 100%; height: 100dvh; border: 0 }</style>
            <iframe title="CityGo fixture" credentialless sandbox="${sandbox}" src="${cityGo}${target}#WebAppData=fixture"></iframe>
            <script>window.addEventListener('message', (event) => {
              if (event.origin === '${cityGo}' && typeof event.data?.fixtureOpenLink === 'string') {
                void fetch('/fixture-open-link?url=' + encodeURIComponent(event.data.fixtureOpenLink));
              }
            });</script>`,
        );
        return;
      }
      if (origin === maxSdkOrigin && url.pathname === "/js/max-web-app.js") {
        response.setHeader("content-type", "application/javascript");
        response.end(
          `window.WebApp = {
            initData: ${JSON.stringify(initData)},
            initDataUnsafe: ${JSON.stringify(startWithTask ? { start_param: "coordinator" } : {})},
            openLink(url) { window.parent.postMessage({ fixtureOpenLink: url }, '${maxWeb}'); }
          };`,
        );
        return;
      }
      if (origin === cityGo && url.origin === cityGo) {
        localNext(
          request,
          response,
          url,
          requests,
          discardSessionCookie,
          clientAddress,
        );
        return;
      }
      response.writeHead(404).end();
    },
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Expected a loopback server address");
  const mappings = [cityGo, maxWeb, otherParent, maxSdkOrigin].map(
    (origin) => `MAP ${new URL(origin).hostname} 127.0.0.1:${address.port}`,
  );
  return {
    requests,
    outboundLinks,
    browserArgs: [
      "--no-proxy-server",
      `--ignore-certificate-errors-spki-list=${pin}`,
      `--host-resolver-rules=${[...mappings, "MAP * ~NOTFOUND"].join(", ")}`,
    ],
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    nextLaunch() {
      initData = launchData(linked, startWithTask);
    },
  };
}

const test = base.extend<{
  linkedMaxAccount: boolean;
  startWithTask: boolean;
  discardSessionCookie: boolean;
  maxWebFixture: Awaited<ReturnType<typeof embeddedFixture>> & { page: Page };
}>({
  linkedMaxAccount: [true, { option: true }],
  startWithTask: [false, { option: true }],
  discardSessionCookie: [false, { option: true }],
  maxWebFixture: async (
    { linkedMaxAccount, startWithTask, discardSessionCookie },
    use,
    testInfo,
  ) => {
    const fixture = await embeddedFixture(
      linkedMaxAccount,
      startWithTask,
      discardSessionCookie,
      `198.18.${testInfo.workerIndex}.${++fixtureNetworkIndex}`,
    );
    try {
      const { launchOptions, viewport, isMobile, hasTouch, userAgent } =
        testInfo.project.use;
      const options = {
        ...launchOptions,
        args: [...(launchOptions?.args ?? []), ...fixture.browserArgs],
      };
      const device = { viewport, isMobile, hasTouch, userAgent };
      const browser = await chromium.launch(options);
      try {
        const context: BrowserContext = await browser.newContext(device);
        if (!discardSessionCookie) {
          // The real first-party cookie must stay outside the credentialless frame.
          await context.addCookies([
            {
              name: webSession,
              value: "synthetic-first-party-session-canary",
              url: cityGo,
              httpOnly: true,
              secure: true,
              sameSite: "None",
            },
          ]);
        }
        await use({ ...fixture, page: await context.newPage() });
      } finally {
        await browser.close();
      }
    } finally {
      await fixture.close();
    }
  },
});

const frame = (page: Page) =>
  page.frameLocator('iframe[title="CityGo fixture"]');

async function beginSignIn(page: Page, task = false) {
  const child = frame(page);
  if (task)
    await expect(
      child.getByRole("heading", { name: "Оценить переезд" }),
    ).toBeVisible();
  await child
    .getByRole("button", {
      name: task ? "Продолжить в CityGo" : "Войти в CityGo",
      exact: true,
    })
    .click();
}

async function signedIn(page: Page, task = false) {
  const child = frame(page);
  await beginSignIn(page, task);
  const signIn = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === signInPath &&
      response.request().method() === "POST",
  );
  await child
    .getByRole("button", { name: "Войти через MAX", exact: true })
    .click();
  const response = await signIn;
  expect(response.status()).toBe(200);
  const cookies = await response.headerValues("set-cookie");
  expect(cookies).toHaveLength(1);
  expect(cookies[0]).toMatch(/^__Host-citygo-max=[^;]+;/);
  for (const attribute of [
    "HttpOnly",
    "Secure",
    "SameSite=None",
    "Partitioned",
    "Path=/",
  ]) {
    expect(cookies[0]).toMatch(new RegExp(`(?:^|; )${attribute}(?:;|$)`, "i"));
  }
  if (task)
    await expect(
      child.getByRole("heading", { name: "Координатор переезда" }),
    ).toBeVisible();
  const profile = child
    .getByRole("navigation", { name: "Личный кабинет CityGo" })
    .getByRole("button", { name: "Профиль", exact: true });
  await profile.click();
  await expect(child.getByText(fixtureEmail, { exact: true })).toBeVisible();
}

test("the credentialless MAX web iframe signs in with a scoped cookie and reopens with a fresh launch", async ({
  maxWebFixture: fixture,
}) => {
  const { page } = fixture;
  await page.goto(`${maxWeb}/citygo-fixture`);
  const body = frame(page).locator("body");
  const cookieAccess = await body.evaluate(async () => {
    const browserDocument = document as Document & {
      hasUnpartitionedCookieAccess: () => Promise<boolean>;
    };
    return {
      credentialless: (window as Window & { credentialless: boolean })
        .credentialless,
      unpartitionedCookies:
        await browserDocument.hasUnpartitionedCookieAccess(),
    };
  });
  expect(cookieAccess).toEqual({
    credentialless: true,
    unpartitionedCookies: false,
  });
  expect(
    fixture.requests.find((request) => request.path === "/mini/max")
      ?.cookieNames,
  ).toEqual([]);
  expect(
    fixture.requests.filter((request) => request.path === signInPath),
  ).toHaveLength(0);
  await signedIn(page);
  const child = frame(page);
  const legal = child.getByRole("link", { name: "Правовые документы" });
  await expect(legal).toHaveAttribute("href", "/legal");
  await expect(legal).toHaveAttribute("target", "_blank");
  await child.getByRole("button", { name: "Чеки", exact: true }).click();
  await expect(child.getByText(/^Чеков пока нет\./)).toBeVisible();
  await child
    .getByRole("button", { name: "Вернуться в приложение", exact: true })
    .click();
  await expect(child.getByText(fixtureEmail, { exact: true })).toBeVisible();
  expect(
    fixture.requests.find((request) => request.path === signInPath),
  ).toMatchObject({ marker: "max-web", cookieNames: [] });
  expect(fixture.requests).toContainEqual({
    method: "GET",
    path: dashboardPath,
    marker: "max-web",
    cookieNames: [maxSession],
  });
  expect(
    (await page.context().cookies(cityGo)).filter(
      (cookie) => cookie.name === webSession,
    ),
  ).toHaveLength(1);

  fixture.nextLaunch();
  await page.reload();
  await expect(
    frame(page).getByRole("button", { name: "Войти в CityGo", exact: true }),
  ).toBeVisible();
  expect(
    fixture.requests.filter((request) => request.path === "/mini/max").at(-1)
      ?.cookieNames,
  ).toEqual([]);
  await signedIn(page);
  expect(
    fixture.requests.filter((request) => request.path === signInPath),
  ).toHaveLength(2);

  await child.getByRole("button", { name: "Выйти", exact: true }).click();
  const loggedOut = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/v1/auth/logout",
  );
  await child
    .getByRole("dialog", { name: "Выйти из аккаунта?" })
    .getByRole("button", { name: "Выйти", exact: true })
    .click();
  const logout = await loggedOut;
  expect(logout.status()).toBe(200);
  expect(await logout.headerValues("set-cookie")).toEqual([
    expect.stringMatching(/^__Host-citygo-max=;/),
  ]);
  expect(fixture.requests).toContainEqual({
    method: "POST",
    path: "/api/v1/auth/logout",
    marker: "max-web",
    cookieNames: [maxSession],
  });
  await expect(child.getByText(fixtureEmail, { exact: true })).toBeHidden();
  fixture.nextLaunch();
  const anotherWindow = await page.context().newPage();
  await anotherWindow.goto(`${maxWeb}/citygo-fixture`);
  await expect(
    frame(anotherWindow).getByRole("button", {
      name: "Войти в CityGo",
      exact: true,
    }),
  ).toBeVisible();
  expect(
    fixture.requests.filter((request) => request.path === "/mini/max").at(-1)
      ?.cookieNames,
  ).toEqual([]);
});

test.describe("unlinked account", () => {
  test.use({ linkedMaxAccount: false });
  test("the MAX iframe falls back to CityGo credentials", async ({
    maxWebFixture: fixture,
  }) => {
    const { page } = fixture;
    await page.goto(`${maxWeb}/citygo-fixture`);
    const child = frame(page);
    await child
      .getByRole("button", { name: "Войти в CityGo", exact: true })
      .click();
    const failed = page.waitForResponse(
      (response) => new URL(response.url()).pathname === signInPath,
    );
    await child
      .getByRole("button", { name: "Войти через MAX", exact: true })
      .click();
    expect((await failed).status()).toBe(401);
    await child
      .getByLabel("Логин или электронная почта", { exact: true })
      .fill(fixtureEmail);
    await child
      .getByLabel("Пароль", { exact: true })
      .fill("synthetic-max-iframe-password");
    await child.getByRole("button", { name: "Войти", exact: true }).click();
    await child.getByRole("button", { name: "Не сейчас", exact: true }).click();
    await expect(
      child.getByRole("navigation", { name: "Личный кабинет CityGo" }),
    ).toBeVisible();
    expect(fixture.requests).toContainEqual({
      method: "POST",
      path: "/api/v1/auth/login",
      marker: "max-web",
      cookieNames: [],
    });
    expect(fixture.requests).toContainEqual({
      method: "GET",
      path: dashboardPath,
      marker: "max-web",
      cookieNames: [maxSession],
    });
  });
});

test.describe("launch task", () => {
  test.use({ startWithTask: true });
  test("restores the selected relocation task after MAX sign-in", async ({
    maxWebFixture: { page },
  }) => {
    await page.goto(`${maxWeb}/citygo-fixture`);
    await signedIn(page, true);
  });
});

test.describe("session cookie discarded", () => {
  test.use({ startWithTask: true, discardSessionCookie: true });
  test("offers ordinary CityGo sign-in when the session cookie is absent after login", async ({
    maxWebFixture: fixture,
  }) => {
    const { page } = fixture;
    await page.goto(`${maxWeb}/citygo-fixture`);
    await beginSignIn(page, true);
    const child = frame(page);
    const signin = page.waitForResponse(
      (response) => new URL(response.url()).pathname === signInPath,
    );
    await child
      .getByRole("button", { name: "Войти через MAX", exact: true })
      .click();
    expect((await signin).status()).toBe(200);
    await expect(
      child.getByRole("navigation", { name: "Личный кабинет CityGo" }),
    ).toHaveCount(0);
    await child
      .getByRole("button", { name: "Открыть CityGo в браузере", exact: true })
      .click();
    await expect
      .poll(() => fixture.outboundLinks)
      .toEqual([`${cityGo}/landing/start?intent=register&task=coordinator`]);
    expect(
      fixture.requests.filter((request) => request.path === dashboardPath),
    ).not.toContainEqual({
      method: "GET",
      path: dashboardPath,
      marker: "max-web",
      cookieNames: [maxSession],
    });
  });
});

test("the browser refuses another frame ancestor and keeps ordinary CityGo unframeable", async ({
  maxWebFixture: { page },
}) => {
  for (const parent of [otherParent, `${maxWeb}?page=web`]) {
    const denied = page.waitForEvent("requestfailed", {
      predicate: (request) =>
        request.isNavigationRequest() &&
        new URL(request.url()).origin === cityGo,
    });
    await page.goto(parent);
    expect((await denied).failure()?.errorText).toBe(
      "net::ERR_BLOCKED_BY_RESPONSE",
    );
  }
});
