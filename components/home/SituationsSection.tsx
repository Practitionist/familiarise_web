import Link from "next/link";

import { WRAP } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

import { SITUATIONS } from "./data";
import { Arrow, FOCUS, H2, TEXT_LINK } from "./ui";

export function SituationsSection() {
  return (
    <section
      aria-labelledby="situations"
      className={cn(WRAP, "pb-[clamp(3.75rem,7.5vw,7.25rem)]")}
    >
      <h2 id="situations" className={cn(H2, "mb-10")}>
        What’s going on for you?
      </h2>
      {SITUATIONS.map((group) => (
        <article
          key={group.who}
          className={cn(
            "grid gap-x-[4vw] gap-y-3.5 border-t-8 pb-10 pt-5 md:grid-cols-[1fr_3fr] md:pb-[clamp(3.25rem,4vw,5.5rem)] md:pt-[clamp(1.75rem,3vw,4rem)]",
            group.border,
          )}
        >
          <h3
            className={cn(
              "font-headline text-[clamp(1.5rem,2.4vw,3.625rem)] font-extrabold leading-tight tracking-[-0.035em]",
              group.ink,
            )}
          >
            {group.who}
          </h3>
          <div className="grid content-start gap-x-[4vw] gap-y-1.5 lg:grid-cols-[1.25fr_1fr]">
            <p className="mb-2 text-balance font-headline text-[clamp(1.875rem,3.4vw,5.5rem)] font-extrabold leading-[1.12] tracking-[-0.04em] lg:row-span-2">
              “{group.question}”
            </p>
            <ul>
              {group.worries.map((worry) => (
                <li key={worry}>
                  <Link
                    href={group.href}
                    className={cn(
                      FOCUS,
                      "flex min-h-[clamp(56px,4vw,92px)] items-center justify-between gap-2.5 border-b-[1.5px] border-[#e1dde3] py-2.5 md:text-[clamp(1.0625rem,1.15vw,1.6875rem)]",
                      group.hover,
                    )}
                  >
                    {worry}
                    <Arrow />
                  </Link>
                </li>
              ))}
            </ul>
            <Link
              href={group.href}
              className={cn(
                TEXT_LINK,
                FOCUS,
                "justify-self-start lg:col-start-2",
                group.ink,
              )}
            >
              {group.link}
            </Link>
          </div>
        </article>
      ))}
    </section>
  );
}
