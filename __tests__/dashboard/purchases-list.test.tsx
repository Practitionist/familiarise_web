/** A buyer's purchases: compact rows with search, category, order, folded files and a More menu. */
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

import { DigitalProductLibrary } from "@/components/dashboard/library/DigitalProductLibrary";
import type { LibraryProduct } from "@/lib/data/digital-product-library";
import { shownPurchases } from "@/lib/dashboard/purchases-view";

beforeEach(() => {
  window.matchMedia = vi.fn().mockReturnValue({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
});

const product = (
  id: string,
  title: string,
  creatorName: string,
  category: LibraryProduct["category"],
  day: number,
  over: Partial<LibraryProduct> = {},
): LibraryProduct => ({
  purchaseId: `p-${id}`,
  productId: id,
  slug: id,
  title,
  category,
  coverImagePath: null,
  creatorName,
  purchasedAt: new Date(Date.UTC(2027, 0, day, 6)),
  free: false,
  refundable: false,
  takenDown: false,
  updated: false,
  files: [
    {
      id: `${id}-f`,
      name: `${title}.pdf`,
      sizeBytes: 1000,
      video: null,
      downloadable: true,
      badge: null,
      updatedAt: null,
      sectionId: null,
    },
  ],
  removed: [],
  sections: [],
  review: null,
  canReview: false,
  ...over,
});

const list = [
  product("kit", "Resume kit", "Riya", "TEMPLATE", 9),
  product("sql", "SQL pack", "Leela", "ARCHIVE", 2),
  product("cases", "Case questions", "Asha", "DOCUMENT", 20),
];

it("filters by title or seller and category, and orders by newest, name or seller", () => {
  const ids = (q: string, category: string, sort: "new" | "name" | "seller") =>
    shownPurchases(list, { search: q, category, sort }).map((p) => p.productId);
  expect(ids("", "", "new")).toEqual(["cases", "kit", "sql"]);
  expect(ids("", "", "name")).toEqual(["cases", "kit", "sql"]);
  expect(ids("", "", "seller")).toEqual(["cases", "sql", "kit"]);
  expect(ids("leela", "", "new")).toEqual(["sql"]);
  expect(ids("", "TEMPLATE", "new")).toEqual(["kit"]);
});

it("folds a product's files until asked, and offers Clear filters when nothing matches", () => {
  render(<DigitalProductLibrary products={list} lapsedReviews={[]} />);
  expect(screen.queryByLabelText("Download Resume kit.pdf")).toBeNull();
  const row = screen.getByRole("listitem", { name: "Resume kit" });
  const toggle = within(row).getByRole("button", { name: /1 file/ });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(toggle);
  expect(within(row).getByLabelText("Download Resume kit.pdf")).toBeTruthy();

  fireEvent.change(screen.getByRole("searchbox"), {
    target: { value: "nothing like this" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  expect(screen.getByRole("listitem", { name: "SQL pack" })).toBeTruthy();
});

it("says a taken-down product is unavailable without unfolding it, and keeps the rating", () => {
  render(
    <DigitalProductLibrary
      products={[
        product("gone", "Old kit", "Riya", "TEMPLATE", 3, {
          takenDown: true,
          files: [],
          review: { rating: 4, body: null, removed: false },
          canReview: true,
        }),
      ]}
      lapsedReviews={[]}
    />,
  );
  expect(screen.getByText("Unavailable")).toBeTruthy();
  expect(screen.getByText(/Contact support about a refund/)).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Old kit" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "You rated it 4 of 5" }));
  expect(screen.getByLabelText("4 stars")).toBeTruthy();
});

it("says what each row is: bought or free, an organisation's, and what is left to download", () => {
  const gone = { lineageId: "l1", name: "old.pdf", removedAt: new Date() };
  render(
    <DigitalProductLibrary
      products={[
        product("free", "Free pack", "Acme Institute", "ARCHIVE", 4, {
          free: true,
          updated: true,
        }),
        product("pulled", "Pulled pack", "Leela", "DOCUMENT", 3, {
          files: [],
          removed: [gone],
        }),
        product("bare", "Bare pack", "Asha", "DOCUMENT", 2, { files: [] }),
        product("hidden", "Hidden pack", "Asha", "DOCUMENT", 1, {
          takenDown: true,
          free: true,
          files: [],
          review: { rating: 1, body: null, removed: true },
        }),
      ]}
      lapsedReviews={[]}
    />,
  );
  const row = (name: string) => within(screen.getByRole("listitem", { name }));
  expect(
    row("Free pack").getByText(/by Acme Institute · Free, added/),
  ).toBeTruthy();
  expect(row("Free pack").getByText("Updated")).toBeTruthy();
  expect(
    row("Free pack").getByRole("link", { name: "Free pack" }),
  ).toBeTruthy();
  expect(
    row("Pulled pack").getByRole("button", { name: "Removed files" }),
  ).toBeTruthy();
  expect(row("Bare pack").getByText(/no files to download/)).toBeTruthy();
  expect(row("Hidden pack").getByText(/review was removed/)).toBeTruthy();
  expect(row("Hidden pack").queryByText(/refund/)).toBeNull();
});
