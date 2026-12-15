/**
 * The expert profile's review cards: earned stars are filled amber and the
 * rest outlined, an expert's reply reads as a callout under its review, and
 * the list carries one badge naming where reviews come from (booked
 * sessions) rather than a per-card claim.
 */

import { render, screen } from "@testing-library/react";

import Review from "@/app/explore/experts/[consultantId]/components/Review";
import { ReviewsSection } from "@/app/explore/experts/[consultantId]/components/ReviewsSection";
import type { TPublicConsultantReview } from "@/types/review";

const review = (over: Partial<TPublicConsultantReview> = {}) =>
  ({
    id: "r1",
    rating: 4,
    reviewDescription: "Clear and practical.",
    createdAt: new Date("2026-11-01T10:00:00.000Z"),
    editedAt: null,
    notCounted: false,
    replyBody: null,
    repliedAt: null,
    learnerProfile: { user: { name: "Ravi", image: null } },
    expertProfile: { user: { name: "Asha Rao" } },
    ...over,
  }) as unknown as TPublicConsultantReview;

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

describe("the reviews section badge", () => {
  const section = (reviews: TPublicConsultantReview[]) =>
    render(
      <ReviewsSection
        reviews={reviews}
        reviewTracks={{ ONE_TO_ONE: reviews.length > 0, GROUP: false }}
        reviewCount={reviews.length}
        publishedRatingOneToOne={null}
        publishedRatingGroup={null}
        ratedClientsOneToOne={reviews.length}
        ratedEventsGroup={0}
      />,
    );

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
