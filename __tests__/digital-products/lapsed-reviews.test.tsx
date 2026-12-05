/**
 * The Library lists the buyer's reviews of products they no longer hold, each
 * with the same edit and delete form wired to the product's review route, and
 * shows no such section when there are none.
 */
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

import { productReviewSchema } from "@/schemas/digital-product-reviews";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: jest.fn() }),
}));
jest.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: jest.fn() }),
}));

import { DigitalProductLibrary } from "@/components/dashboard/library/DigitalProductLibrary";

const HEADING = "Reviews of products you no longer have";
const mockFetch = jest.fn(async (_url: string, _init?: RequestInit) => ({
  ok: true,
  status: 200,
  json: async () => ({ data: { id: "rv_1", outcome: "edited" } }),
}));

beforeEach(() => {
  mockFetch.mockClear();
  // The report and delete dialogs are responsive modals; jsdom has no media queries.
  window.matchMedia = jest.fn().mockImplementation((query: string) => ({
    matches: true,
    media: query,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
  }));
  global.fetch = mockFetch as unknown as typeof fetch;
});

const lapsed = {
  productId: "dp_9",
  title: "Old guide",
  review: { rating: 2, body: "Faulty file", removed: false },
  canReview: true,
};

it("lists a refunded author's review with its edit and delete form", async () => {
  render(<DigitalProductLibrary products={[]} lapsedReviews={[lapsed]} />);
  const section = screen.getByRole("region", { name: HEADING });
  expect(within(section).getByText("Old guide")).toBeTruthy();
  expect(within(section).getByDisplayValue("Faulty file")).toBeTruthy();
  expect(within(section).getByLabelText("2 stars")).toHaveProperty(
    "checked",
    true,
  );

  fireEvent.click(within(section).getByLabelText("4 stars"));
  fireEvent.click(within(section).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
  const [url, init] = mockFetch.mock.calls[0];
  expect(url).toBe("/api/digital-products/dp_9/review");
  expect(init?.method).toBe("PUT");
  expect(productReviewSchema.parse(JSON.parse(String(init?.body)))).toEqual({
    rating: 4,
    body: "Faulty file",
  });

  fireEvent.click(within(section).getByRole("button", { name: "Delete" }));
  const confirm = await screen.findByRole("dialog");
  fireEvent.click(within(confirm).getByRole("button", { name: "Delete" }));
  await waitFor(() =>
    expect(mockFetch).toHaveBeenCalledWith(
      "/api/digital-products/dp_9/review",
      {
        method: "DELETE",
      },
    ),
  );
});

it("shows no section to a buyer with no such review", () => {
  render(<DigitalProductLibrary products={[]} lapsedReviews={[]} />);
  expect(screen.queryByText(HEADING)).toBeNull();
});
