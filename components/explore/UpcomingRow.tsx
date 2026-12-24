import Image from "next/image";
import Link from "next/link";

import { BuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import type { UpcomingProgram } from "@/lib/data/upcoming-programs";
import { LEVEL_LABEL } from "@/lib/explore/program-facts";

const DAY = new Intl.DateTimeFormat("en-IN", {
  day: "numeric",
  timeZone: "Asia/Kolkata",
});
const MONTH = new Intl.DateTimeFormat("en-IN", {
  month: "short",
  timeZone: "Asia/Kolkata",
});
const TIME = new Intl.DateTimeFormat("en-IN", {
  weekday: "short",
  hour: "numeric",
  minute: "2-digit",
  timeZone: "Asia/Kolkata",
});

function length(program: UpcomingProgram): string {
  if (program.type === "class") {
    return `Class, ${program.sessions} ${program.sessions === 1 ? "session" : "sessions"}`;
  }
  return `Webinar, ${program.hours} ${program.hours === 1 ? "hour" : "hours"}`;
}

/** One class or webinar in a "Starting soon" list. Times are in India, as everywhere before sign-in. */
export function UpcomingRow({
  program,
  picture = false,
}: Readonly<{ program: UpcomingProgram; picture?: boolean }>) {
  const starts = new Date(program.startsAt);
  const taken = program.seats - program.seatsLeft;
  return (
    <li className="border-t-[1.5px] border-page-line last:border-b-[1.5px]">
      <Link
        href={program.href}
        className="group grid grid-cols-[4.5rem_1fr] items-center gap-x-4 gap-y-2 py-5 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-page-deep lg:grid-cols-[7rem_minmax(0,2.2fr)_minmax(0,1.4fr)_minmax(0,1.2fr)_minmax(0,1fr)_7rem] lg:gap-x-8"
      >
        <time dateTime={program.startsAt} className="leading-tight">
          <span className="block font-headline text-4xl font-extrabold tracking-[-0.04em] text-page-deep md:text-5xl">
            {DAY.format(starts)}
          </span>
          <span className="block text-sm font-semibold">
            {MONTH.format(starts)}
          </span>
          <span className="block text-sm text-zinc-600">
            {TIME.format(starts)} IST
          </span>
        </time>
        <div className="flex min-w-0 items-center gap-5">
          {picture && (
            <span className="relative hidden aspect-[16/10] w-36 flex-none overflow-hidden rounded-xl bg-page-soft xl:block">
              <Image
                src={program.imageUrl}
                alt=""
                fill
                sizes="144px"
                className="object-cover"
              />
            </span>
          )}
          <div className="min-w-0">
            <h3 className="line-clamp-2 text-xl font-bold group-hover:underline md:text-2xl">
              {program.title}
            </h3>
            {program.subtitle && (
              <p className="line-clamp-2 text-base text-zinc-600">
                {program.subtitle}
              </p>
            )}
          </div>
        </div>
        <p className="col-start-2 min-w-0 text-base lg:col-start-auto">
          {program.teacher?.name && (
            <span className="block truncate font-semibold">
              {program.teacher.name}
            </span>
          )}
          {program.teacher?.headline && (
            <span className="line-clamp-1 text-zinc-600">
              {program.teacher.headline}
            </span>
          )}
        </p>
        <p className="col-start-2 text-base lg:col-start-auto">
          <span className="block font-semibold">{length(program)}</span>
          <span className="block text-zinc-600">
            {LEVEL_LABEL[program.level]} · {program.language}
          </span>
        </p>
        <div className="col-start-2 text-base lg:col-start-auto">
          <span className="block">
            {program.seatsLeft === 0
              ? "Full"
              : `${program.seatsLeft} of ${program.seats} seats left`}
          </span>
          <span
            aria-hidden="true"
            className="mt-1.5 block h-1.5 max-w-48 overflow-hidden rounded-full bg-page-soft"
          >
            <span
              className="block h-full bg-page-deep"
              style={{
                width: `${(taken / Math.max(1, program.seats)) * 100}%`,
              }}
            />
          </span>
        </div>
        <p className="col-start-2 whitespace-nowrap text-2xl font-bold lg:col-start-auto lg:text-right">
          {program.pricePaise === 0 ? (
            "Free"
          ) : (
            <BuyerPrice paise={program.pricePaise} />
          )}
        </p>
      </Link>
    </li>
  );
}
