/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

const count = vi.hoisted(() => ({ total: 0 }));
vi.mock("@/components/marketing/font", () => ({ hanken: { variable: "" } }));
vi.mock("@/lib/data/digital-products-public", () => ({
  listPublicDigitalProducts: async () => ({ total: count.total }),
}));
vi.mock("@/components/explore/ProductsGrid", () => ({
  ProductsGrid: () => null,
}));
vi.mock("@/components/explore/ProductTopicChips", () => ({
  ProductTopicChips: () => <nav aria-label="Browse by field" />,
}));

import { ProductsLibrary } from "@/components/explore/ProductsLibrary";
import { parseProductsQuery } from "@/lib/explore/products-query";

async function renderLibrary(total: number) {
  count.total = total;
  render(
    await ProductsLibrary({
      query: parseProductsQuery({}),
      title: "Digital products",
      intro: "From experts.",
    }),
  );
}

const band = () =>
  screen.queryByRole("heading", { name: "Yours after one payment" });

describe("products page with a small catalogue", () => {
  it("drops the buyer promises, chips and filters when nothing is on sale", async () => {
    await renderLibrary(0);
    expect(band()).toBeNull();
    expect(screen.queryByRole("search")).toBeNull();
    expect(screen.queryByRole("navigation")).toBeNull();
  });

  it("keeps the promises but no filters or counts for a handful", async () => {
    await renderLibrary(3);
    expect(band()).toBeTruthy();
    expect(screen.queryByRole("search")).toBeNull();
    expect(screen.queryByText("products")).toBeNull();
  });

  it("offers chips, filters and counts once there is enough to narrow", async () => {
    await renderLibrary(12);
    expect(screen.getByRole("search")).toBeTruthy();
    expect(screen.getByRole("navigation")).toBeTruthy();
    expect(screen.getByText("products")).toBeTruthy();
  });
});
