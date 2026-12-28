"use client";

import { useEffect, useState } from "react";

const PARTS = [
  { label: "days", seconds: 86_400, wrap: Number.POSITIVE_INFINITY },
  { label: "hours", seconds: 3_600, wrap: 24 },
  { label: "minutes", seconds: 60, wrap: 60 },
  { label: "seconds", seconds: 1, wrap: 60 },
];

const FIGURE =
  "block font-headline text-[clamp(2.875rem,6vw,5.375rem)] font-extrabold leading-none tracking-[-0.05em] tabular-nums text-page-soft";

/** Time left until the start; dashes until the browser's clock is read. */
export function Countdown({ startsAt }: Readonly<{ startsAt: string }>) {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, []);
  const left =
    now === null
      ? null
      : Math.max(0, Math.floor((Date.parse(startsAt) - now) / 1000));
  return (
    <div role="timer" aria-label="Time until the webinar">
      <p className="mb-1 font-bold">Starts in</p>
      <div className="grid grid-cols-4 gap-x-2 md:gap-x-4">
        {PARTS.map((part) => (
          <p
            key={part.label}
            className="min-w-0 border-l-[1.5px] border-white/30 pl-2 text-sm md:pl-5 md:text-base"
          >
            <b className={FIGURE}>
              {left === null
                ? "--"
                : String(Math.floor(left / part.seconds) % part.wrap).padStart(
                    2,
                    "0",
                  )}
            </b>
            {part.label}
          </p>
        ))}
      </div>
    </div>
  );
}
