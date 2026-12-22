/**
 * @jest-environment node
 */

// Invariant: framework control flow and visitor or bot noise never opens a Sentry
// issue; a near miss, and an error our own code reports, still reaches transport.

import type { ErrorEvent } from "@sentry/nextjs";

const sent: ErrorEvent[] = [];
let initOptions: Record<string, unknown> = {};

jest.mock("@sentry/nextjs", () => {
  const actual = jest.requireActual("@sentry/nextjs");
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
            return Promise.resolve({ status: "success" });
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

async function capture(error: Error, tags?: Record<string, string>) {
  Sentry.captureException(error, { tags });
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
  new TypeError(formless),
])("drops the deploy-skew or bot error %p", async (error) => {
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
])("still sends %p", async (error) => {
  expect(await capture(error)).toEqual([error.message]);
});

it("still sends the form error when our own code reports it", async () => {
  expect(
    await capture(new TypeError(formless), { subsystem: "payments" }),
  ).toEqual([formless]);
});

describe("a browser's dropped request", () => {
  const thrown = (value: string, type = "TypeError") => ({
    exception: { values: [{ type, value }] },
  });
  const host = "familiarise.test";

  it.each(["Failed to fetch", `Failed to fetch (${host})`])(
    "is noise when uncaught: %s",
    (value) => {
      expect(isUnreportedRequestNoise(thrown(value), host)).toBe(true);
    },
  );

  it.each([
    [
      "another host, which a blocked vendor also looks like",
      thrown("Failed to fetch (api.vendor.test)"),
    ],
    ["a longer message", thrown("Failed to fetch meeting recording info")],
    ["a plain Error", thrown("Failed to fetch", "Error")],
    [
      "one our code reports",
      { ...thrown("Failed to fetch"), tags: { subsystem: "client" } },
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
