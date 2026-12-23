/**
 * @vitest-environment node
 *
 * The class-reliability flag is the latest `class-reliability:` SystemEvent; its
 * context is parsed, never cast, so only `{ cleared: true }` reads as an ops
 * clear and any malformed context reads as a flag still applied.
 */
import { describe, expect, it } from "vitest";
import { isReliabilityClear } from "@/lib/booking/reliability-flag";

describe("isReliabilityClear", () => {
  it("reads an ops clear", () => {
    expect(isReliabilityClear({ cleared: true, opsActionId: "ops-1" })).toBe(
      true,
    );
  });

  it.each([
    ["an applied flag", { applied: true }],
    ["a string flag", { cleared: "true" }],
    ["an array", [true]],
    ["null", null],
    ["a bare value", "cleared"],
  ])("refuses %s as a clear", (_label, context) => {
    expect(isReliabilityClear(context)).toBe(false);
  });
});
