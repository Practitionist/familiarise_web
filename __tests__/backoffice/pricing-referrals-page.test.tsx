/**
 * Pricing & referrals is one page of tabs. One function decides who is shown
 * each tab; the page guard and the sidebar item both ask it, and `?tab=` opens
 * a tab the viewer holds.
 */

import { render, screen } from "@testing-library/react";

let mockRole: "ADMIN" | "STAFF" = "ADMIN";
let mockSearch = "";

jest.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/admin/referral-credits",
  useSearchParams: () => new URLSearchParams(mockSearch),
}));
jest.mock(
  "@/components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      basePath: "/dashboard/admin",
      can: (surface: BackofficeSurface) =>
        jest
          .requireActual<typeof import("@/lib/auth/backoffice-permissions")>(
            "@/lib/auth/backoffice-permissions",
          )
          .hasBackofficePermission(mockRole, surface),
    }),
  }),
);
jest.mock("@/components/dashboard/backoffice/pricing/FeeScheduleTab", () => ({
  FeeScheduleTab: ({ secondAdminActive }: { secondAdminActive: boolean }) => (
    <p>fee schedule body, second admin {String(secondAdminActive)}</p>
  ),
}));
jest.mock("@/components/dashboard/backoffice/pricing/TrialPricingTab", () => ({
  TrialPricingTab: () => <p>trial pricing body</p>,
}));
jest.mock("@/components/dashboard/backoffice/pricing/DiscountCodesTab", () => ({
  DiscountCodesTab: () => <p>discount codes body</p>,
}));
jest.mock(
  "@/components/dashboard/backoffice/referrals/ProgramEconomicsTab",
  () => ({ ProgramEconomicsTab: () => <p>programme economics body</p> }),
);
jest.mock("@/components/dashboard/backoffice/referrals/FeeWaiversTab", () => ({
  FeeWaiversTab: () => <p>fee waivers body</p>,
}));
jest.mock("@/components/dashboard/backoffice/referrals/CreditsTab", () => ({
  CreditsTab: () => <p>credits body</p>,
}));
jest.mock(
  "@/components/dashboard/backoffice/referrals/HeldReferralsPanel",
  () => ({ HeldReferralsPanel: () => <p>held referrals body</p> }),
);

const mockPageGate = jest.fn();
jest.mock("@/lib/auth-guard", () => ({
  requireBackofficePage: (...args: unknown[]) => mockPageGate(...args),
}));
jest.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
const mockCountActiveAdmins = jest.fn();
jest.mock("@/lib/backoffice/ops-proposals", () => ({
  countActiveAdmins: () => mockCountActiveAdmins(),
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
  mockCountActiveAdmins.mockReset();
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
    mockCountActiveAdmins.mockResolvedValue(1);
    await BackofficePricingReferralsPage({
      params: Promise.resolve({ tree: "staff" }),
    });
    expect(mockPageGate).toHaveBeenCalledWith(opensPricingReferrals, "staff");
  });

  it.each([
    [2, true],
    [1, false],
  ])(
    "with %i active admins tells the fee schedule a second admin is active: %s",
    async (admins, expected) => {
      mockPageGate.mockResolvedValue({
        cap: resolveBackofficeCapability("ADMIN", "admin"),
      });
      mockCountActiveAdmins.mockResolvedValue(admins);
      const page = await BackofficePricingReferralsPage({
        params: Promise.resolve({ tree: "admin" }),
      });
      expect(page.props.secondAdminActive).toBe(expected);
    },
  );

  it.each(["admin", "staff"] as const)(
    "lists one Pricing & referrals item in the %s tree, because that role is shown a tab",
    (tree) => {
      const role = tree === "admin" ? "ADMIN" : "STAFF";
      const items = buildBackofficeNav(
        resolveBackofficeCapability(role, tree)!,
      ).flatMap((group) => group.items);
      expect(
        items.filter((item) => item.name === "Pricing & referrals"),
      ).toEqual([expect.objectContaining({ path: "referral-credits" })]);
      expect(opensPricingReferrals(as(role))).toBe(true);
      expect(items.map((item) => item.name)).not.toContain("Platform fees");
      expect(items.map((item) => item.name)).not.toContain("Referral credits");
    },
  );
});

describe("the rendered tabs", () => {
  it("shows an admin the seven tabs and opens Fee schedule first", () => {
    render(<PricingReferralsPage secondAdminActive={false} />);
    expect(
      screen.getByRole("heading", { name: "Pricing & referrals" }),
    ).toBeInTheDocument();
    expect(tabNames()).toEqual([
      "Fee schedule",
      "Trial pricing",
      "Discount codes",
      "Programme economics",
      "Fee waivers",
      "Credits",
      "Held referrals",
    ]);
    expect(
      screen.getByText("fee schedule body, second admin false"),
    ).toBeInTheDocument();
  });

  it("shows staff no Trial pricing, Discount codes or Held referrals tab", () => {
    mockRole = "STAFF";
    render(<PricingReferralsPage secondAdminActive={false} />);
    expect(tabNames()).toEqual([
      "Fee schedule",
      "Programme economics",
      "Fee waivers",
      "Credits",
    ]);
  });

  it("opens Held referrals from ?tab=held, the link the held-referrals queue uses", () => {
    mockSearch = "tab=held";
    render(<PricingReferralsPage secondAdminActive={false} />);
    expect(screen.getByText("held referrals body")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Held referrals" })).toHaveAttribute(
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
    render(<PricingReferralsPage secondAdminActive={false} />);
    expect(screen.getByText(body)).toBeInTheDocument();
  });

  it("opens the viewer's first tab for a tab they are not shown", () => {
    mockRole = "STAFF";
    mockSearch = "tab=held";
    render(<PricingReferralsPage secondAdminActive={true} />);
    expect(screen.queryByText("held referrals body")).toBeNull();
    expect(
      screen.getByText("fee schedule body, second admin true"),
    ).toBeInTheDocument();
  });
});
