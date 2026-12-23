/**
 * A published consultation whose session is longer than every open window is
 * saved with a warning, never refused; the editor's save toast shows it.
 */
import { describe, expect, it, vi } from "vitest";
vi.mock(
  "@/utils/contentValidation",
  async () =>
    await vi.importActual<
      typeof import("../fixtures/content-validation-stub.vt")
    >("../fixtures/content-validation-stub.vt"),
);

import { sessionLongerThanWindowsWarning } from "@/lib/booking/feasibility";
import { OFFERING_ADAPTERS } from "@/components/offerings/editor/adapters";
import { feasibilityWarningsOf } from "@/components/offerings/editor/feasibility-feedback";

describe("sessionLongerThanWindowsWarning", () => {
  it("warns for a 2-hour session against 60-minute windows", () => {
    expect(sessionLongerThanWindowsWarning(120, 60)?.message).toBe(
      "Learners can't book this yet: each session is 2 hours, but your longest open window in the next 4 weeks is 60 minutes. Add a window of at least 2 hours on your Availability page.",
    );
  });

  it("does not warn when a window holds the whole session", () => {
    expect(sessionLongerThanWindowsWarning(120, 120)).toBeNull();
  });

  it("says so when no hours are open at all", () => {
    expect(sessionLongerThanWindowsWarning(90, 0)?.message).toBe(
      "Learners can't book this yet: each session is 90 minutes, but you have no open hours in the next 4 weeks. Add a window of at least 90 minutes on your Availability page.",
    );
  });
});

it("the consultation save hands the route's warnings to the editor toast", async () => {
  const message = "Learners can't book this yet.";
  globalThis.fetch = vi.fn(async function () {
    return {
      ok: true,
      status: 201,
      headers: new Headers({ "Content-Type": "application/json" }),
      json: async () => ({
        data: { id: "plan-1", title: "Career strategy" },
        feasibilityWarnings: [{ code: "SESSION_LONGER_THAN_WINDOWS", message }],
      }),
    };
  }) as unknown as typeof fetch;

  const saved = await OFFERING_ADAPTERS.consultation.save(
    { title: "Career strategy", durationInHours: 2, status: "PUBLISHED" },
    "cp-1",
  );

  expect(feasibilityWarningsOf(saved)).toEqual([message]);
});
