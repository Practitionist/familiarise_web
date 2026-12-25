import { Star } from "lucide-react";
import Image from "next/image";
import Link from "next/link";

import { PRIMARY } from "@/components/explore/details/styles";
import { BuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import { RegistrationBadge } from "@/components/ui/registration-badge";
import {
  LEVEL_LABEL,
  nextClassStart,
  programFacts,
} from "@/lib/explore/program-facts";
import {
  isClassProgram,
  PROGRAM_COVER_PLACEHOLDER,
  programScore,
  type Program,
} from "@/lib/explore/programs";
import { reviewerCountLabel } from "@/lib/reviews-display";
import { cn } from "@/utils/tailwind";

const part = (options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat("en-IN", { ...options, timeZone: "Asia/Kolkata" });
const DAY = part({ day: "numeric" });
const MONTH = part({ month: "short" });
const CLOCK = part({ weekday: "short", hour: "numeric", minute: "2-digit" });

/** The stub's large figure: when it starts, or how long it is while no date is set. */
function stubOf(
  program: Program,
  start: Date | null,
): { above?: string; figure: string; below: string } {
  if (start) {
    return {
      above: "Starts",
      figure: DAY.format(start),
      below: MONTH.format(start),
    };
  }
  if (isClassProgram(program)) {
    const count = program.totalSessions;
    return {
      figure: String(count),
      below: count === 1 ? "session" : "sessions",
    };
  }
  const hours = program.durationInHours;
  return hours < 1
    ? { figure: String(Math.round(hours * 60)), below: "minutes" }
    : { figure: String(hours), below: hours === 1 ? "hour" : "hours" };
}

/** A class or webinar on its own expert's profile, which already says who teaches it. */
export function ProgramTicket({ program }: Readonly<{ program: Program }>) {
  const isClass = isClassProgram(program);
  const now = new Date();
  const start = isClass ? nextClassStart(program, now) : null;
  const stub = stubOf(program, start);
  const { facts, includes } = programFacts(program, now);
  const line = program.subtitle || program.description;
  const level = [LEVEL_LABEL[program.level], program.language, ...includes]
    .filter(Boolean)
    .join(" · ");
  const length = isClass ? facts[0] : "One live session";
  const star = programScore(program);
  const picture =
    program.imageUrl === PROGRAM_COVER_PLACEHOLDER ? null : program.imageUrl;

  return (
    <article className="group relative grid grid-cols-[6.5rem_minmax(0,1fr)] overflow-hidden rounded-[20px] border-[1.5px] border-page-line bg-white md:grid-cols-[8.75rem_minmax(0,1fr)]">
      <div className="relative isolate flex flex-col items-center justify-center border-r-[3px] border-dotted border-white bg-page-deep px-2 py-5 text-center text-white">
        {picture && (
          <>
            <Image
              src={picture}
              alt=""
              fill
              sizes="140px"
              className="-z-20 object-cover"
            />
            {/* Dark enough behind the words for white text on a white photo. */}
            <div className="absolute inset-0 -z-10 bg-[linear-gradient(rgb(43_3_18/0.35),rgb(43_3_18/0.66)_25%,rgb(43_3_18/0.66)_75%,rgb(43_3_18/0.35))]" />
          </>
        )}
        {stub.above && (
          <span className="text-sm font-semibold">{stub.above}</span>
        )}
        <b className="font-headline text-[clamp(2.25rem,3vw,3.25rem)] font-extrabold leading-none tracking-[-0.05em]">
          {stub.figure}
        </b>
        <span className="text-sm font-semibold">{stub.below}</span>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-3 p-4 md:p-5">
        <div className="min-w-0 flex-[3_1_15rem]">
          {program.isRegistered && (
            <div className="mb-2">
              <RegistrationBadge type={isClass ? "class" : "webinar"} compact />
            </div>
          )}
          <h3 className="break-words font-headline text-[clamp(1.375rem,1.5vw,1.875rem)] font-extrabold leading-tight tracking-[-0.03em] group-hover:underline">
            {program.title}
          </h3>
          {line && <p className="mt-1 line-clamp-2">{line}</p>}
          <p className="mt-2 text-[0.9375rem] text-zinc-600">
            {start && <>{CLOCK.format(start)} IST · </>}
            {length}
            <br />
            {level}
          </p>
          {/* The host's own score is at the top of this page. */}
          {star && !star.instructor && (
            <p className="mt-2 flex flex-wrap items-center gap-1 text-sm text-zinc-600">
              <Star
                aria-hidden="true"
                className="h-3.5 w-3.5 fill-amber-500 text-amber-500"
              />
              {star.score.toFixed(1)} ({reviewerCountLabel(star.reviewers)})
            </p>
          )}
        </div>
        <div className="flex flex-[1_1_9rem] flex-wrap items-center justify-between gap-x-4 gap-y-2.5">
          <p className="whitespace-nowrap font-headline text-[1.6875rem] font-extrabold leading-tight tracking-[-0.03em]">
            {program.pricePaise === 0 ? (
              "Free"
            ) : (
              <BuyerPrice paise={program.pricePaise} />
            )}
          </p>
          {/* Its overlay makes the whole ticket the link, and keeps prefetch. */}
          <Link
            href={`/explore/programs/plans/${isClass ? "classes" : "webinars"}/${program.id}`}
            aria-label={`View details for ${program.title}`}
            className={cn(
              PRIMARY,
              "min-h-11 whitespace-nowrap px-4 py-2 text-[0.9375rem] after:absolute after:inset-0",
            )}
          >
            View details
          </Link>
        </div>
      </div>
    </article>
  );
}
