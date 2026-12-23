/**
 * @vitest-environment node
 */

/**
 * A route that fails in a way nobody recognised reports the fault to Sentry
 * once, and the reference it shows the user is that event's id, so an
 * operator can find it.
 */

import { beforeEach, expect, it, vi } from "vitest";
let nextEventId = vi.hoisted(() => 0);
const captureException = vi.hoisted(() =>
  vi.fn((_error: unknown, _context?: unknown) => {
    nextEventId += 1;
    return `${String(nextEventId).padStart(8, "0")}${"f".repeat(24)}`;
  }),
);
vi.mock("@sentry/nextjs", () => ({
  captureException: (error: unknown, context?: unknown) =>
    captureException(error, context),
  captureMessage: vi.fn(),
  getCurrentScope: () => ({ setTag: vi.fn(), setUser: vi.fn() }),
  setUser: vi.fn(),
  startSpan: (_opts: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@sentry/core", async () => await import("@sentry/nextjs"));

const failingRead = vi.hoisted(() =>
  vi.fn(async () => {
    throw new Error(
      "Invalid `prisma.expertProfile.findMany()` invocation: boom",
    );
  }),
);
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: new Proxy(
    {},
    {
      get: () => new Proxy({}, { get: () => failingRead }),
    },
  ),
}));

// The default page read is cached; pass through so the request reaches Prisma.
vi.mock("next/cache", () => ({
  unstable_cache: <T extends (...args: never[]) => unknown>(fn: T) => fn,
}));

import { NextRequest } from "next/server";
import { GET } from "@/app/api/user/consultants/route";

beforeEach(() => {
  captureException.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

it("captures an unrecognised failure once and shows that event's id as the reference", async () => {
  const res = await GET(
    new NextRequest("http://localhost/api/user/consultants?page=1&limit=12"),
  );
  const body = await res.json();

  expect(res.status).toBe(500);
  expect(captureException).toHaveBeenCalledTimes(1);
  const eventId = captureException.mock.results[0].value as string;
  expect(body.errorId).toBe(eventId);
  expect(body.error).toBe(
    `Something went wrong. Please try again. Reference: ${eventId.slice(0, 8)}.`,
  );
  expect(JSON.stringify(body)).not.toMatch(/prisma/i);
  // The failure is the route's own Prisma read, not a harness error before it.
  expect(failingRead).toHaveBeenCalled();
  expect(captureException.mock.calls[0][0]).toMatchObject({
    message: expect.stringContaining("prisma.expertProfile.findMany"),
  });
});
