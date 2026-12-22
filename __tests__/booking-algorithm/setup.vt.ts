/**
 * Setup file for booking-algorithm tests.
 * Polyfills TextEncoder/TextDecoder needed by Prisma client in jsdom.
 */

import { vi } from "vitest";
import { TextEncoder, TextDecoder } from "util";

if (typeof global.TextEncoder === "undefined") {
  Object.assign(global, { TextEncoder });
}
if (typeof global.TextDecoder === "undefined") {
  Object.assign(global, { TextDecoder });
}

// PR 2c — the allocator imports lib/novu (allocation-time
// notification). @novu/node pulls undici's Request at import time, which the
// Jest environment lacks; every suite that loads the allocator would fail to
// even parse. The notification itself is fire-and-forget and asserted via
// these mocks where relevant.
vi.mock("../../lib/novu", () => ({
  __esModule: true,
  // #1697 item 5 — staged in the allocation tx; the result arrays must be
  // iterable so the stage helper can collect `.staged` rows.
  notifyAppointmentBooked: vi.fn().mockResolvedValue([]),
  notifyAppointmentPartiallyScheduled: vi.fn().mockResolvedValue([]),
  notifySubscriptionStarted: vi
    .fn()
    .mockResolvedValue({ staged: "started-bell" }),
  attemptTrigger: vi.fn(),
  notifyAppointmentCancelled: vi.fn(),
  notifyAppointmentRescheduled: vi.fn(),
  notifyAppointmentCompleted: vi.fn(),
  notifyAppointmentReminder: vi.fn(),
  notifyPaymentSuccess: vi.fn(),
  notifyPaymentFailed: vi.fn(),
  notifyNewBookingRequest: vi.fn(),
}));

// #1697 item 5 — the allocator attempts its staged notices through
// `scheduleAfter`, whose `next/server` import needs a Request global the jsdom
// suites lack. The fallback shape is the same floating promise it degrades to.
vi.mock("../../lib/api/after-safe", () => ({
  __esModule: true,
  scheduleAfter: (task: () => Promise<unknown> | unknown) => {
    void Promise.resolve()
      .then(task)
      .catch(() => undefined);
  },
}));
