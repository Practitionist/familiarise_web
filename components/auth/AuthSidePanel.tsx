import { Star } from "lucide-react";
import Image from "next/image";
import type { CSSProperties } from "react";

import { AuthLogo } from "@/components/auth/AuthPage";
import { PALETTES } from "@/components/marketing/palettes";
import { getFeaturedReviews } from "@/lib/data/home";

const HEADLINES = {
  signin: {
    title: "Good to see you again.",
    subtitle: "Your sessions, messages and files are where you left them.",
    payNote: "",
  },
  signup: {
    title: "Learn from people who do the work.",
    subtitle: "Free to join. You pay only for what you book.",
    payNote: " Joining is free.",
  },
} as const;

const facts = (payNote: string) => [
  [
    "Learn live",
    "Ask your questions in one-to-one calls, classes and webinars, and get answers there and then.",
  ],
  [
    "People we have checked",
    "Our team reviews every expert’s profile and documents before they are listed.",
  ],
  [
    "Pay safely",
    `You pay through Razorpay and see the total before you pay.${payNote}`,
  ],
];

const PANEL_COLOURS = {
  "--page-deep": PALETTES.navy.deep,
  "--page-soft": PALETTES.cobalt.soft,
  "--page-line": PALETTES.cobalt.line,
} as CSSProperties;

type PanelReview = {
  text: string;
  rating: number;
  author: string;
  expert: string | null;
  edited: boolean;
};

/** The newest selected review (4 stars and up) with text, or null; never blocks the auth form. */
async function pickReview(): Promise<PanelReview | null> {
  let reviews: Awaited<ReturnType<typeof getFeaturedReviews>>;
  try {
    reviews = await getFeaturedReviews();
  } catch {
    return null;
  }
  const review = reviews.find((r) => r.reviewDescription?.trim());
  if (!review?.reviewDescription) return null;
  return {
    text: review.reviewDescription.trim(),
    rating: review.rating,
    author: review.learnerProfile?.user?.name || "A Familiarise learner",
    expert: review.expertProfile?.user?.name ?? null,
    edited: Boolean(review.editedAt),
  };
}

export async function AuthSidePanel({
  variant,
}: Readonly<{ variant: keyof typeof HEADLINES }>) {
  const headline = HEADLINES[variant];
  const review = await pickReview();

  return (
    <aside
      aria-label="About Familiarise"
      style={PANEL_COLOURS}
      className="hidden flex-col justify-between gap-6 bg-page-soft px-12 py-7 text-page-deep lg:flex [@media(min-width:1700px)]:px-16"
    >
      <div>
        <AuthLogo />
      </div>

      <div>
        <p className="text-balance font-headline text-[clamp(2.25rem,3.6vw,4rem)] font-extrabold leading-[1.05] tracking-[-0.04em]">
          {headline.title}
        </p>
        <p className="mt-4 max-w-[30em] text-lg">{headline.subtitle}</p>
        <Image
          src="/images/marketing/table.webp"
          alt="Two people talking across a table with a notebook and coffee"
          width={1200}
          height={800}
          sizes="(min-width: 1024px) 50vw, 1px"
          className="mt-8 aspect-[16/7] w-full rounded-2xl object-cover [@media(max-height:1000px)]:mt-5 [@media(max-height:1000px)]:aspect-[16/5]"
        />
      </div>

      <div>
        <ul className="divide-y divide-page-line border-y border-page-line">
          {facts(headline.payNote).map(([term, detail]) => (
            <li
              key={term}
              className="grid gap-x-6 py-3 xl:grid-cols-[11rem_1fr]"
            >
              <span className="font-bold">{term}</span>
              <span>{detail}</span>
            </li>
          ))}
        </ul>

        {review ? (
          <figure aria-labelledby="auth-selected-review" className="mt-5">
            <div className="flex flex-wrap items-center gap-3">
              <p id="auth-selected-review" className="font-bold">
                Selected reviews
              </p>
              <div
                className="flex gap-0.5"
                role="img"
                aria-label={`Rated ${review.rating} out of 5`}
              >
                {Array.from({ length: 5 }, (_, i) => (
                  <Star
                    key={i}
                    aria-hidden="true"
                    className={
                      i < review.rating
                        ? "h-4 w-4 fill-current"
                        : "h-4 w-4 opacity-30"
                    }
                  />
                ))}
              </div>
            </div>
            <blockquote className="mt-2 line-clamp-4 break-words">
              &ldquo;{review.text}&rdquo;
            </blockquote>
            <figcaption className="mt-2 text-[0.9375rem]">
              <span className="font-bold">{review.author}</span>
              {review.expert ? ` · Session with ${review.expert}` : null}
              {review.edited ? " · Edited" : null}
            </figcaption>
          </figure>
        ) : (
          <p className="mt-4 text-[0.9375rem]">
            Reviews come only from people who booked a session that took place.
          </p>
        )}
      </div>
    </aside>
  );
}
