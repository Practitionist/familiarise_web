"use client";

import { memo, useState } from "react";
import Link from "next/link";

import { UpcomingRow } from "@/components/explore/UpcomingRow";
import { WRAP } from "@/components/marketing/Section";
import type { UpcomingProgram } from "@/lib/data/upcoming-programs";
import { cn } from "@/utils/tailwind";

import { SHELF_HEADING, TEXT_LINK } from "./styles";

/** With fewer than this, week headings would be longer than the list. */
const WEEKS_FROM = 3;
const WEEKS_SHOWN = 2;
const INDIA_OFFSET_MS = 5.5 * 60 * 60 * 1000;

const WEEK_OF = new Intl.DateTimeFormat("en-IN", {
  day: "numeric",
  month: "long",
  timeZone: "UTC",
});

/** Groups a soonest-first list by the Monday of its week in India. */
export function byWeek(programs: UpcomingProgram[]) {
  const weeks = new Map<string, UpcomingProgram[]>();
  for (const program of programs) {
    const day = new Date(Date.parse(program.startsAt) + INDIA_OFFSET_MS);
    day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
    const label = WEEK_OF.format(day);
    weeks.set(label, [...(weeks.get(label) ?? []), program]);
  }
  return [...weeks];
}

/** A phone shows the first three of a week, then the rest on request. */
function Rows({ programs }: Readonly<{ programs: UpcomingProgram[] }>) {
  const [all, setAll] = useState(false);
  const hidden = programs.length - 3;
  return (
    <>
      <ul
        className={cn(
          !all && "[&>li:nth-child(n+4)]:hidden md:[&>li:nth-child(n+4)]:block",
        )}
      >
        {programs.map((program) => (
          <UpcomingRow key={program.id} program={program} picture />
        ))}
      </ul>
      {hidden > 0 && (
        <button
          type="button"
          aria-expanded={all}
          onClick={() => setAll((now) => !now)}
          className={cn(TEXT_LINK, "mt-2 md:hidden")}
        >
          {all ? "Show fewer" : `Show ${hidden} more this week`}
        </button>
      )}
    </>
  );
}

function Weeks({ weeks }: Readonly<{ weeks: [string, UpcomingProgram[]][] }>) {
  return weeks.map(([label, programs]) => (
    <div key={label} className="mt-5">
      <h3 className="rounded-[10px] bg-page-soft px-3.5 py-2 text-base font-bold">
        Week of {label}
      </h3>
      <Rows programs={programs} />
    </div>
  ));
}

function ComingUpImpl({ programs }: Readonly<{ programs: UpcomingProgram[] }>) {
  if (programs.length === 0) return null;
  const weeks = byWeek(programs);
  const later = weeks.slice(WEEKS_SHOWN);
  const laterCount = later.reduce((sum, [, list]) => sum + list.length, 0);
  return (
    <section aria-labelledby="coming-up" className={cn(WRAP, "pb-12 pt-7")}>
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <h2 id="coming-up" className={SHELF_HEADING}>
          Coming up
        </h2>
        <Link href="#all-programs" className={TEXT_LINK}>
          Jump to all programs
        </Link>
      </div>
      {programs.length < WEEKS_FROM ? (
        <div className="mt-4 border-t-[1.5px] border-page-line">
          <Rows programs={programs} />
        </div>
      ) : (
        <>
          <Weeks weeks={weeks.slice(0, WEEKS_SHOWN)} />
          {laterCount > 0 && (
            <details className="group mt-5 border-b-[1.5px] border-page-line">
              <summary className="flex min-h-14 cursor-pointer list-none items-center justify-between gap-5 font-bold focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-page-deep [&::-webkit-details-marker]:hidden">
                Later weeks, {laterCount} more
                <span aria-hidden="true" className="text-2xl">
                  <span className="group-open:hidden">+</span>
                  <span className="hidden group-open:inline">−</span>
                </span>
              </summary>
              <Weeks weeks={later} />
            </details>
          )}
        </>
      )}
    </section>
  );
}

const ComingUp = memo(ComingUpImpl);
export default ComingUp;
