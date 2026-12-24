import { describe, expect, it } from "vitest";
import {
  PERSONAL_FREEZE_URL,
  orgFreezeUrl,
  parseFreezeTarget,
} from "@/lib/dashboard/payout-freeze-target";

describe("parseFreezeTarget", () => {
  it("reads no ?org= as the personal account", () => {
    expect(parseFreezeTarget(null)).toEqual({ kind: "personal" });
  });

  it("reads a well-formed id as that organization", () => {
    expect(parseFreezeTarget("org_01J-abc")).toEqual({
      kind: "org",
      orgId: "org_01J-abc",
    });
    expect(orgFreezeUrl("org_01J-abc")).toBe(
      "/api/organizations/org_01J-abc/payout-account/freeze",
    );
    expect(PERSONAL_FREEZE_URL).toBe("/api/consultant/payout-accounts/freeze");
  });

  it.each(["", "abc/../x", "a b", "%2e", "."])(
    "reads a present but damaged ?org=%j as invalid, never personal",
    (raw) => {
      expect(parseFreezeTarget(raw)).toEqual({ kind: "invalid" });
    },
  );
});
