import { WRAP } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

import { WAYS } from "./data";
import { Arrow, FOCUS_LIGHT, SectionHead, SILVER } from "./ui";

export function WaysSection() {
  return (
    <section aria-labelledby="ways" className="pt-[clamp(3rem,5vw,6rem)]">
      <SectionHead
        id="ways"
        dark
        title={
          <>
            Multiple ways to <span className={SILVER}>learn and grow</span>
          </>
        }
      >
        <p>
          Choose the format that suits what you need and how you like to learn.
        </p>
      </SectionHead>
      <div className={WRAP}>
        <ul className="grid divide-y divide-[#2c2c31] overflow-hidden rounded-3xl border border-[#2c2c31] bg-[#111113] [@media(min-width:1100px)]:grid-cols-5 [@media(min-width:1100px)]:divide-x [@media(min-width:1100px)]:divide-y-0">
          {WAYS.map((way) => (
            <li key={way.id}>
              <a
                href={`#way-${way.id}`}
                className={cn(
                  FOCUS_LIGHT,
                  "grid h-full grid-cols-[1fr_auto] gap-x-3 gap-y-1 px-5 py-[18px] transition-colors hover:bg-[#1c1c20] focus-visible:-outline-offset-4 [@media(min-width:1100px)]:flex [@media(min-width:1100px)]:flex-col [@media(min-width:1100px)]:gap-3 [@media(min-width:1100px)]:p-[clamp(1.375rem,1.9vw,2.75rem)]",
                )}
              >
                <b className="font-headline text-[clamp(1.5rem,1.9vw,2.875rem)] font-extrabold leading-[1.05] tracking-[-0.035em]">
                  {way.title}
                </b>
                <span className="text-[clamp(1rem,1vw,1.375rem)] text-[#a9a9b2]">
                  {way.line}
                </span>
                <Arrow className="col-start-2 row-span-2 row-start-1 self-center [@media(min-width:1100px)]:mt-auto [@media(min-width:1100px)]:self-start" />
              </a>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
