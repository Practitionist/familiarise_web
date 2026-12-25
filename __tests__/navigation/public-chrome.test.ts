import { describe, expect, it } from "vitest";
import {
  isChromeHidden,
  needsHeaderSpacer,
} from "@/lib/navigation/public-chrome";

describe("public chrome on checkout", () => {
  it("hides the site header on every checkout, which carries its own logo row", () => {
    expect(isChromeHidden("/checkout/plans/trial/t1")).toBe(true);
    expect(needsHeaderSpacer("/checkout/plans/trial/t1")).toBe(false);
    expect(isChromeHidden("/checkout/plans/consultation/p1")).toBe(true);
    expect(isChromeHidden("/checkout/pay/pay1")).toBe(true);
  });
});
