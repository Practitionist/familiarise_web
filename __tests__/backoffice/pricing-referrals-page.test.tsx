/**
 * Prices and referrals is one page of tabs. One function decides who is shown
 * each tab; the page guard and the sidebar item both ask it, and `?tab=` opens
 * a tab the viewer holds.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

let mockRole: "ADMIN" | "STAFF" = vi.hoisted(() => "ADMIN");
let mockSearch = vi.hoisted(() => "");

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/admin/referral-credits",
  useSearchParams: () => new URLSearchParams(mockSearch),
}));
vi.mock(
  "@/components/dashboard/backoffice/BackofficeCapabilityProvider",
  async () => {
    const { hasBackofficePermission } = await vi.importActual<
      typeof import("@/lib/auth/backoffice-permissions")
    >("@/lib/auth/backoffice-permissions");
    return {
      useBackofficeCapability: () => ({
        basePath: "/dashboard/admin",
        can: (surface: BackofficeSurface) =>
          hasBackofficePermission(mockRole, surface),
      }),
    };
  },
);
vi.mock("@/components/dashboard/backoffice/pricing/FeeScheduleTab", () => ({
  FeeScheduleTab: () => <p>fee schedule body</p>,
}));
vi.mock("@/components/dashboard/backoffice/pricing/TrialPricingTab", () => ({
  TrialPricingTab: () => <p>trial pricing body</p>,
}));
vi.mock("@/components/dashboard/backoffice/pricing/DiscountCodesTab", () => ({
  DiscountCodesTab: () => <p>discount codes body</p>,
}));
vi.mock(
  "@/components/dashboard/backoffice/referrals/ProgramEconomicsTab",
  () => ({ ProgramEconomicsTab: () => <p>programme economics body</p> }),
);
vi.mock("@/components/dashboard/backoffice/referrals/FeeWaiversTab", () => ({
  FeeWaiversTab: () => <p>fee waivers body</p>,
}));
vi.mock("@/components/dashboard/backoffice/referrals/CreditsTab", () => ({
  CreditsTab: () => <p>credits body</p>,
}));
vi.mock(
  "@/components/dashboard/backoffice/referrals/HeldReferralsPanel",
  () => ({ HeldReferralsPanel: () => <p>held referrals body</p> }),
);

const mockPageGate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-guard", () => ({
  requireBackofficePage: (...args: unknown[]) => mockPageGate(...args),
}));

import BackofficePricingReferralsPage from "@/app/dashboard/(backoffice)/[tree]/referral-credits/page";
import { PricingReferralsPage } from "@/components/dashboard/backoffice/pricing/PricingReferralsPage";
import {
  hasBackofficePermission,
  type BackofficeSurface,
} from "@/lib/auth/backoffice-permissions";
import { resolveBackofficeCapability } from "@/lib/backoffice/capability";
import {
  opensPricingReferrals,
  pricingReferralTabs,
} from "@/lib/backoffice/pricing-referral-tabs";
import { buildBackofficeNav } from "@/lib/dashboard/backoffice-nav";

const as = (role: "ADMIN" | "STAFF") => (surface: BackofficeSurface) =>
  hasBackofficePermission(role, surface);
const tabNames = () => screen.getAllByRole("tab").map((tab) => tab.textContent);

beforeEach(() => {
  mockRole = "ADMIN";
  mockSearch = "";
  mockPageGate.mockReset();
});

describe("who is shown each tab", () => {
  it("shows an admin all seven tabs, in page order", () => {
    expect(pricingReferralTabs(as("ADMIN"))).toEqual([
      "fees",
      "trial-pricing",
      "discount-codes",
      "config",
      "waivers",
      "credits",
      "held",
    ]);
  });

  it("shows staff the four tabs they can read: no trial pricing, discount codes or held referrals", () => {
    expect(pricingReferralTabs(as("STAFF"))).toEqual([
      "fees",
      "config",
      "waivers",
      "credits",
    ]);
  });

  it("admits a viewer who holds one tab's permission and no other", () => {
    for (const only of [
      "payments.read",
      "trialPricing.manage",
      "discounts.manage",
      "referrals.read",
      "referrals.manage",
    ] satisfies BackofficeSurface[]) {
      expect(opensPricingReferrals((surface) => surface === only)).toBe(true);
    }
    expect(opensPricingReferrals(() => false)).toBe(false);
  });
});

describe("the page guard and the sidebar item", () => {
  it("guards the page with the tabs' own gate", async () => {
    mockPageGate.mockResolvedValue({
      cap: resolveBackofficeCapability("STAFF", "staff"),
    });
    await BackofficePricingReferralsPage({
      params: Promise.resolve({ tree: "staff" }),
    });
    expect(mockPageGate).toHaveBeenCalledWith(opensPricingReferrals, "staff");
  });

  it.each(["admin", "staff"] as const)(
    "lists one Prices and referrals item in the %s tree, because that role is shown a tab",
    (tree) => {
      const role = tree === "admin" ? "ADMIN" : "STAFF";
      const items = buildBackofficeNav(
        resolveBackofficeCapability(role, tree)!,
      ).flatMap((group) => group.items);
      expect(
        items.filter((item) => item.name === "Prices and referrals"),
      ).toEqual([expect.objectContaining({ path: "referral-credits" })]);
      expect(opensPricingReferrals(as(role))).toBe(true);
      expect(items.map((item) => item.name)).not.toContain("Platform fees");
      expect(items.map((item) => item.name)).not.toContain("Referral credits");
    },
  );
});

describe("the rendered tabs", () => {
  it("shows an admin the three groups and opens our fee first", () => {
    render(<PricingReferralsPage />);
    expect(
      screen.getByRole("heading", { name: "Prices and referrals" }),
    ).toBeInTheDocument();
    // The three groups, then the tabs of the open one.
    expect(tabNames()).toEqual([
      "Prices",
      "Codes",
      "Referrals",
      "Our fee",
      "Trial price",
    ]);
    expect(screen.getByText("fee schedule body")).toBeInTheDocument();
  });

  it("shows staff no trial price, discount codes or held referrals", () => {
    mockRole = "STAFF";
    mockSearch = "tab=credits";
    render(<PricingReferralsPage />);
    expect(tabNames()).toEqual([
      "Prices",
      "Referrals",
      "Programme",
      "Free sessions",
      "Credit",
    ]);
  });

  it("opens Held referrals from ?tab=held, the link the held-referrals queue uses", () => {
    mockSearch = "tab=held";
    render(<PricingReferralsPage />);
    expect(screen.getByText("held referrals body")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Held" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it.each([
    ["tab=credits", "credits body"],
    ["tab=waivers", "fee waivers body"],
    ["tab=config", "programme economics body"],
    ["tab=discount-codes", "discount codes body"],
    ["tab=trial-pricing", "trial pricing body"],
  ])("opens %s", (search, body) => {
    mockSearch = search;
    render(<PricingReferralsPage />);
    expect(screen.getByText(body)).toBeInTheDocument();
  });

  it("opens the viewer's first tab for a tab they are not shown", () => {
    mockRole = "STAFF";
    mockSearch = "tab=held";
    render(<PricingReferralsPage />);
    expect(screen.queryByText("held referrals body")).toBeNull();
    expect(screen.getByText("fee schedule body")).toBeInTheDocument();
  });
});
