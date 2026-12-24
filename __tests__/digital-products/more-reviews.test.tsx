/**
 * "Show more reviews" asks the paging route for the page after the first one,
 * with a cursor the route's schema accepts, appends it without repeating a
 * review, gives a managing viewer reply and report on the new rows, and goes
 * away on the last page. A seller's reply, reply delete or report on a loaded
 * row shows on that row at once, and a reply that never reaches the server
 * says so and keeps the editor open.
 */
import { beforeEach, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));
const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));

import { ProductReviews } from "@/components/digital-products/reviews/ProductReviews";
import { reviewCursorSchema } from "@/lib/data/review-cursor";

const at = new Date("2026-12-01T10:00:00Z");
const review = (id: string) => ({
  id,
  rating: 4,
  body: `Text of ${id}`,
  authorName: "Priya S.",
  createdAt: at,
  edited: false,
  reply: null,
  seller: { reported: false, replyRemoved: false },
});
const firstCursor = `${at.getTime()}~01a25518-8500-7000-8000-000000000020`;

const ok = (data: unknown) => ({
  ok: true,
  status: 200,
  json: async () => ({ data }),
});
const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
  // The seller's writes answer only the review id and what was done.
  if (url.endsWith("/reply")) {
    return ok({
      id: "01a25518-8500-7000-8000-000000000021",
      replied: init?.method === "PUT",
    });
  }
  if (url.endsWith("/report"))
    return ok({ id: "01a25518-8500-7000-8000-000000000021", reported: true });
  return {
    ok: true,
    status: 200,
    json: async () => ({
      data: {
        // 01a25518-8500-7000-8000-000000000020 repeats the first page's last review; the control drops it.
        reviews: [
          review("01a25518-8500-7000-8000-000000000020"),
          review("01a25518-8500-7000-8000-000000000021"),
        ].map(({ seller, ...r }) => ({
          ...r,
          createdAt: r.createdAt.toISOString(),
          ...(mockManager ? { seller } : {}),
        })),
        nextCursor: null,
      },
    }),
  };
});
let mockManager = false;

beforeEach(() => {
  mockFetch.mockClear();
  mockToast.mockClear();
  // The seller's report is a responsive modal; jsdom has no media queries.
  window.matchMedia = vi.fn().mockImplementation(function (query: string) {
    return {
      matches: true,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
  });
  global.fetch = mockFetch as unknown as typeof fetch;
});

const mount = (managesProduct: boolean) =>
  render(
    <ProductReviews
      productId="dp_1"
      sellerName="Asha"
      managesProduct={managesProduct}
      view={{
        rating: { average: 4, count: 21 },
        reviewCount: 21,
        reviews: [review("01a25518-8500-7000-8000-000000000020")],
        nextCursor: firstCursor,
      }}
    />,
  );

it.each([
  ["a visitor", false, 0],
  ["the product's manager", true, 2],
])(
  "loads the next page for %s with a cursor the route accepts, once each",
  async (_who, manages, replyButtons) => {
    mockManager = manages;
    mount(manages);
    fireEvent.click(screen.getByRole("button", { name: "Show more reviews" }));
    expect(
      await screen.findByText("Text of 01a25518-8500-7000-8000-000000000021"),
    ).toBeTruthy();

    const url = new URL(mockFetch.mock.calls[0][0], "http://localhost");
    expect(url.pathname).toBe("/api/digital-products/dp_1/reviews");
    expect(
      reviewCursorSchema.safeParse(url.searchParams.get("cursor")).success,
    ).toBe(true);
    expect(
      screen.getAllByText("Text of 01a25518-8500-7000-8000-000000000020"),
    ).toHaveLength(1);
    expect(screen.queryAllByRole("button", { name: "Reply" })).toHaveLength(
      replyButtons,
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Show more reviews" }),
      ).toBeNull(),
    );
  },
);

