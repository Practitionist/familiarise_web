"use client";

import { DetailsSection } from "@/components/explore/details/DetailsSection";
import type { WeekdayHours } from "@/lib/explore/weekly-hours";

/** The expert's usual week in the viewer's zone. Nothing when it is empty. */
export function AvailabilitySection({
  week,
  zoneLabel,
}: Readonly<{ week: readonly WeekdayHours[]; zoneLabel: string }>) {
  if (week.length === 0) return null;
  return (
    <DetailsSection
      id="availability"
      title="Usually available"
      intro="A typical week. When you book, the calendar shows the times that are still free."
    >
      <dl>
        {week.map(({ day, hours }) => (
          <div
            key={day}
            className="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-x-4 border-t-[1.5px] border-page-line py-4 last:border-b-[1.5px] md:grid-cols-[11rem_minmax(0,1fr)]"
          >
            <dt className="font-bold">{day}</dt>
            <dd className="flex flex-wrap gap-x-6 gap-y-1">
              {hours.map((range) => (
                <span key={range} className="whitespace-nowrap">
                  {range}
                </span>
              ))}
            </dd>
          </div>
        ))}
      </dl>
      <p className="mt-3 text-base text-zinc-600">Times in {zoneLabel}</p>
    </DetailsSection>
  );
}
