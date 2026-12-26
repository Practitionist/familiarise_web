import Link from "next/link";

import { PRIMARY } from "@/components/explore/details/styles";
import { BuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import type {
  OrgProgram,
  OrgProgramKind,
} from "@/lib/explore/organisation-page";
import { cn } from "@/utils/tailwind";

const part = (options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat("en-IN", { ...options, timeZone: "Asia/Kolkata" });
const DAY = part({ day: "numeric" });
const MONTH = part({ month: "short" });
const CLOCK = part({ weekday: "short", hour: "numeric", minute: "2-digit" });

const KIND_WORD: Record<OrgProgramKind, string> = {
  class: "Class",
  webinar: "Webinar",
  mentorship: "Mentorship",
  call: "One-to-one call",
};

const FIGURE =
  "font-headline text-[clamp(2.25rem,3vw,3.25rem)] font-extrabold leading-none tracking-[-0.05em]";

/** One of the organisation's own plans: when or how long on the stub, then who, what and the price. */
export function PlanTicket({ program }: Readonly<{ program: OrgProgram }>) {
  const { startsAt, kind } = program;
  return (
    <article className="group relative grid grid-cols-[6rem_minmax(0,1fr)] overflow-hidden rounded-[20px] border-[1.5px] border-page-line bg-white md:grid-cols-[8.75rem_minmax(0,1fr)]">
      <div className="flex flex-col items-center justify-center border-r-[3px] border-dotted border-white bg-page-deep px-2 py-5 text-center text-white">
        {startsAt && <span className="text-sm font-semibold">Starts</span>}
        <b className={FIGURE}>
          {startsAt ? DAY.format(startsAt) : program.figure}
        </b>
        <span className="text-sm font-semibold">
          {startsAt ? MONTH.format(startsAt) : program.unit}
        </span>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-3 p-4 md:p-5">
        <div className="min-w-0 flex-[3_1_15rem]">
          <p className="text-[0.9375rem] font-semibold text-page-deep">
            {KIND_WORD[kind]}
            {program.who && ` with ${program.who}`}
          </p>
          <h3 className="break-words font-headline text-[clamp(1.375rem,1.5vw,1.875rem)] font-extrabold leading-tight tracking-[-0.03em] group-hover:underline">
            {program.title}
          </h3>
          {program.line && <p className="mt-1 line-clamp-2">{program.line}</p>}
          <p className="mt-2 text-[0.9375rem] text-zinc-600">
            {startsAt && (
              <>
                {CLOCK.format(startsAt)} IST
                <br />
              </>
            )}
            {program.facts}
          </p>
        </div>
        <div className="flex flex-[1_1_9rem] flex-wrap items-center justify-between gap-x-4 gap-y-2.5 lg:flex-col lg:items-end">
          <p className="whitespace-nowrap font-headline text-[1.6875rem] font-extrabold leading-tight tracking-[-0.03em]">
            {program.pricePaise === 0 ? (
              "Free"
            ) : (
              <BuyerPrice paise={program.pricePaise} />
            )}
          </p>
          {/* Its overlay makes the whole ticket the link. */}
          <Link
            href={program.href}
            aria-label={`View details for ${program.title}`}
            className={cn(
              PRIMARY,
              "min-h-12 whitespace-nowrap px-4 py-2 text-[0.9375rem] after:absolute after:inset-0",
            )}
          >
            View details
          </Link>
        </div>
      </div>
    </article>
  );
}
