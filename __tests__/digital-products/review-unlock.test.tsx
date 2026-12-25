/**
 * The rating form unlocks in the same mounted view once the buyer first plays
 * or downloads a file, on the product page's owned panel and in the Library:
 * the surface re-reads its eligibility, and a failed play re-reads nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "buyer_1" } } }),
}));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

import { ProductPurchasePanel } from "@/app/explore/products/[slug]/ProductPurchasePanel";
import {
  BuyerRatingForm,
  BuyerReviewProvider,
} from "@/components/digital-products/reviews/BuyerFilesWithReview";
import { DigitalProductLibrary } from "@/components/dashboard/library/DigitalProductLibrary";
import { REVIEW_NOT_OPENED_TEXT } from "@/lib/digital-products/review-display";

const REVIEW_URL = "/api/digital-products/dp_1/review";
const PLAY_URL = "/api/digital-products/dp_1/assets/as_9/play";
const video = {
  id: "as_9",
  name: "Lesson 1.mp4",
  sizeBytes: 1000,
  video: { durationSeconds: 60 },
  downloadable: false,
  badge: null,
  updatedAt: null,
  sectionId: null,
};
const pdf = {
  id: "as_2",
  name: "Guide.pdf",
  sizeBytes: 1000,
  video: null,
  downloadable: true,
  badge: null,
  updatedAt: null,
  sectionId: null,
};

/** The server's answers: the play grant, and the eligibility a re-read finds. */
let playOk = true;
/** Eligibility answers that fail before the ready one: a status code, or a rejected fetch. */
let reviewFailures: (number | "reject")[] = [];
const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url === PLAY_URL) {
    return playOk
      ? {
          ok: true,
          status: 200,
          json: async () => ({
            url: "https://r2/products/as_9.mp4?sig=1",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }),
        }
      : { ok: false, status: 500, json: async () => ({ error: "Internal" }) };
  }
  if (url === REVIEW_URL) {
    const failure = reviewFailures.shift();
    if (failure === "reject") throw new TypeError("Failed to fetch");
    if (failure) {
      return { ok: false, status: failure, json: async () => ({}) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ data: { review: null, canReview: true } }),
    };
  }
  throw new Error(`unexpected fetch ${url}`);
});

// jsdom cannot follow a download link; the click is what the page sees.
const stopNavigation = (event: MouseEvent) => {
  if ((event.target as Element | null)?.closest("a")) event.preventDefault();
};

beforeEach(() => {
  playOk = true;
  reviewFailures = [];
  // The report and delete dialogs are responsive modals; jsdom has no media queries.
  window.matchMedia = vi.fn().mockImplementation(function (query: string) {
    return {
      matches: true,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
  });
  mockFetch.mockClear();
  global.fetch = mockFetch as unknown as typeof fetch;
  document.addEventListener("click", stopNavigation);
});
afterEach(() => document.removeEventListener("click", stopNavigation));

const unopened = { review: null, canReview: false };

const surfaces = {
  "the product page's owned panel": (paid: boolean) => (
    <BuyerReviewProvider productId="dp_1" review={unopened}>
      <ProductPurchasePanel
        productId="dp_1"
        slug="guide-1"
        title="Guide"
        quote={null}
        viewer={{
          kind: "owned",
          libraryHref: null,
          free: !paid,
          refundable: paid,
          files: [video, pdf],
          removed: [],
          sections: [],
        }}
      />
      <BuyerRatingForm productId="dp_1" />
    </BuyerReviewProvider>
  ),
  "the Library card": (paid: boolean) => (
    <DigitalProductLibrary
      products={[
        {
          purchaseId: "dpp_1",
          productId: "dp_1",
          slug: "guide-1",
          title: "Guide",
          category: "DOCUMENT",
          coverImagePath: null,
          creatorName: "Asha",
          purchasedAt: new Date("2026-12-01T00:00:00Z"),
          free: !paid,
          refundable: paid,
          takenDown: false,
          updated: false,
          files: [video, pdf],
          removed: [],
          sections: [],
          ...unopened,
        },
      ]}
      lapsedReviews={[]}
    />
  ),
};

/** The Library keeps a product's files folded until asked. */
const show = (ui: Parameters<typeof render>[0]) => {
  render(ui);
  const folded = screen.queryByRole("button", { name: /2 files/ });
  if (folded) fireEvent.click(folded);
};

describe.each(Object.entries(surfaces))("%s", (_name, mount) => {
  it("unlocks the form after the first play succeeds", async () => {
    show(mount(false));
    expect(screen.getByText(REVIEW_NOT_OPENED_TEXT)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Play Lesson 1.mp4" }));
    expect(await screen.findByText("Rate this product")).toBeTruthy();
    expect(mockFetch).toHaveBeenCalledWith(REVIEW_URL, expect.anything());
    expect(screen.queryByText(REVIEW_NOT_OPENED_TEXT)).toBeNull();
  });

  it("unlocks the form after the first download, confirmed while the refund window is open", async () => {
    show(mount(true));
    fireEvent.click(screen.getByLabelText("Download Guide.pdf"));
    fireEvent.click(await screen.findByRole("link", { name: "Download" }));
    expect(
      await screen.findByText("Rate this product", {}, { timeout: 4_000 }),
    ).toBeTruthy();
    expect(mockFetch).not.toHaveBeenCalledWith(PLAY_URL, expect.anything());
  });

  it("keeps the form locked and re-reads nothing when the first play fails", async () => {
    playOk = false;
    show(mount(false));
    fireEvent.click(screen.getByRole("button", { name: "Play Lesson 1.mp4" }));
    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith(PLAY_URL, expect.anything()),
    );
    await screen.findByText("Something went wrong. Try again.");
    expect(mockFetch).not.toHaveBeenCalledWith(REVIEW_URL, expect.anything());
    expect(screen.getByText(REVIEW_NOT_OPENED_TEXT)).toBeTruthy();
  });
});

it("downloads straight through once the window is closed, and still re-reads", async () => {
  show(surfaces["the Library card"](false));
  fireEvent.click(screen.getByLabelText("Download Guide.pdf"));
  expect(
    await screen.findByText("Rate this product", {}, { timeout: 4_000 }),
  ).toBeTruthy();
});

describe("a failed eligibility re-read is tried again inside the window", () => {
  it.each([
    ["a 500", 500],
    ["a rejected fetch", "reject"],
  ] as const)(
    "after a download, %s then a ready answer unlocks",
    async (_case, failure) => {
      reviewFailures = [failure];
      show(surfaces["the Library card"](false));
      fireEvent.click(screen.getByLabelText("Download Guide.pdf"));
      expect(
        await screen.findByText("Rate this product", {}, { timeout: 4_000 }),
      ).toBeTruthy();
    },
  );

  it("after a play, a 503 then a ready answer unlocks", async () => {
    reviewFailures = [503];
    show(surfaces["the product page's owned panel"](false));
    fireEvent.click(screen.getByRole("button", { name: "Play Lesson 1.mp4" }));
    expect(
      await screen.findByText("Rate this product", {}, { timeout: 4_000 }),
    ).toBeTruthy();
  });
});
