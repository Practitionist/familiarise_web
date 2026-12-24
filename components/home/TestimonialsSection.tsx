import { Star } from "lucide-react";

import { SHELF, WRAP } from "@/components/marketing/Section";
import { avatarInitial } from "@/lib/data/review-privacy";
import { rowLayout } from "@/lib/explore/shelves";
import type { PublicReviewCard } from "@/schemas/public-reviews";
import { cn } from "@/utils/tailwind";

import { Marquee } from "./Marquee";
import { SectionHead, SILVER } from "./ui";

/** A second row needs enough reviews that neither row repeats the other. */
const TWO_ROWS_FROM = 16;

function TestimonialCard({
  review,
  className,
}: Readonly<{ review: PublicReviewCard; className?: string }>) {
  const learner = review.learnerProfile?.user?.name || "Anonymous";
  const expert = review.expertProfile?.user?.name;
  return (
    <figure
      className={cn(
        "flex flex-col gap-4 rounded-[20px] border border-t-2 border-[#2e2e34] border-t-[#c9c9d1] bg-[#141417] p-5 text-white md:p-[clamp(1.625rem,2vw,3rem)]",
        className,
      )}
    >
      <p className="flex gap-1">
        <span className="sr-only">{review.rating} out of 5 stars</span>
        {[1, 2, 3, 4, 5].map((n) => (
          <Star
            key={n}
            aria-hidden="true"
            className={cn(
              "h-4 w-4 fill-current",
              n > review.rating && "text-[#55555f]",
            )}
          />
        ))}
      </p>
      <blockquote className="flex-1 font-headline text-[clamp(1.1875rem,1.5vw,2.25rem)] leading-snug">
        <p className="line-clamp-6">“{review.reviewDescription?.trim()}”</p>
      </blockquote>
      <figcaption className="flex items-center gap-3 md:text-[clamp(1.0625rem,1vw,1.4375rem)]">
        <span
          aria-hidden="true"
          className="grid h-[42px] w-[42px] flex-none place-items-center rounded-full bg-gradient-to-br from-white to-[#8e8e97] font-extrabold text-[#111]"
        >
          {avatarInitial(learner)}
        </span>
        <span>
          <b className="block">{learner}</b>
          {expert && (
            <small className="block text-[0.8em] text-[#a9a9b2]">
              Session with {expert}
            </small>
          )}
        </span>
      </figcaption>
    </figure>
  );
}

export function TestimonialsSection({
  reviews,
}: Readonly<{ reviews: PublicReviewCard[] }>) {
  // Quotes the learner's own words, so a review without any has no card.
  const quoted = reviews.filter((r) => r.reviewDescription?.trim());
  const layout = rowLayout(quoted.length);
  if (layout === "none") return null;

  const cards = (list: PublicReviewCard[]) =>
    list.map((review) => (
      <TestimonialCard
        key={review.id}
        review={review}
        className="mx-2.5 w-[290px] flex-none md:w-[clamp(380px,26vw,640px)]"
      />
    ));
  const half =
    quoted.length >= TWO_ROWS_FROM ? Math.ceil(quoted.length / 2) : 0;

  const title = (
    <>
      What people said <span className={SILVER}>after their session</span>
    </>
  );
  const note = (
    <p>
      Selected reviews: the newest of 4 stars and up from learners who attended.
      Every review is on the expert’s profile.
    </p>
  );

  return (
    <section
      aria-labelledby="selected-reviews"
      className="relative isolate overflow-hidden bg-black py-[clamp(3.75rem,7.5vw,7.25rem)] text-white"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 -z-10 bg-[radial-gradient(#ffffff38_1px,transparent_1.5px)] bg-[length:24px_24px] [mask-image:radial-gradient(ellipse_75%_65%_at_50%_35%,#000_30%,transparent_80%)]"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 -z-10 bg-[radial-gradient(ellipse_55%_50%_at_50%_0,#ffffff29,transparent_70%)]"
      />
      {layout === "moving" ? (
        <Marquee
          id="selected-reviews"
          label="reviews"
          title={title}
          aside={note}
          focusRows
          rows={
            half
              ? [
                  {
                    key: "first",
                    seconds: 80,
                    items: cards(quoted.slice(0, half)),
                  },
                  {
                    key: "second",
                    seconds: 95,
                    reverse: true,
                    items: cards(quoted.slice(half)),
                  },
                ]
              : [{ key: "first", seconds: 80, items: cards(quoted) }]
          }
        />
      ) : (
        <>
          <SectionHead id="selected-reviews" dark title={title}>
            {note}
          </SectionHead>
          <div className={WRAP}>
            <div className={SHELF}>
              {quoted.map((review) => (
                <TestimonialCard
                  key={review.id}
                  review={review}
                  className="snap-center"
                />
              ))}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
