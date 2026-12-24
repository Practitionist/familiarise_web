"use client";

import { useState } from "react";

import { UpcomingRow } from "@/components/explore/UpcomingRow";
import { PickerTabs } from "@/components/marketing/PickerTabs";
import { WRAP } from "@/components/marketing/Section";
import type { UpcomingProgram } from "@/lib/data/upcoming-programs";
import { rowLayout } from "@/lib/explore/shelves";
import { cn } from "@/utils/tailwind";

import { BUTTON, FOCUS, PAD, SectionHead } from "./ui";

/** Fewer rows than this are read at a glance, so there is nothing to filter. */
const FILTERS_FROM = 6;
/** How many rows a phone shows before asking for the rest. */
const PHONE_ROWS = 4;

const KINDS = [
  { label: "Everything", type: null },
  { label: "Classes", type: "class" },
  { label: "Webinars", type: "webinar" },
] as const;

const DAYS = [
  { label: "Any day", weekend: null },
  { label: "Weekdays", weekend: false },
  { label: "Weekends", weekend: true },
] as const;

const WEEKDAY = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  timeZone: "Asia/Kolkata",
});
const isWeekend = (iso: string) =>
  ["Sat", "Sun"].includes(WEEKDAY.format(new Date(iso)));

const TAB = {
  optionClassName:
    "min-h-[46px] rounded-full border-2 border-page-deep px-3.5 py-2 text-[0.9375rem] font-semibold text-page-deep md:px-[18px] md:text-base",
  selectedClassName: "bg-page-deep !text-white",
  className: "flex flex-wrap gap-1.5 md:gap-2",
};

export function UpcomingSection({
  programs,
}: Readonly<{ programs: UpcomingProgram[] }>) {
  const [kind, setKind] = useState(0);
  const [day, setDay] = useState(0);
  const [all, setAll] = useState(false);
  if (rowLayout(programs.length) === "none") return null;

  const { type } = KINDS[kind];
  const { weekend } = DAYS[day];
  const shown = programs.filter(
    (p) =>
      (type === null || p.type === type) &&
      (weekend === null || isWeekend(p.startsAt) === weekend),
  );
  const reset = () => {
    setKind(0);
    setDay(0);
  };

  return (
    <section aria-labelledby="starting-soon" className={PAD}>
      <SectionHead id="starting-soon" title="Starting soon">
        <p>Classes and webinars with a date on them, soonest first.</p>
      </SectionHead>
      <div className={WRAP}>
        {programs.length >= FILTERS_FROM && (
          <div className="mb-[22px] flex flex-wrap justify-between gap-3.5">
            <PickerTabs
              {...TAB}
              label="Kind"
              options={KINDS.map((k) => k.label)}
              selected={kind}
              onSelect={setKind}
            />
            <PickerTabs
              {...TAB}
              label="Day"
              options={DAYS.map((d) => d.label)}
              selected={day}
              onSelect={setDay}
            />
          </div>
        )}
        <p className="sr-only" aria-live="polite">
          {shown.length} listed
        </p>
        {shown.length > 0 ? (
          <ul
            className={cn(
              !all &&
                "[&>li:nth-child(n+5)]:hidden md:[&>li:nth-child(n+5)]:block",
            )}
          >
            {shown.map((program) => (
              <UpcomingRow key={program.id} program={program} />
            ))}
          </ul>
        ) : (
          <div className="border-y-[1.5px] border-page-line py-7">
            <p>Nothing matches both of those right now.</p>
            <button
              type="button"
              onClick={reset}
              className={cn(
                BUTTON,
                FOCUS,
                "mt-4 border-page-deep text-page-deep",
              )}
            >
              Show everything
            </button>
          </div>
        )}
        {shown.length > PHONE_ROWS && (
          <button
            type="button"
            aria-expanded={all}
            onClick={() => setAll((now) => !now)}
            className={cn(
              BUTTON,
              FOCUS,
              "mt-4 w-full border-page-deep text-page-deep md:hidden",
            )}
          >
            {all ? "Show fewer" : `Show all ${shown.length}`}
          </button>
        )}
      </div>
    </section>
  );
}
