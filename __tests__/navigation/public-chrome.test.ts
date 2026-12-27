import { describe, expect, it } from "vitest";
import {
  isChromeHidden,
  isFooterHidden,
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

describe("public chrome on a one-task page", () => {
  it("keeps the header and drops the footer under an invitation or a file", () => {
    for (const path of ["/organizations/invite/t1", "/files/documents/d1"]) {
      expect(isChromeHidden(path)).toBe(false);
      expect(isFooterHidden(path)).toBe(true);
    }
    expect(isFooterHidden("/organizations/acme")).toBe(false);
  });
});
