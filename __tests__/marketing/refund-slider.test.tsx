import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { RefundSlider } from "@/components/marketing/RefundSlider";

describe("refund slider", () => {
  it.each([
    [48, "100%"],
    [24, "100%"],
    [23, "50%"],
    [2, "50%"],
    [1, "0%"],
    [0, "0%"],
  ])("shows what a cancel %i hours ahead refunds", (hours, refund) => {
    render(<RefundSlider />);
    fireEvent.change(screen.getByRole("slider"), {
      target: { value: String(hours) },
    });
    expect(screen.getByText(refund)).toBeTruthy();
  });
});
