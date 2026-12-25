"use client";

import { Star } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { DetailsSection } from "@/components/explore/details/DetailsSection";
import { FOCUS, OUTLINE } from "@/components/explore/details/styles";
import { ExpertFace } from "@/components/explore/ExpertMiniCard";
import { BuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import type { OrgPagePerson } from "@/lib/explore/organisation-page";
import { sessionLength } from "@/lib/explore/person-lines";
import { reviewerCountLabel } from "@/lib/reviews-display";
import { cn } from "@/utils/tailwind";

const SHOWN_FIRST = 6;

function PersonRow({
  person,
  hidden,
}: Readonly<{ person: OrgPagePerson; hidden: boolean }>) {
  return (
    <li
      hidden={hidden}
      className="border-t-[1.5px] border-page-line last:border-b-[1.5px]"
    >
      <article className="grid grid-cols-[4rem_minmax(0,1fr)] items-start gap-x-4 gap-y-3 py-5 md:grid-cols-[5rem_minmax(0,1fr)_auto] md:gap-x-6">
        <ExpertFace
          name={person.name}
          image={person.image}
          className="h-16 w-16 text-2xl md:h-20 md:w-20 md:text-3xl"
        />
        <div className="min-w-0">
          <h3 className="break-words font-headline text-[1.5rem] font-extrabold leading-tight tracking-[-0.03em] md:text-[1.75rem]">
            {person.name}
          </h3>
          {person.role && <p className="break-words">{person.role}</p>}
          {person.about && (
            <p className="mt-1.5 max-w-[34em] break-words text-lg leading-snug">
              {person.about}
            </p>
          )}
          <p className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-[0.9375rem]">
            {person.years ? (
              <span>
                {person.years} {person.years === 1 ? "year’s" : "years’"}{" "}
                experience
              </span>
            ) : null}
            {person.rating !== null && (
              <span className="inline-flex items-center gap-1">
                <Star aria-hidden="true" className="h-4 w-4 fill-current" />
                {person.rating.toFixed(1)} (
                {reviewerCountLabel(person.reviewers)})
              </span>
            )}
          </p>
        </div>
        <div className="col-start-2 flex flex-wrap items-center gap-x-5 gap-y-2 md:col-start-3 md:flex-col md:items-end">
          {person.call && (
            <p className="text-lg">
              <b className="whitespace-nowrap">
                <BuyerPrice paise={person.call.pricePaise} />
              </b>{" "}
              <span className="whitespace-nowrap">
                for {sessionLength(person.call.durationInHours)}
              </span>
            </p>
          )}
          <Link
            href={`/explore/experts/${person.id}`}
            aria-label={`See profile of ${person.name}`}
            className={cn(OUTLINE, "min-h-12 whitespace-nowrap px-5 py-2")}
          >
            See profile
          </Link>
        </div>
      </article>
    </li>
  );
}

export function PeopleSection({
  people,
}: Readonly<{ people: readonly OrgPagePerson[] }>) {
  const [topic, setTopic] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  const topics = new Map<string, number>();
  for (const person of people) {
    if (person.topic) {
      topics.set(person.topic, (topics.get(person.topic) ?? 0) + 1);
    }
  }
  const matching = people.filter((p) => topic === null || p.topic === topic);
  const limit = showAll || topic !== null ? matching.length : SHOWN_FIRST;
  const shown = new Set(matching.slice(0, limit).map((p) => p.id));

  return (
    <DetailsSection
      full
      id="people"
      title={
        people.length === 1
          ? "The person you’d talk to"
          : "The people you can talk to"
      }
    >
      {topics.size > 1 && (
        <div
          role="group"
          aria-label="Show people who help with"
          className="mb-6 flex flex-wrap gap-2"
        >
          {[
            { value: null, label: "Everyone", count: people.length },
            ...[...topics].map(([name, count]) => ({
              value: name,
              label: name,
              count,
            })),
          ].map((chip) => (
            <button
              key={chip.label}
              type="button"
              aria-pressed={topic === chip.value}
              onClick={() => setTopic(chip.value)}
              className={cn(
                "min-h-12 rounded-full border-2 border-page-deep px-4 text-[0.9375rem] font-semibold",
                FOCUS,
                topic === chip.value
                  ? "bg-page-deep text-white"
                  : "text-page-deep hover:bg-page-soft",
              )}
            >
              {chip.label} ({chip.count})
            </button>
          ))}
        </div>
      )}
      {/* Everyone stays in the document, so every profile is linked from the cached page. */}
      <ul aria-live="polite">
        {people.map((person) => (
          <PersonRow
            key={person.id}
            person={person}
            hidden={!shown.has(person.id)}
          />
        ))}
      </ul>
      {shown.size < matching.length && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className={cn(OUTLINE, "mt-6")}
        >
          Show all {matching.length} people
        </button>
      )}
    </DetailsSection>
  );
}
