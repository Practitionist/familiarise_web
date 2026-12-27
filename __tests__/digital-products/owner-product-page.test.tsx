/** The product page reads its numbers only for the expert who owns the product. */
import { beforeEach, expect, it, vi } from "vitest";

const access = vi.hoisted(() => vi.fn());
const read = vi.hoisted(() => vi.fn());
const notFound = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
);
vi.mock("next/navigation", () => ({ notFound }));
vi.mock("@/lib/auth/personal-dashboard-access", () => ({
  requirePersonalProfileAccess: access,
}));
vi.mock("@/lib/data/expert-products", () => ({ readOwnerProduct: read }));
vi.mock("@/components/dashboard/products/ProductOverview", () => ({
  ProductOverview: () => null,
}));

import ProductPage from "@/app/dashboard/expert/[expertId]/(features)/products/[productId]/page";

const open = () =>
  ProductPage({
    params: Promise.resolve({ expertId: "cp-1", productId: "p-1" }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  access.mockResolvedValue({ userId: "u1", isInspecting: false });
  read.mockResolvedValue({ id: "p-1" });
});

it("reads nothing for an operator viewing the expert's dashboard", async () => {
  access.mockResolvedValue({ userId: "staff", isInspecting: true });
  await open();
  expect(read).not.toHaveBeenCalled();
});

it("checks access before reading, and reads by the page's expert", async () => {
  await open();
  expect(access).toHaveBeenCalledWith("expert", "cp-1");
  expect(read).toHaveBeenCalledWith("p-1", "cp-1");
  expect(access.mock.invocationCallOrder[0]!).toBeLessThan(
    read.mock.invocationCallOrder[0]!,
  );
});

it("answers not found for another expert's or an organisation's product", async () => {
  read.mockResolvedValue(null);
  await expect(open()).rejects.toThrow("NEXT_NOT_FOUND");
});
