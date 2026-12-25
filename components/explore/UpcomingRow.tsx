import Image from "next/image";
import Link from "next/link";

import { BuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import type { UpcomingProgram } from "@/lib/data/upcoming-programs";
import { LEVEL_LABEL } from "@/lib/explore/program-facts";
import { PROGRAM_COVER_PLACEHOLDER } from "@/lib/explore/programs";

const DAY = new Intl.DateTimeFormat("en-IN", {
  day: "numeric",
  timeZone: "Asia/Kolkata",
});
const WEEKDAY = new Intl.DateTimeFormat("en-IN", {
  weekday: "short",
  timeZone: "Asia/Kolkata",
});
const MONTH = new Intl.DateTimeFormat("en-IN", {
  month: "short",
  timeZone: "Asia/Kolkata",
});
const TIME = new Intl.DateTimeFormat("en-IN", {
  hour: "numeric",
  minute: "2-digit",
  timeZone: "Asia/Kolkata",
});

function length(program: UpcomingProgram): string | null {
  const [count, unit] =
    program.type === "class"
      ? [program.sessions, "session"]
      : [program.hours, "hour"];
  if (!count) return null;
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** One class or webinar in a "Starting soon" list. Times are in India, as everywhere before sign-in. */
export function UpcomingRow({
  program,
  picture = false,
}: Readonly<{ program: UpcomingProgram; picture?: boolean }>) {
  const starts = new Date(program.startsAt);
  const taken = program.seats - program.seatsLeft;
  const showPicture = picture && program.imageUrl !== PROGRAM_COVER_PLACEHOLDER;
  const size = length(program);
  return (
    <li className="border-b-[1.5px] border-page-line">
      <Link
        href={program.href}
        className="group grid grid-cols-[5.5rem_minmax(0,1fr)] items-center gap-x-4 gap-y-2 py-4 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-page-deep md:grid-cols-[7rem_minmax(0,1.8fr)_minmax(0,1fr)_8.5rem] md:gap-x-5 xl:grid-cols-[7rem_minmax(0,1.9fr)_minmax(0,1.2fr)_minmax(0,.9fr)_minmax(0,1fr)_8rem]"
      >
        <time
          dateTime={program.startsAt}
          className="row-span-5 self-start whitespace-nowrap leading-tight md:row-span-3 md:self-center xl:row-span-1"
        >
          <span className="block font-headline text-4xl font-extrabold tracking-[-0.05em] text-page-deep md:text-5xl">
            {DAY.format(starts)}
          </span>
          <span className="block text-sm font-semibold">
            {WEEKDAY.format(starts)}, {MONTH.format(starts)}
          </span>
          <span className="block text-sm text-zinc-600">
            {TIME.format(starts)} IST
          </span>
        </time>
        <div className="flex min-w-0 items-center gap-5 md:row-span-3 xl:row-span-1">
          {showPicture && (
            <span className="relative hidden aspect-[16/10] w-32 flex-none overflow-hidden rounded-xl bg-page-soft md:block [@media(min-width:1700px)]:w-44">
              <Image
                src={program.imageUrl}
                alt=""
                fill
                sizes="176px"
                className="object-cover"
              />
            </span>
          )}
          <div className="min-w-0">
            <h3 className="line-clamp-2 font-headline text-xl font-extrabold leading-tight tracking-[-0.03em] group-hover:underline md:text-2xl">
              {program.title}
            </h3>
            {program.subtitle && (
              <p className="line-clamp-2 text-sm text-zinc-600">
                {program.subtitle}
              </p>
            )}
          </div>
        </div>
        <p className="col-start-2 min-w-0 text-sm md:col-start-3 xl:col-start-auto">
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
        <p className="col-start-2 text-sm md:col-start-3 xl:col-start-auto">
          <span className="block font-semibold">
            {program.type === "class" ? "Class" : "Webinar"}
            {size && `, ${size}`}
          </span>
          <span className="block text-zinc-600">
            {LEVEL_LABEL[program.level]} · {program.language}
          </span>
        </p>
        <div className="col-start-2 text-sm md:col-start-3 xl:col-start-auto">
          <span className="block">
            {program.seatsLeft === 0
              ? "Full"
              : `${program.seatsLeft} of ${program.seats} seats left`}
          </span>
          <span
            aria-hidden="true"
            className="mt-1.5 hidden h-2 max-w-48 overflow-hidden rounded-full bg-zinc-200 xl:block"
          >
            <span
              className="block h-full bg-page-deep"
              style={{
                width: `${(taken / Math.max(1, program.seats)) * 100}%`,
              }}
            />
          </span>
        </div>
        <p className="col-start-2 flex items-center justify-between gap-3 md:col-start-4 md:row-span-3 md:row-start-1 md:flex-col md:items-end md:justify-center md:gap-1 xl:col-start-6 xl:row-span-1">
          <span className="whitespace-nowrap font-headline text-2xl font-extrabold md:text-3xl">
            {program.pricePaise === 0 ? (
              "Free"
            ) : (
              <BuyerPrice paise={program.pricePaise} />
            )}
          </span>
          <span className="whitespace-nowrap text-sm font-bold underline underline-offset-4">
            View details
          </span>
        </p>
      </Link>
    </li>
  );
}
