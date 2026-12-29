/**
 * @vitest-environment node
 */

/**
 * BetterAuth → Sentry bridge (#1856). Before this, endpoint exceptions
 * died inside better-call as 500 responses and schema errors
 * (`"no column"`…) took a message-only log branch — nothing ever
 * reached Sentry, which is why the pre-push sign-in 500s were silent.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const captureException = vi.hoisted(() => vi.fn());
const captureMessage = vi.hoisted(() => vi.fn());
vi.mock("@sentry/core", async () => await import("@sentry/nextjs"));
vi.mock("@sentry/nextjs", () => ({
  __esModule: true,
  captureException: (...a: unknown[]) => captureException(...a),
  captureMessage: (...a: unknown[]) => captureMessage(...a),
}));

const consoleError = vi.fn();
const consoleWarn = vi.fn();
const consoleLog = vi.fn();

import {
  reportAuthLogToSentry,
  __resetAuthLoggerThrottleForTests,
} from "../../lib/auth/auth-logger";

beforeEach(() => {
  vi.clearAllMocks();
  __resetAuthLoggerThrottleForTests();
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) =>
    consoleError(...a),
  );
  vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) =>
    consoleWarn(...a),
  );
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) =>
    consoleLog(...a),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("reportAuthLogToSentry (#1856)", () => {
  it("forwards an Error with its stack and keeps console output", () => {
    const err = new Error("column does not exist");

    reportAuthLogToSentry("error", "INTERNAL_SERVER_ERROR", err);

    expect(consoleError).toHaveBeenCalledWith(
      "[Better Auth]: INTERNAL_SERVER_ERROR",
      err,
    );
    expect(captureException).toHaveBeenCalledWith(
      err,
      expect.objectContaining({ tags: { subsystem: "auth" } }),
    );
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it("reports an error logged with no message, without the claims it carries", () => {
    const err = Object.assign(new Error('unexpected "aud" claim value'), {
      payload: { email: "asha@acme.test" },
    });

    reportAuthLogToSentry("error", err);

    const [line, logged] = consoleError.mock.calls[0];
    expect(line).toBe('[Better Auth]: unexpected "aud" claim value');
    const [reported] = captureException.mock.calls[0];
    for (const copy of [logged, reported]) {
      expect(copy).toMatchObject({ message: err.message, stack: err.stack });
      expect(copy).not.toHaveProperty("payload");
    }
  });

  it("captures the message string when no Error object rides along (the schema-error branch)", () => {
    reportAuthLogToSentry("error", "column deviceLabel does not exist");

    expect(captureException).not.toHaveBeenCalled();
    expect(captureMessage).toHaveBeenCalledWith(
      "[better-auth] column deviceLabel does not exist",
      expect.objectContaining({
        tags: { subsystem: "auth" },
        level: "error",
      }),
    );
  });

  it("never sends warn/debug/info to Sentry, only to console", () => {
    reportAuthLogToSentry("warn", "low-entropy secret");
    reportAuthLogToSentry("info", "boot");
    reportAuthLogToSentry("debug", "detail");

    expect(captureException).not.toHaveBeenCalled();
    expect(captureMessage).not.toHaveBeenCalled();
    expect(consoleWarn).toHaveBeenCalledTimes(1);
    expect(consoleLog).toHaveBeenCalledTimes(2);
  });

  // --- review follow-up (#1876). better-auth@1.6.5 logs these at
  // `error` even though they are authentication OUTCOMES. Forwarding them
  // turned every mistyped password into a billed, paging Sentry event on
  // an unauthenticated surface, against a 5,000-error monthly quota.

  it.each([
    ["State not found", undefined, undefined],
    ["Invalid password", undefined, undefined],
    [
      "User not found",
      { email: "victim@example.com" },
      { email: "[REDACTED_EMAIL]" },
    ],
    [
      "Credential account not found",
      { email: "victim@example.com" },
      { email: "[REDACTED_EMAIL]" },
    ],
    [
      "Password not found",
      { email: "victim@example.com" },
      { email: "[REDACTED_EMAIL]" },
    ],
    ["Failed to create session", undefined, undefined],
  ])(
    "does not send an auth outcome to Sentry and scrubs email in console logs (%s)",
    (message, inputArgs, expectedLoggedArgs) => {
      reportAuthLogToSentry(
        "error",
        message,
        ...(inputArgs ? [inputArgs] : []),
      );

      expect(captureException).not.toHaveBeenCalled();
      expect(captureMessage).not.toHaveBeenCalled();
      // #1876 §1 — console.error keeps the diagnostic event for operators,
      // with submitted email addresses scrubbed so PII never lands in logs.
      expect(consoleError).toHaveBeenCalledWith(
        `[Better Auth]: ${message}`,
        ...(expectedLoggedArgs ? [expectedLoggedArgs] : []),
      );
      expect(JSON.stringify(consoleError.mock.calls)).not.toContain(
        "victim@example.com",
      );
    },
  );

  it("keeps an untrusted-origin refusal to the console", () => {
    const message = "Invalid origin: https://abc123--familiarise.netlify.app";

    reportAuthLogToSentry("error", message);

    expect(captureMessage).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith(`[Better Auth]: ${message}`);
  });

  it.each([
    "Invalid origin configuration for trustedOrigins",
    "Invalid originValidator option",
    "Failed to read the request: Invalid origin: https://a.example",
  ])("still sends a near miss (%s)", (message) => {
    reportAuthLogToSentry("error", message);

    expect(captureMessage).toHaveBeenCalledTimes(1);
  });

  it("never sends the submitted email to Sentry or console", () => {
    reportAuthLogToSentry("error", "User not found", {
      email: "victim@example.com",
    });

    for (const call of [
      ...captureMessage.mock.calls,
      ...captureException.mock.calls,
      ...consoleError.mock.calls,
    ]) {
      expect(JSON.stringify(call)).not.toContain("victim@example.com");
    }
  });

  it("trickles the message-shaped branch instead of firing per request", () => {
    // The schema-error branch fires once per affected request. During a
    // bad push that is one event per sign-in attempt, which is the exact
    // repetition class the quota guard exists for.
    reportAuthLogToSentry("error", "column deviceLabel does not exist");
    reportAuthLogToSentry("error", "column deviceLabel does not exist");
    reportAuthLogToSentry("error", "column deviceLabel does not exist");

    expect(captureMessage).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledTimes(3);
  });

  it("throttles per distinct message, so one class cannot mask another", () => {
    reportAuthLogToSentry("error", "column deviceLabel does not exist");
    reportAuthLogToSentry("error", "column lastSeenAt does not exist");

    expect(captureMessage).toHaveBeenCalledTimes(2);
  });

  it("caps the throttle map without letting a full cycle through again", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    for (let i = 0; i < 100; i++) {
      reportAuthLogToSentry("error", `column c${i} does not exist`);
    }
    expect(captureMessage).toHaveBeenCalledTimes(100);

    // Full and nothing expired: new keys are skipped, old ones stay throttled.
    reportAuthLogToSentry("error", "column c100 does not exist");
    reportAuthLogToSentry("error", "column c0 does not exist");
    expect(captureMessage).toHaveBeenCalledTimes(100);

    // Once the window passes, expired keys make room again.
    now.mockReturnValue(1_000_000 + 5 * 60 * 1000);
    reportAuthLogToSentry("error", "column c100 does not exist");
    expect(captureMessage).toHaveBeenCalledTimes(101);
  });

  it("still forwards a real Error whose message reads like an auth outcome", () => {
    // The denylist matches the MESSAGE, never the error's text. A thrown
    // exception is a fault whatever it says.
    const err = new Error("Invalid password");

    reportAuthLogToSentry("error", "INTERNAL_SERVER_ERROR", err);

    expect(captureException).toHaveBeenCalledWith(
      err,
      expect.objectContaining({ tags: { subsystem: "auth" } }),
    );
  });
});
