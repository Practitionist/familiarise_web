/**
 * @vitest-environment node
 *
 * A needs-human item reads its payment, occurrence and unit price out of the
 * SystemEvent context through a parse: a field of the wrong type is null,
 * never a cast value.
 */
import { describe, expect, it, vi } from "vitest";
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

import { needsHumanEventFields } from "@/lib/backoffice/needs-human";

describe("needsHumanEventFields", () => {
  it("reads the ids and a whole-paise unit price", () => {
    expect(
      needsHumanEventFields({
        paymentId: "pay-1",
        occurrenceId: "occ-1",
        unitPaise: 250000,
        extra: { nested: true },
      }),
    ).toEqual({ paymentId: "pay-1", occurrenceId: "occ-1", unitPaise: 250000 });
  });

  it.each([
    ["a string unit price", { paymentId: "pay-1", unitPaise: "250000" }],
    ["a fractional unit price", { paymentId: "pay-1", unitPaise: 2500.5 }],
  ])("drops %s", (_label, context) => {
    expect(needsHumanEventFields(context)).toEqual({
      paymentId: "pay-1",
      occurrenceId: null,
      unitPaise: null,
    });
  });

  // Each row carries its printed form, so an array row reaches the test whole.
  it.each([
    ["null", null],
    ["[1, 2]", [1, 2]],
    ['"context"', "context"],
    ['{"paymentId": 7}', { paymentId: 7 }],
  ])("reads %s as carrying nothing", (_printed, context) => {
    expect(needsHumanEventFields(context)).toEqual({
      paymentId: null,
      occurrenceId: null,
      unitPaise: null,
    });
  });
});
