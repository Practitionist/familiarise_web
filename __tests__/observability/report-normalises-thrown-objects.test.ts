/**
 * FAMILIARISE_WEB-36 — `reportSentryError` turned a thrown plain object (the
 * Razorpay SDK's `{ statusCode, error: { code, description } }`) into
 * `Error: [object Object]`. It should instead surface the object's own
 * description/message/code, alongside the statusCode.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const captureException = vi.hoisted(() => vi.fn());
vi.mock("@sentry/core", () => ({
  captureException: (...args: unknown[]) => captureException(...args),
  captureMessage: vi.fn(),
}));

import {
  errorMessageOf,
  reportSentryError,
} from "../../lib/observability/report";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("reportSentryError normalises a thrown value before capture", () => {
  it("falls back to a nested error.message when the provider sends no description", () => {
    reportSentryError(
      { error: { message: "Gateway timed out" } },
      { subsystem: "payments", op: "x" },
    );
    const captured = captureException.mock.calls[0]?.[0] as Error;
    expect(captured.message).toContain("Gateway timed out");
    expect(captured.message).not.toContain("{");
  });

  it("reports a thrown Razorpay-shaped object by its description, not [object Object]", () => {
    reportSentryError(
      {
        statusCode: 400,
        error: {
          code: "BAD_REQUEST_ERROR",
          description: "The id provided does not exist",
        },
      },
      { subsystem: "payments", op: "x" },
    );

    expect(captureException).toHaveBeenCalledTimes(1);
    const captured = captureException.mock.calls[0]?.[0] as Error;
    expect(captured).toBeInstanceOf(Error);
    expect(captured.message).toContain("The id provided does not exist");
    expect(captured.message).toContain("400");
  });

  it("captures a thrown string verbatim", () => {
    reportSentryError("connection terminated", { subsystem: "payments" });

    const captured = captureException.mock.calls[0]?.[0] as Error;
    expect(captured).toBeInstanceOf(Error);
    expect(captured.message).toBe("connection terminated");
  });

  it("passes an Error instance through unchanged", () => {
    const original = new Error("already an error");

    reportSentryError(original, { subsystem: "payments" });

    const captured = captureException.mock.calls[0]?.[0] as Error;
    expect(captured).toBe(original);
  });
});

describe("pool exhaustion and Postgres SQLSTATE tags (#1696, #1092)", () => {
  it("stamps pool_exhaustion on P2024 and on the interactive-transaction timeout text", () => {
    reportSentryError(
      Object.assign(new Error("Timed out fetching a new connection"), {
        code: "P2024",
      }),
      { subsystem: "bookings" },
    );
    reportSentryError(
      new Error("Unable to start a transaction in the given time."),
      { subsystem: "bookings" },
    );
    reportSentryError(new Error("slot taken"), { subsystem: "bookings" });

    const tagsOf = (i: number) =>
      (captureException.mock.calls[i]?.[1] as { tags: Record<string, string> })
        .tags;
    expect(tagsOf(0).pool_exhaustion).toBe("true");
    expect(tagsOf(1).pool_exhaustion).toBe("true");
    expect(tagsOf(2).pool_exhaustion).toBeUndefined();
  });

  it("stamps pg_code and pg_constraint on exclusion (23P01), unique (23505), and serialization (40001) errors", () => {
    reportSentryError(
      new Error(
        'Raw query failed. Code: `23P01`. Message: `conflicting key value violates exclusion constraint "occurrence_no_confirmed_overlap"`',
      ),
      { subsystem: "bookings", op: "confirm" },
    );
    reportSentryError(
      Object.assign(new Error("Unique constraint failed"), { code: "P2002" }),
      { subsystem: "payments", op: "capture" },
    );
    reportSentryError(
      Object.assign(
        new Error("could not serialize access due to concurrent update"),
        {
          code: "P2034",
        },
      ),
      { subsystem: "ledger", op: "transfer" },
    );

    const tagsOf = (i: number) =>
      (captureException.mock.calls[i]?.[1] as { tags: Record<string, string> })
        .tags;
    expect(tagsOf(0)).toMatchObject({
      pg_code: "23P01",
      pg_constraint: "occurrence_no_confirmed_overlap",
    });
    expect(tagsOf(1)).toMatchObject({
      pg_code: "23505",
    });
    expect(tagsOf(2)).toMatchObject({
      pg_code: "40001",
    });
  });

  it("stamps pg_code on deadlock (40P01), lock timeout (55P03), statement timeout (57014), and transition tags on IllegalTransitionError", () => {
    captureException.mockReturnValue("evt_deadlock_1");
    const eventId = reportSentryError(
      new Error("deadlock detected (SQLSTATE 40P01)"),
      { subsystem: "checkout", op: "serializable-exhausted" },
    );
    expect(eventId).toBe("evt_deadlock_1");

    reportSentryError(
      new Error("canceling statement due to lock timeout (55P03)"),
      { subsystem: "bookings", op: "lock" },
    );
    reportSentryError(
      new Error("canceling statement due to statement timeout (57014)"),
      { subsystem: "bookings", op: "query" },
    );
    reportSentryError(
      Object.assign(
        new Error(
          "Illegal RequestStatus transition on req_1: APPROVED -> PENDING",
        ),
        {
          name: "IllegalTransitionError",
          entity: "RequestStatus",
          entityId: "req_1",
          from: "APPROVED",
          to: "PENDING",
        },
      ),
      { subsystem: "booking", op: "transition" },
    );

    const tagsOf = (i: number) =>
      (captureException.mock.calls[i]?.[1] as { tags: Record<string, string> })
        .tags;
    expect(tagsOf(0)).toMatchObject({ pg_code: "40P01" });
    expect(tagsOf(1)).toMatchObject({ pg_code: "55P03" });
    expect(tagsOf(2)).toMatchObject({ pg_code: "57014" });
    expect(tagsOf(3)).toMatchObject({
      transition_entity: "RequestStatus",
      transition_from: "APPROVED",
      transition_to: "PENDING",
    });
  });
});

describe("errorMessageOf (the text stored in WebhookEvent.error)", () => {
  it("never yields [object Object] for a thrown Razorpay-shaped object", () => {
    const text = errorMessageOf({
      statusCode: 400,
      error: { code: "BAD_REQUEST_ERROR", description: "Order not found" },
    });
    expect(text).toBe("Order not found (statusCode: 400)");
  });

  it("serialises an object with no known message field", () => {
    expect(errorMessageOf({ foo: 1 })).toBe('{"foo":1}');
  });

  it("passes an Error message and a string through", () => {
    expect(errorMessageOf(new Error("boom"))).toBe("boom");
    expect(errorMessageOf("plain")).toBe("plain");
  });
});
