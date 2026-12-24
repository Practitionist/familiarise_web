/**
 * The Library lists the buyer's reviews of products they no longer hold, each
 * with the same edit and delete form wired to the product's review route, and
 * shows no such section when there are none. Confirming Delete sends only the
 * DELETE, and a save that never reaches the server says so and keeps the draft.
 */
import { beforeEach, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

import { productReviewSchema } from "@/schemas/digital-product-reviews";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));
const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

import { DigitalProductLibrary } from "@/components/dashboard/library/DigitalProductLibrary";

const HEADING = "Reviews of products you no longer have";
const mockFetch = vi.fn(async function (_url: string, _init?: RequestInit) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ data: { id: "rv_1", outcome: "edited" } }),
  };
});

beforeEach(() => {
  mockFetch.mockClear();
  mockToast.mockClear();
  // The report and delete dialogs are responsive modals; jsdom has no media queries.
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
  // A refunded author cannot write a new review, so the dialog promises none.
  expect(within(confirm).queryByText(/write a new one/i)).toBeNull();
  fireEvent.click(within(confirm).getByRole("button", { name: "Delete" }));
  await waitFor(() =>
    expect(mockFetch).toHaveBeenCalledWith(
      "/api/digital-products/dp_9/review",
      {
        method: "DELETE",
      },
    ),
  );
  // The confirmation's submit does not also save the form it was opened from.
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(mockFetch.mock.calls.map(([, init]) => init?.method)).toEqual([
    "PUT",
    "DELETE",
  ]);
});

it("tells the buyer a save that never reached the server failed, and keeps the draft", async () => {
  mockFetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  render(<DigitalProductLibrary products={[]} lapsedReviews={[lapsed]} />);
  const section = screen.getByRole("region", { name: HEADING });
  fireEvent.change(within(section).getByDisplayValue("Faulty file"), {
    target: { value: "Faulty file, fixed now" },
  });
  fireEvent.click(within(section).getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Your rating wasn't saved",
        variant: "destructive",
      }),
    ),
  );
  expect(
    within(section).getByDisplayValue("Faulty file, fixed now"),
  ).toBeTruthy();
  expect(within(section).getByRole("button", { name: "Save" })).toHaveProperty(
    "disabled",
    false,
  );
});

it("shows no section to a buyer with no such review", () => {
  render(<DigitalProductLibrary products={[]} lapsedReviews={[]} />);
  expect(screen.queryByText(HEADING)).toBeNull();
});
