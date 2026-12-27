/**
 * An unknown money section 404s, a retired one such as class-series or
 * earnings included; a section the viewer holds renders.
 */

import { describe, expect, it, vi } from "vitest";
const mockNotFound = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
);
const mockRedirect = vi.hoisted(() =>
  vi.fn((href: string) => {
    throw new Error(`NEXT_REDIRECT ${href}`);
  }),
);
vi.mock("next/navigation", () => ({
  notFound: () => mockNotFound(),
  redirect: (href: string) => mockRedirect(href),
}));
let mockRole = vi.hoisted(() => "ADMIN");
vi.mock("@/lib/auth-guard", () => ({
  requireUserRole: async () => ({ user: { id: "op1", role: mockRole } }),
}));
vi.mock("@/components/dashboard/backoffice/money/MoneyTabBody", () => ({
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