it("shows a seller's reply, its deletion and a report on a loaded row", async () => {
  mockManager = true;
  mount(true);
  fireEvent.click(screen.getByRole("button", { name: "Show more reviews" }));
  const row = (
    await screen.findByText("Text of 01a25518-8500-7000-8000-000000000021")
  ).closest("li");
  if (!row) throw new Error("no row");
  const inRow = within(row);

  fireEvent.click(inRow.getByRole("button", { name: "Reply" }));
  fireEvent.change(inRow.getByLabelText("Your reply"), {
    target: { value: "  Thanks for the kind words  " },
  });
  fireEvent.click(inRow.getByRole("button", { name: "Save reply" }));
  expect(await inRow.findByText("Thanks for the kind words")).toBeTruthy();
  expect(inRow.getByText("Reply from Asha")).toBeTruthy();
  expect(inRow.getByRole("button", { name: "Edit reply" })).toBeTruthy();

  fireEvent.click(inRow.getByRole("button", { name: "Delete reply" }));
  const confirmDelete = await screen.findByRole("dialog");
  fireEvent.click(
    within(confirmDelete).getByRole("button", { name: "Delete" }),
  );
  await waitFor(() =>
    expect(inRow.queryByText("Thanks for the kind words")).toBeNull(),
  );
  expect(inRow.getByRole("button", { name: "Reply" })).toBeTruthy();
  expect(inRow.queryByRole("button", { name: "Delete reply" })).toBeNull();

  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(inRow.getByRole("button", { name: "Report" }));
  const report = await screen.findByRole("dialog");
  fireEvent.change(within(report).getByRole("textbox"), {
    target: { value: "Abusive about the seller" },
  });
  fireEvent.click(within(report).getByRole("button", { name: "Send report" }));
  expect(await inRow.findByText("Reported")).toBeTruthy();
  expect(inRow.queryByRole("button", { name: "Report" })).toBeNull();
});

it("tells the seller a reply that never reached the server failed, and keeps the editor open", async () => {
  mockManager = true;
  mount(true);
  fireEvent.click(screen.getByRole("button", { name: "Show more reviews" }));
  const row = (
    await screen.findByText("Text of 01a25518-8500-7000-8000-000000000021")
  ).closest("li");
  if (!row) throw new Error("no row");
  const inRow = within(row);

  fireEvent.click(inRow.getByRole("button", { name: "Reply" }));
  fireEvent.change(inRow.getByLabelText("Your reply"), {
    target: { value: "Thanks" },
  });
  mockFetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  fireEvent.click(inRow.getByRole("button", { name: "Save reply" }));
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Your reply wasn't saved",
        variant: "destructive",
      }),
    ),
  );
  expect(inRow.getByDisplayValue("Thanks")).toBeTruthy();
  expect(inRow.getByRole("button", { name: "Save reply" })).toHaveProperty(
    "disabled",
    false,
  );
});

it("starts the continuation again when a refresh moves the first page's boundary", async () => {
  mockManager = false;
  const view = (ids: string[]) => ({
    rating: { average: 4, count: ids.length + 1 },
    reviewCount: ids.length + 1,
    reviews: ids.map(review),
    nextCursor: `${at.getTime()}~${ids.at(-1)}`,
  });
  const { rerender } = render(
    <ProductReviews
      productId="dp_1"
      sellerName="Asha"
      managesProduct={false}
      view={view([
        "01a25518-8500-7000-8000-000000000019",
        "01a25518-8500-7000-8000-000000000020",
      ])}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Show more reviews" }));
  expect(
    await screen.findByText("Text of 01a25518-8500-7000-8000-000000000021"),
  ).toBeTruthy();

  // A new review pushes 01a25518-8500-7000-8000-000000000020 off the first page; the refresh re-renders only that page.
  rerender(
    <ProductReviews
      productId="dp_1"
      sellerName="Asha"
      managesProduct={false}
      view={view([
        "01a25518-8500-7000-8000-0000000000ff",
        "01a25518-8500-7000-8000-000000000019",
      ])}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Show more reviews" }));
  expect(
    await screen.findByText("Text of 01a25518-8500-7000-8000-000000000020"),
  ).toBeTruthy();
  expect(
    screen.getAllByText("Text of 01a25518-8500-7000-8000-000000000020"),
  ).toHaveLength(1);
  expect(
    screen.getAllByText("Text of 01a25518-8500-7000-8000-000000000021"),
  ).toHaveLength(1);
});
