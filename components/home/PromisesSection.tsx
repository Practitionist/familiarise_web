import { WRAP } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

import { PROMISES } from "./data";
import { H2, PAD } from "./ui";

export function PromisesSection() {
  return (
    <section aria-labelledby="promises" className={cn(PAD, WRAP)}>
      <h2 id="promises" className={H2}>
        What you can count on
      </h2>
      <ul className="mt-11 grid md:grid-cols-2 md:gap-x-[4vw] [@media(min-width:1400px)]:grid-cols-4 [@media(min-width:1400px)]:gap-x-[2.4vw]">
        {PROMISES.map((promise) => (
          <li
            key={promise.title}
            className="border-t-2 border-[#17131a] py-[clamp(1.625rem,3.6vw,3rem)] md:border-t-[3px]"
          >
            <h3 className="mb-[18px] text-balance font-headline text-[clamp(1.875rem,3.2vw,4.75rem)] font-extrabold leading-[1.05] tracking-[-0.045em] [@media(min-width:1400px)]:min-h-[2.1em]">
              {promise.title}
            </h3>
            <p className="max-w-[30em] text-[clamp(1.1875rem,1.25vw,1.75rem)]">
              {promise.text}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}
