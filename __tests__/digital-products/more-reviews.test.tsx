/**
 * "Show more reviews" asks the paging route for the page after the first one,
 * with a cursor the route's schema accepts, appends it without repeating a
 * review, gives a managing viewer reply and report on the new rows, and goes
 * away on the last page.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

jest.mock("server-only", () => ({}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: jest.fn() }),
}));
jest.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: jest.fn() }),
}));
jest.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));

import { ProductReviews } from "@/components/digital-products/reviews/ProductReviews";
import { reviewCursorSchema } from "@/lib/data/digital-product-reviews";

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
const firstCursor = `${at.getTime()}~rv_20`;

const mockFetch = jest.fn(async (_url: string) => ({
  ok: true,
  status: 200,
  json: async () => ({
    data: {
      // rv_20 repeats the first page's last review; the control drops it.
      reviews: [review("rv_20"), review("rv_21")].map(({ seller, ...r }) => ({
        ...r,
        createdAt: r.createdAt.toISOString(),
        ...(mockManager ? { seller } : {}),
      })),
      nextCursor: null,
    },
  }),
}));
let mockManager = false;

beforeEach(() => {
  mockFetch.mockClear();
  // The seller's report is a responsive modal; jsdom has no media queries.
  window.matchMedia = jest.fn().mockImplementation((query: string) => ({
    matches: true,
    media: query,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
  }));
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
        reviews: [review("rv_20")],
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
    expect(await screen.findByText("Text of rv_21")).toBeTruthy();

    const url = new URL(mockFetch.mock.calls[0][0], "http://localhost");
    expect(url.pathname).toBe("/api/digital-products/dp_1/reviews");
    expect(
      reviewCursorSchema.safeParse(url.searchParams.get("cursor")).success,
    ).toBe(true);
    expect(screen.getAllByText("Text of rv_20")).toHaveLength(1);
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
