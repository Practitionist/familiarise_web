"use client";

import { useState } from "react";

import { DetailsSection } from "@/components/explore/details/DetailsSection";
import { FOCUS, SUBTITLE } from "@/components/explore/details/styles";
import { cn } from "@/utils/tailwind";
import {
  CurriculumBody,
  type CurriculumItem,
} from "../../../components/PlanSections";

const hoursText = (hours: number) =>
  `${hours} ${hours === 1 ? "hour" : "hours"}`;

/**
 * The course in order: one button per entry, and the chosen entry below. Every
 * entry is in the document; only the chosen one shows.
 */
export function CourseContent({
  items,
  totalSessions,
}: Readonly<{
  items: CurriculumItem[] | undefined;
  totalSessions: number;
}>) {
  const [chosen, setChosen] = useState(0);
  if (!items?.length) return null;
  const ordered = [...items].sort((a, b) => a.order - b.order);
  // The course may be cut into more or fewer parts than the class has sessions.
  const word = ordered.length === totalSessions ? "Session" : "Part";
  const hours = ordered.every((item) => item.hoursAllotted)
    ? ordered.reduce((sum, item) => sum + (item.hoursAllotted ?? 0), 0)
    : 0;
  const current = Math.min(chosen, ordered.length - 1);
  return (
    <DetailsSection id="content" title="Course content" full>
      <p className="mb-4 text-zinc-600">
        {ordered.length} {word.toLowerCase()}
        {ordered.length === 1 ? "" : "s"}
        {hours > 0 && ` · ${hoursText(hours)} in total`}
        {ordered.length > 1 && `. Choose one to see what happens in it.`}
      </p>
      {ordered.length > 1 && (
        <div
          role="group"
          aria-label={`Choose a ${word.toLowerCase()}`}
          className="grid grid-cols-[repeat(auto-fill,minmax(4.25rem,1fr))] gap-1.5"
        >
          {ordered.map((item, index) => (
            <button
              key={item.id}
              type="button"
              aria-pressed={index === current}
              aria-label={`${word} ${index + 1}: ${item.title}`}
              onClick={() => setChosen(index)}
              className={cn(
                "min-h-[3.875rem] rounded-[14px] border-[1.5px] font-headline text-2xl font-extrabold leading-none",
                FOCUS,
                index === current
                  ? "border-page-deep bg-page-deep text-white"
                  : "border-page-line hover:bg-page-soft",
              )}
            >
              <span className="block font-sans text-xs font-semibold">
                {word}
              </span>
              {index + 1}
            </button>
          ))}
        </div>
      )}
      <div aria-live="polite">
        {ordered.map((item, index) => (
          <div
            key={item.id}
            hidden={index !== current}
            className="mt-5 break-words border-t-2 border-page-deep pt-4"
          >
            <p className="text-sm text-zinc-600">
              {[
                `${word} ${index + 1}`,
                item.sectionLabel,
                item.hoursAllotted ? hoursText(item.hoursAllotted) : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
            <h3 className={SUBTITLE}>{item.title}</h3>
            <CurriculumBody item={item} />
          </div>
        ))}
      </div>
    </DetailsSection>
  );
}
