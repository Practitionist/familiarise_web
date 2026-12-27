/**
 * @vitest-environment node
 */
import { describe, expect, it } from "vitest";
import { CREDENTIAL_EMAIL_TYPES } from "@/lib/email/classify";
import {
  heldTiers,
  mailTier,
  tierHold,
  tierReleaseAt,
  type MailTier,
  type QuotaUsage,
} from "@/lib/email/mail-tier";
import { reserveReleaseAt } from "@/lib/email/sending-quota";

describe("mailTier", () => {
  // Tier comes from properties every message already has, never from a per-template label.
  it.each<[string, Parameters<typeof mailTier>[0], MailTier]>([
    ["a sign-up code", { emailType: "EMAIL_VERIFICATION" }, "SIGN_IN"],
    ["a password reset link", { emailType: "PASSWORD_RESET" }, "SIGN_IN"],
    ["a staff invitation", { emailType: "STAFF_INVITE" }, "SIGN_IN"],
    [
      "a booking confirmation required for its learner",
      { emailType: "APPOINTMENT_BOOKED", deliveryCategory: null },
      "REQUIRED",
    ],
    [
      "a receipt, addressed directly",
      { emailType: "PAYMENT_SUCCESS" },
      "REQUIRED",
    ],
    [
      "the host's copy of a booking, which the host can switch off",
      { emailType: "APPOINTMENT_BOOKED", deliveryCategory: "APPOINTMENTS" },
      "OPTIONAL",
    ],
    [
      "a campaign message",
      { emailType: "NEWSLETTER_BROADCAST", entityRef: "campaign:c1" },
      "CAMPAIGN",
    ],
    [
      "a legacy newsletter batch",
      { emailType: "NEWSLETTER_BROADCAST" },
      "CAMPAIGN",
    ],
  ])("puts %s in %s", (_, message, tier) => {
    expect(mailTier(message)).toBe(tier);
  });

  it("puts every credential type in SIGN_IN, whatever its category", () => {
    for (const emailType of CREDENTIAL_EMAIL_TYPES) {
      expect(mailTier({ emailType, deliveryCategory: "APPOINTMENTS" })).toBe(
        "SIGN_IN",
      );
    }
  });
});

describe("tierHold", () => {
  const now = new Date("2026-12-19T12:00:00Z");
  const midnight = new Date("2026-12-20T00:00:00Z");
  const monthEnd = new Date("2027-01-01T00:00:00Z");
  const usage = (
    daily: [number | null, number | null],
    monthly: [number | null, number | null] = [0, 3_000],
    dailyResets: Date | null = midnight,
  ): QuotaUsage => ({
    daily: { used: daily[0], limit: daily[1], resetsAt: dailyResets },
    monthly: { used: monthly[0], limit: monthly[1], resetsAt: monthEnd },
  });

  // Lines: CAMPAIGN 50, OPTIONAL 80, REQUIRED 95, SIGN_IN 100, exact boundaries included.
  it.each<[number, MailTier[]]>([
    [49, []],
    [50, ["CAMPAIGN"]],
    [79, ["CAMPAIGN"]],
    [80, ["OPTIONAL", "CAMPAIGN"]],
    [94, ["OPTIONAL", "CAMPAIGN"]],
    [95, ["REQUIRED", "OPTIONAL", "CAMPAIGN"]],
    [99, ["REQUIRED", "OPTIONAL", "CAMPAIGN"]],
    [100, ["SIGN_IN", "REQUIRED", "OPTIONAL", "CAMPAIGN"]],
  ])("on the Free daily window at %i of 100 holds %j", (used, held) => {
    expect(heldTiers(usage([used, 100]), now)).toEqual(held);
  });

  it("holds by the monthly window too, and by whichever window is further along", () => {
    expect(heldTiers(usage([10, 100], [2_400, 3_000]), now)).toEqual([
      "OPTIONAL",
      "CAMPAIGN",
    ]);
    // Pro: no daily limit; the monthly window alone decides.
    expect(heldTiers(usage([10, null], [47_500, 50_000]), now)).toEqual([
      "REQUIRED",
      "OPTIONAL",
      "CAMPAIGN",
    ]);
  });

  it("holds nothing for a window with no limit, no reading, or a reset already passed", () => {
    expect(heldTiers(usage([100, null], [0, null]), now)).toEqual([]);
    expect(heldTiers(usage([null, 100], [null, 3_000]), now)).toEqual([]);
    expect(
      heldTiers(
        usage([100, 100], [0, 3_000], new Date(now.getTime() - 1)),
        now,
      ),
    ).toEqual([]);
  });

  it("names the binding window and holds until it resets, the later of two", () => {
    expect(tierHold("CAMPAIGN", usage([60, 100], [1_600, 3_000]), now)).toEqual(
      {
        tier: "CAMPAIGN",
        window: "monthly",
        used: 1_600,
        limit: 3_000,
        until: monthEnd,
      },
    );
  });

  // Production's month under a sending-only key: used from headers, its reset unknown.
  it("holds by a month whose reset is unknown, never releasing before a known daily reset", () => {
    const both = usage([60, 100], [1_600, 3_000]);
    const unknownMonth: QuotaUsage = {
      ...both,
      monthly: { ...both.monthly, resetsAt: null },
    };
    expect(tierHold("CAMPAIGN", unknownMonth, now)).toEqual({
      tier: "CAMPAIGN",
      window: "monthly",
      used: 1_600,
      limit: 3_000,
      until: midnight,
    });
    expect(
      reserveReleaseAt(tierHold("CAMPAIGN", unknownMonth, now)!, now),
    ).toEqual(new Date(midnight.getTime() + 2_000));

    const monthOnly: QuotaUsage = {
      daily: { used: 10, limit: 100, resetsAt: midnight },
      monthly: { used: 1_600, limit: 3_000, resetsAt: null },
    };
    const hold = tierHold("CAMPAIGN", monthOnly, now);
    expect(hold).toMatchObject({ window: "monthly", until: null });
    // An unknown reset is tried again after an hour.
    expect(reserveReleaseAt(hold!, now)).toEqual(
      new Date(now.getTime() + 3_600_000 + 2_000),
    );
  });

  it("releases held mail in tier order", () => {
    const at = midnight;
    const order = (["CAMPAIGN", "OPTIONAL", "REQUIRED"] as const)
      .map((tier) => [tier, tierReleaseAt(tier, at).getTime()] as const)
      .sort((a, b) => a[1] - b[1])
      .map(([tier]) => tier);
    expect(order).toEqual(["REQUIRED", "OPTIONAL", "CAMPAIGN"]);
  });
});
