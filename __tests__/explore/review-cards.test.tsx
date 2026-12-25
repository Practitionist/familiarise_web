/**
 * The expert profile's review cards: earned stars are filled amber and the
 * rest outlined, an expert's reply reads as a callout under its review, and
 * the list carries one badge naming where reviews come from (booked
 * sessions) rather than a per-card claim.
 */

import { describe, expect, it, vi, type Mock } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import Review from "@/app/explore/experts/[expertId]/components/Review";
import { ReviewsSection } from "@/app/explore/experts/[expertId]/components/ReviewsSection";
import type { TPublicExpertReview } from "@/types/review";
import {
  publicReviewsQuerySchema,
  type PublicReviewsSource,
} from "@/schemas/public-reviews";
import { CreateReportSchema } from "@/schemas/moderation";
import { reviewReportBody } from "@/components/reviews/ReportReviewDialog";
import { publicScoreCaption } from "@/lib/reviews-display";

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

const review = (over: Partial<TPublicExpertReview> = {}) =>
  ({
    id: "r1",
    rating: 4,
    reviewDescription: "Clear and practical.",
    createdAt: new Date("2026-11-01T10:00:00.000Z"),
    editedAt: null,
    notCounted: false,
    engagement: null,
    replyBody: null,
    repliedAt: null,
    learnerProfile: { user: { name: "Ravi" } },
    expertProfile: { user: { name: "Asha Rao" } },
    ...over,
  }) as unknown as TPublicExpertReview;

it("fills the earned stars amber and leaves the rest outlined", () => {
  render(<Review {...review({ rating: 3 })} />);
  const stars = screen.getByRole("img", { name: "3 out of 5 stars" });
  const icons = Array.from(stars.querySelectorAll("svg"));
  expect(icons).toHaveLength(5);
  expect(
    icons.map((icon) => icon.classList.contains("fill-amber-500")),
  ).toEqual([true, true, true, false, false]);
});

it("shows the expert's reply as a callout under the review", () => {
  render(
    <Review
      {...review({
        replyBody: "Thanks, Ravi.",
        repliedAt: new Date("2026-11-02T10:00:00.000Z"),
      })}
    />,
  );
  const reply = screen.getByText("Thanks, Ravi.").parentElement;
  expect(reply).toHaveClass("border-l-2");
  expect(reply).toHaveTextContent("Reply from Asha Rao");
});

const breakdown = { 5: 2, 4: 0, 3: 0, 2: 0, 1: 0 };
const EXPERT_ID = "0190a000-0000-7000-8000-000000000001";
const section = (
  reviews: TPublicExpertReview[],
  over: {
    nextCursor?: string | null;
    viewerSignedIn?: boolean;
    publishedRating?: number | null;
    ratedReviewerCount?: number;
    source?: PublicReviewsSource;
    withheld?: number;
  } = {},
) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ReviewsSection
        source={over.source ?? { expertId: EXPERT_ID }}
        firstPage={{ reviews, nextCursor: over.nextCursor ?? null }}
        summary={{ breakdown }}
        viewerSignedIn={over.viewerSignedIn ?? false}
        reviewCount={reviews.length}
        withheld={over.withheld}
        publishedRating={over.publishedRating ?? null}
        ratedReviewerCount={over.ratedReviewerCount ?? reviews.length}
      />
    </QueryClientProvider>,
  );

describe("the reviews section badge", () => {
  it("names booked sessions once for the whole list, without claiming verification", () => {
    section([review(), review({ id: "r2" })]);
    const badges = screen.getAllByRole("link", {
      name: "Reviews from booked sessions",
    });
    expect(badges).toHaveLength(1);
    expect(badges[0]).toHaveAttribute("href", "/reviews-policy");
    expect(screen.queryByText(/verified session/i)).toBeNull();
  });

  it("shows no badge before there is a review", () => {
    section([]);
    expect(
      screen.queryByRole("link", { name: "Reviews from booked sessions" }),
    ).toBeNull();
  });
});

