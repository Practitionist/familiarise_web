/**
 * The organiser's removal toast names why a person sizes the refund: an
 * earlier refund that records no purpose, or credits that cannot be returned
 * for part of a class. A credit seat's line never mentions an earlier refund.
 */
import { removalResultDescription } from "@/lib/events/removal-result";
import { SeatSupportReasonSchema } from "@/schemas/seat-leave";

describe("the removal toast when support decides", () => {
  it("a credit seat is told about credits, not an earlier refund", () => {
    const line = removalResultDescription({
      removed: true,
      refund: null,
      supportReason: "PARTIAL_CREDIT",
    });
    expect(line).not.toMatch(/earlier refund/i);
    expect(line).toMatch(/paid with credits/);
  });

  it("an unrecorded refund is named as such", () => {
    expect(
      removalResultDescription({
        removed: true,
        refund: null,
        supportReason: "UNRECORDED_REFUND",
      }),
    ).toMatch(/earlier refund on this seat does not record what it paid for/);
  });

  it("every reason the route can send has its own line", () => {
    const lines = SeatSupportReasonSchema.options.map((supportReason) =>
      removalResultDescription({ removed: true, refund: null, supportReason }),
    );
    expect(new Set(lines).size).toBe(SeatSupportReasonSchema.options.length);
  });
});
