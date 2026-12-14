/**
 * An unknown money section 404s, a retired one such as class-series or
 * earnings included; a section the viewer holds renders.
 */

const mockNotFound = jest.fn(() => {
  throw new Error("NEXT_NOT_FOUND");
});
const mockRedirect = jest.fn((href: string) => {
  throw new Error(`NEXT_REDIRECT ${href}`);
});
jest.mock("next/navigation", () => ({
  notFound: () => mockNotFound(),
  redirect: (href: string) => mockRedirect(href),
}));
let mockRole = "ADMIN";
jest.mock("@/lib/auth-guard", () => ({
  requireUserRole: async () => ({ user: { id: "op1", role: mockRole } }),
}));
jest.mock("@/components/dashboard/backoffice/money/MoneyTabBody", () => ({
  MoneyTabBody: () => null,
}));

import { renderMoneyTab } from "@/components/dashboard/backoffice/money/money-page";

describe("renderMoneyTab", () => {
  it.each([
    "class-series",
    "nope",
    "earnings",
    "org-payouts",
    "approvals",
    "support-spend",
  ])("404s the unknown section %s", async (tab) => {
    mockRole = "ADMIN";
    await expect(
      renderMoneyTab({ tab, tree: "admin", searchParams: {} }),
    ).rejects.toThrow("NEXT_NOT_FOUND");
    expect(mockRedirect).not.toHaveBeenCalled();
  });

  it("renders a section the viewer holds", async () => {
    mockRole = "ADMIN";
    await expect(
      renderMoneyTab({ tab: "payments", tree: "admin", searchParams: {} }),
    ).resolves.toBeTruthy();
  });
});
