/** @vitest-environment node */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { dispatchBackgroundJob } from "../../lib/cron/dispatch-background";
import { withRunContext } from "../../lib/cron/run-context";

const originalEnv = process.env;
const originalFetch = global.fetch;
beforeEach(() => {
  process.env = {
    ...originalEnv,
    CRON_SECRET: "dispatch-test",
    CRON_TICK_BASE_URL: "https://app.test",
    NEXT_PUBLIC_SENTRY_ENVIRONMENT: "production",
  };
});
afterEach(() => {
  process.env = originalEnv;
  global.fetch = originalFetch;
});

it("accepts only background queue admission and passes the bearer without following redirects", async () => {
  const fetchMock = vi
    .fn<(...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>>()
    .mockResolvedValue(new Response(null, { status: 202 }));
  global.fetch = fetchMock;
  await expect(dispatchBackgroundJob("transfer-recordings")).resolves.toEqual({
    accepted: true,
    job: "transfer-recordings",
  });
  expect(fetchMock).toHaveBeenCalledWith(
    new URL(
      "https://app.test/.netlify/functions/recording-transfer-background",
    ),
    expect.objectContaining({
      method: "POST",
      redirect: "error",
      headers: { authorization: "Bearer dispatch-test" },
      signal: expect.any(AbortSignal),
    }),
  );
});

it("names the admin who dispatched it, so the worker's row is not recorded as cron", async () => {
  const fetchMock = vi
    .fn<(...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>>()
    .mockResolvedValue(new Response(null, { status: 202 }));
  global.fetch = fetchMock;
  await withRunContext(
    {
      trigger: "ADMIN",
      triggeredByUserId: "0193b2c4-5d6e-7f80-9a1b-2c3d4e5f6a7b",
    },
    () => dispatchBackgroundJob("transfer-recordings"),
  );
  expect(fetchMock.mock.calls[0][1]?.headers).toEqual({
    authorization: "Bearer dispatch-test",
    "x-run-trigger": "ADMIN",
    "x-run-trigger-user": "0193b2c4-5d6e-7f80-9a1b-2c3d4e5f6a7b",
  });
});

it("does not dispatch with only the removed VERCEL_CRON_SECRET configured", async () => {
  delete process.env.CRON_SECRET;
  process.env.VERCEL_CRON_SECRET = "legacy-secret";
  const fetchMock = vi.fn();
  global.fetch = fetchMock;
  await expect(dispatchBackgroundJob("transfer-recordings")).rejects.toThrow(
    "authentication is unconfigured",
  );
  expect(fetchMock).not.toHaveBeenCalled();
});

it.each([200, 301, 401, 404, 500, 503])(
  "rejects HTTP %s instead of claiming a copy completed",
  async (status) => {
    global.fetch = vi
      .fn<(...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>>()
      .mockResolvedValue(new Response(null, { status }));
    await expect(dispatchBackgroundJob("transfer-recordings")).rejects.toThrow(
      `HTTP ${status}`,
    );
  },
);

it.each(["http://app.test", "https://user:pass@app.test", "invalid"])(
  "rejects invalid configured origin %s before sending a bearer",
  async (origin) => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock;
    process.env.CRON_TICK_BASE_URL = origin;
    await expect(
      dispatchBackgroundJob("transfer-recordings"),
    ).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

it("refuses off production with the typed code and never calls the worker", async () => {
  process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT = "preview";
  const fetchMock =
    vi.fn<(...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>>();
  global.fetch = fetchMock;
  await expect(dispatchBackgroundJob("stream-sync")).rejects.toMatchObject({
    code: "BACKGROUND_DISPATCH_PRODUCTION_ONLY",
    httpStatus: 409,
  });
  expect(fetchMock).not.toHaveBeenCalled();
});
