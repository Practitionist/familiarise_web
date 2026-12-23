/**
 * @vitest-environment node
 */

// Invariant: framework control flow and visitor or bot noise never opens a Sentry
// issue; a near miss, and an error our own code captures, still reaches transport.

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ErrorEvent } from "@sentry/nextjs";
import { Module } from "node:module";

const sent: ErrorEvent[] = vi.hoisted(() => []);
let initOptions: Record<string, unknown> = vi.hoisted(() => ({}));

vi.mock("@sentry/nextjs", async () => {
  const actual =
    await vi.importActual<typeof import("@sentry/nextjs")>("@sentry/nextjs");
  return {
    ...actual,
    init: (options: Record<string, unknown>) =>
      actual.init({
        ...(initOptions = options),
        transport: () => ({
          send: (envelope: unknown) => {
            const items = (envelope as unknown[])[1];
            if (Array.isArray(items)) {
              for (const item of items) {
                if (Array.isArray(item) && item[1])
                  sent.push(item[1] as ErrorEvent);
              }
            }
            return Promise.resolve({});
          },
          flush: () => Promise.resolve(true),
        }),
      }),
  };
});

import * as Sentry from "@sentry/nextjs";
import { isUnreportedRequestNoise } from "../../lib/observability/request-noise";
import { initSentry, resetSentryBudgetState } from "../../sentry.shared.config";
import { SYNTHETIC_DSN } from "../fixtures/sentry-fake-transport";

beforeAll(() => {
  // OpenTelemetry's require hook reads and replaces `Module.prototype.require`, which Vitest's VM
  // defines as a getter that throws off the prototype. The hook is left unused, as under Jest.
  const own = Object.getOwnPropertyDescriptor(Module.prototype, "require");
  Object.defineProperty(Module.prototype, "require", {
    configurable: true,
    get(this: object) {
      return this === Module.prototype ? undefined : own?.get?.call(this);
    },
    set() {},
  });
  process.env.NEXT_PUBLIC_SENTRY_DSN = SYNTHETIC_DSN;
  process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT = "test";
  initSentry();
});

beforeEach(() => {
  sent.length = 0;
  resetSentryBudgetState();
});

const messages = () =>
  sent.flatMap((e) => (e.exception?.values ?? []).map((v) => v.value));

it("drops the malformed router-state header error", async () => {
  Sentry.captureException(
    new Error("The router state header was sent but could not be parsed."),
  );
  await Sentry.flush(2000);
  expect(messages()).toEqual([]);
});

it("still sends an unrelated error", async () => {
  Sentry.captureException(new Error("router state is fine, this is a bug"));
  await Sentry.flush(2000);
  expect(messages()).toEqual(["router state is fine, this is a bug"]);
});

const formless =
  'Content-Type was not one of "multipart/form-data" or "application/x-www-form-urlencoded".';

async function capture(error: Error) {
  Sentry.captureException(error);
  await Sentry.flush(2000);
  return messages();
}

/** What `instrumentation.ts` does with an error Next could not handle. */
async function uncaughtInRequest(error: Error) {
  Sentry.captureRequestError(
    error,
    { path: "/explore", method: "POST", headers: {} },
    { routerKind: "App Router", routePath: "/explore", routeType: "action" },
  );
  await Sentry.flush(2000);
  return messages();
}

it.each([
  new Error(
    "Failed to find Server Action. This request might be from an older or newer deployment.\nRead more: https://nextjs.org/docs",
  ),
  new Error(
    'Failed to find Server Action "40ab". This request might be from an older or newer deployment.',
  ),
  Object.assign(
    new Error('Server Action "40ab" was not found on the server. '),
    {
      name: "UnrecognizedActionError",
    },
  ),
])("drops the deploy-skew error %j", async (error) => {
  expect(await capture(error)).toEqual([]);
});

it.each([
  // Next's refusal of an origin that does not match the host: a proxy fault too.
  new Error("Invalid Server Actions request."),
  new Error("Failed to find Server Action manifest"),
  new Error('Server Action "40ab" was not found on the server. '),
  new Error(formless),
  new TypeError(`${formless} Upload refused.`),
  // Server side, a fetch that failed is ours to know about.
  new TypeError("Failed to fetch"),
])("still sends %j", async (error) => {
  expect(await capture(error)).toEqual([error.message]);
});

it("drops a form-less POST that Next could not handle", async () => {
  expect(await uncaughtInRequest(new TypeError(formless))).toEqual([]);
});

it("still sends another TypeError that Next could not handle", async () => {
  const error = new TypeError("form.get is not a function");

  expect(await uncaughtInRequest(error)).toEqual([error.message]);
});

it("still sends the form-less refusal when our own code captures it", async () => {
  expect(await capture(new TypeError(formless))).toEqual([formless]);
});

describe("a browser's dropped request", () => {
  const onerror = "auto.browser.global_handlers.onerror";
  const rejection = "auto.browser.global_handlers.onunhandledrejection";
  const thrown = (
    value: string,
    { type = "TypeError", handler = rejection, handled = false } = {},
  ) => ({
    exception: {
      values: [{ type, value, mechanism: { type: handler, handled } }],
    },
  });
  const host = "familiarise.test";

  it.each([
    thrown("Failed to fetch"),
    thrown(`Failed to fetch (${host})`),
    thrown("Failed to fetch", { handler: onerror }),
  ])("is noise when a global handler caught it: %j", (event) => {
    expect(isUnreportedRequestNoise(event, host)).toBe(true);
  });

  it.each([
    [
      "another host, which a blocked vendor also looks like",
      thrown("Failed to fetch (api.vendor.test)"),
    ],
    ["a longer message", thrown("Failed to fetch meeting recording info")],
    ["a plain Error", thrown("Failed to fetch", { type: "Error" })],
    [
      "one our code captured",
      thrown("Failed to fetch", { handler: "generic", handled: true }),
    ],
    [
      "one another integration caught",
      thrown("Failed to fetch", {
        handler: "auto.browser.apierrors.setTimeout",
      }),
    ],
    [
      "one with no mechanism",
      {
        exception: {
          values: [{ type: "TypeError", value: "Failed to fetch" }],
        },
      },
    ],
  ])("is kept: %s", (_name, event) => {
    expect(isUnreportedRequestNoise(event, host)).toBe(false);
  });
});

it.each([
  ["development", false],
  ["preview", true],
  ["production", true],
])("a build labelled %s has Sentry enabled: %s", (label, enabled) => {
  process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT = label;
  initSentry();

  expect(initOptions.enabled).toBe(enabled);
});