describe("the reviews section", () => {
  it("labels the reviewer count and the review count so they cannot be confused", () => {
    section([review(), review({ id: "r2" }), review({ id: "r3" })], {
      publishedRating: 4.62,
      ratedReviewerCount: 6,
    });
    expect(screen.getByText("4.6")).toBeInTheDocument();
    expect(
      screen.getByText("from 6 reviewers · 3 reviews"),
    ).toBeInTheDocument();
  });

  it("says there are not enough ratings yet below the gate, never 0.0", () => {
    section([review()], { publishedRating: null, ratedReviewerCount: 1 });
    expect(screen.getByText("Not enough ratings yet")).toBeInTheDocument();
    expect(screen.queryByText("0.0")).toBeNull();
  });

  it("shows the star breakdown it is given and says scores count paid sessions only", () => {
    section([review(), review({ id: "r2" })]);
    expect(screen.getByLabelText("5 stars: 2")).toBeInTheDocument();
    expect(screen.getByLabelText("1 stars: 0")).toBeInTheDocument();
    expect(
      screen.getByText(/Scores count paid sessions only/),
    ).toBeInTheDocument();
  });

  it.each<[string, PublicReviewsSource]>([
    ["an expert's profile", { expertId: EXPERT_ID }],
    [
      "a webinar page",
      { webinarPlanId: "0190a000-0000-7000-8000-0000000000b1" },
    ],
    ["a class page", { classPlanId: "0190a000-0000-7000-8000-0000000000c1" }],
  ])(
    "on %s asks for the page after the cursor with a query the route accepts, and appends it",
    async (_where, source) => {
      const cursor = "1765357200000~0190a000-0000-7000-8000-0000000000aa";
      // jsdom has no Response; an untyped Mock stands in for fetch, as in the other UI suites.
      const fetchMock: Mock = vi.fn(async function (_url: string) {
        return {
          ok: true,
          json: async () => ({
            data: [{ ...review({ id: "r3" }), reviewDescription: "Page two." }],
            nextCursor: null,
          }),
        };
      });
      global.fetch = fetchMock;
      section([review()], { nextCursor: cursor, source });
      fireEvent.click(
        screen.getByRole("button", { name: "Show more reviews" }),
      );
      await waitFor(() => expect(screen.getByText("Page two.")).toBeVisible());
      const url = new URL(
        String(fetchMock.mock.calls[0][0]),
        "https://familiarise.test",
      );
      expect(url.pathname).toBe("/api/user/reviews");
      const parsed = publicReviewsQuerySchema.safeParse({
        expertId: url.searchParams.get("expertId"),
        webinarPlanId: url.searchParams.get("webinarPlanId"),
        classPlanId: url.searchParams.get("classPlanId"),
        search: url.searchParams.get("search"),
        cursor: url.searchParams.get("cursor"),
      });
      expect(parsed.success && parsed.data).toMatchObject({
        ...source,
        cursor,
      });
      expect(
        screen.queryByRole("button", { name: "Show more reviews" }),
      ).toBeNull();
    },
  );

  it("offers a signed-out viewer only the sign-in link from a card's menu", async () => {
    section([review()]);
    const trigger = screen.getByRole("button", { name: "Review options" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
    expect(
      await screen.findByRole("menuitem", { name: "Sign in to report" }),
    ).toHaveAttribute("href", expect.stringContaining("/auth/signin"));
  });

  it("offers a signed-in viewer Report on a plan page's card", async () => {
    section([review()], {
      viewerSignedIn: true,
      source: { webinarPlanId: "0190a000-0000-7000-8000-0000000000b1" },
    });
    const trigger = screen.getByRole("button", { name: "Review options" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
    expect(
      await screen.findByRole("menuitem", { name: "Report" }),
    ).toBeInTheDocument();
  });

  it("on a plan page counts only the listed reviews and says how many anonymous ones are withheld", () => {
    section([review(), review({ id: "r2" })], {
      withheld: 1,
      source: { classPlanId: "0190a000-0000-7000-8000-0000000000c1" },
    });
    expect(
      screen.getByRole("heading", { name: "Reviews (2)" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "1 anonymous review is not listed until 5 reviewers have rated this.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Been to a session? Say how it went."),
    ).toBeNull();
  });

  it("on a plan page with no review yet says how attendees review it", () => {
    section([], {
      source: { classPlanId: "0190a000-0000-7000-8000-0000000000c1" },
    });
    expect(
      screen.getByText("Been to a session? Say how it went."),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Attendees can review it from their booking."),
    ).toBeInTheDocument();
  });
});

it("sends a review report the report route's schema accepts", () => {
  const parsed = CreateReportSchema.safeParse(
    reviewReportBody("0190a000-0000-7000-8000-0000000000aa", "OFF_TOPIC", "  "),
  );
  expect(parsed.success && parsed.data).toEqual({
    type: "REVIEW",
    reviewId: "0190a000-0000-7000-8000-0000000000aa",
    reason: "OFF_TOPIC",
  });
});

it("takes the avatar initial by code point, so a letter outside the BMP stays whole", () => {
  render(
    <Review {...review({ learnerProfile: { user: { name: "𠮷野 S." } } })} />,
  );
  expect(screen.getByText("𠮷")).toBeInTheDocument();
});

describe("the score caption on the expert card and the details sheet", () => {
  it.each([
    ["no counted reviewer", 0],
    ["1 to 4 counted reviewers", 3],
  ])("says there are not enough ratings yet with %s", (_case, reviewers) => {
    expect(publicScoreCaption(null, reviewers)).toBe("Not enough ratings yet");
  });

  it("names the reviewers a published score rests on", () => {
    expect(publicScoreCaption(4.6, 6)).toBe("6 reviewers");
  });
});
