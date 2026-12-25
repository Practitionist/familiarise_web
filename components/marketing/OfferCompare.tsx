import Link from "next/link";

import { cn } from "@/utils/tailwind";

import { Section } from "./Section";

const OFFERS = [
  {
    href: "/one-to-one",
    name: "One-to-one",
    who: "Just you and them",
    when: "One call",
    good: "An answer, a review, a practice round",
  },
  {
    href: "/mentorship",
    name: "Mentorship",
    who: "Just you and them",
    when: "Weeks or months",
    good: "A goal that takes time",
  },
  {
    href: "/classes",
    name: "Class",
    who: "A group",
    when: "Set dates",
    good: "Learning a subject properly",
  },
  {
    href: "/webinars",
    name: "Webinar",
    who: "A bigger room",
    when: "One session",
    good: "Getting a feel for a topic",
  },
  {
    href: "/digital-products",
    name: "Digital product",
    who: "On your own",
    when: "Whenever you like",
    good: "Something to keep and reuse",
  },
] as const;

export type OfferPath = (typeof OFFERS)[number]["href"];

/** The five ways to learn, side by side, with the current page's row marked. */
export function OfferCompare({
  current,
  title = "Which one fits you?",
  flush,
}: Readonly<{ current?: OfferPath; title?: string; flush?: boolean }>) {
  return (
    <Section title={title} flush={flush}>
      <ul>
        {OFFERS.map((offer) => (
          <li key={offer.href}>
            <Link
              href={offer.href}
              aria-current={offer.href === current ? "page" : undefined}
              className={cn(
                "group grid gap-x-5 gap-y-0.5 border-t-[1.5px] border-page-line py-5 md:grid-cols-[1.1fr_1fr_1fr_1.7fr] md:items-baseline md:py-6",
                offer.href === current &&
                  "-mx-4 rounded-2xl border-transparent bg-page-soft px-4 md:-mx-6 md:px-6",
              )}
            >
              <span className="text-xl font-bold group-hover:underline">
                {offer.name}
              </span>
              <span>{offer.who}</span>
              <span>{offer.when}</span>
              <span>{offer.good}</span>
            </Link>
          </li>
        ))}
      </ul>
    </Section>
  );
}
