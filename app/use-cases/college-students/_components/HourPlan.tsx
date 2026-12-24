import { cn } from "@/utils/tailwind";

import { HOUR } from "../data";

const FILLS = [
  "bg-page-soft",
  "bg-page-deep text-white",
  "bg-page-line",
  "bg-zinc-900 text-white",
];

export function HourPlan() {
  return (
    <>
      <div aria-hidden className="mb-6 flex gap-1.5">
        {HOUR.map((part, i) => (
          <div
            key={part.title}
            style={{ flexGrow: part.minutes }}
            className={cn(
              "h-[clamp(5rem,10vw,8.75rem)] min-w-12 basis-0 whitespace-nowrap rounded-xl p-2 text-[0.8125rem] font-bold md:p-3.5 md:text-base",
              FILLS[i],
            )}
          >
            {part.minutes} min
          </div>
        ))}
      </div>
      <ol className="grid grid-cols-2 gap-6 lg:grid-cols-4">
        {HOUR.map((part) => (
          <li key={part.title}>
            <h3 className="mb-1 text-xl font-bold">{part.title}</h3>
            <p>
              <span className="sr-only">{part.minutes} minutes. </span>
              {part.text}
            </p>
          </li>
        ))}
      </ol>
    </>
  );
}
