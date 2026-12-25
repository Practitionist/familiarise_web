/** Staff viewing an expert's Products page are never shown a list read from their own session. */
import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

const access = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/personal-dashboard-access", () => ({
  requirePersonalProfileAccess: access,
}));
vi.mock("@/components/offerings/list/DigitalProductList", () => ({
  DigitalProductList: () => <p>my own products</p>,
}));

import ProductsPage from "@/app/dashboard/expert/[expertId]/(features)/products/page";

const open = async (isInspecting: boolean) => {
  access.mockResolvedValue({ userId: "u1", isInspecting });
  render(
    await ProductsPage({ params: Promise.resolve({ expertId: "cp-1" }) }),
  );
};

it("tells an operator only the expert sees their products, with no list or New product", async () => {
  await open(true);
  expect(access).toHaveBeenCalledWith("expert", "cp-1");
  expect(screen.queryByText("my own products")).toBeNull();
  expect(screen.queryByRole("link", { name: "New product" })).toBeNull();
  expect(screen.getByText(/only the expert can see/i)).toBeTruthy();
});

it("shows the expert their list and New product", async () => {
  await open(false);
  expect(screen.getByText("my own products")).toBeTruthy();
  expect(screen.getByRole("link", { name: "New product" })).toBeTruthy();
});
