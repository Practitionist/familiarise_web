/**
 * In a browser, a dropped request the SDK's own handler caught is noise; the same
 * error captured by our code, tagged or not, reaches Sentry.
 */
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
// Vitest resolves the server build in every environment; this file runs the browser SDK.
vi.mock(
  "@sentry/nextjs",
  async () =>
    await vi.importActual(
      "../../node_modules/@sentry/nextjs/build/cjs/index.client.js",
    ),
);
import * as Sentry from "@sentry/nextjs";

import { initSentry, resetSentryBudgetState } from "../../sentry.shared.config";
import {
  SYNTHETIC_DSN,
  scriptedStatusTransport,
  type ScriptedDelivery,
} from "../fixtures/sentry-fake-transport";

const sent: ScriptedDelivery[] = [];
const messages = () =>
  sent.map((d) => d.event.exception?.values?.at(-1)?.value);

beforeAll(() => {
  // jsdom has no performance entries, which the browser SDK's web vitals read.
  globalThis.performance.getEntriesByType = () => [];
  initSentry({
    dsn: SYNTHETIC_DSN,
    enabled: true,
    tracesSampleRate: 0,
    transport: scriptedStatusTransport([], sent),
  });
});

beforeEach(() => {
  sent.length = 0;
  resetSentryBudgetState();
});

const rejectUnhandled = (reason: Error) =>
  window.onunhandledrejection?.call(window, {
    reason,
  } as PromiseRejectionEvent);

it("drops an uncaught Failed to fetch and keeps any other uncaught TypeError", async () => {
  rejectUnhandled(new TypeError("Failed to fetch"));
  rejectUnhandled(new TypeError("slot is not a function"));
  await Sentry.flush(2000);

  expect(messages()).toEqual(["slot is not a function"]);
});

it("sends an explicit, untagged capture of Failed to fetch", async () => {
  Sentry.captureException(new TypeError("Failed to fetch"));
  await Sentry.flush(2000);

  expect(messages()).toEqual(["Failed to fetch"]);
});
