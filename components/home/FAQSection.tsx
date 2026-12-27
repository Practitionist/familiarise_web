import { WRAP } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

import { FAQ_ITEMS } from "./data";
import { FOCUS, H2 } from "./ui";

/** Native disclosure, so every answer is in the HTML and works without scripts. */
export function FAQSection() {
  return (
    <section
      aria-labelledby="questions"
      className={cn(
        WRAP,
        "grid items-start gap-x-[6vw] gap-y-8 pt-[clamp(3.75rem,7.5vw,7.25rem)] md:grid-cols-[1fr_2fr]",
      )}
    >
      <h2 id="questions" className={cn(H2, "md:sticky md:top-28")}>
        Questions people ask
      </h2>
      <div>
        {FAQ_ITEMS.map((item, i) => (
          <details
            key={item.question}
            open={i === 0}
            className="group border-t-[1.5px] border-page-line last:border-b-[1.5px]"
          >
            <summary
              className={cn(
                FOCUS,
                "flex min-h-[clamp(60px,5vw,112px)] cursor-pointer list-none items-center justify-between gap-5 py-4 text-[clamp(1.1875rem,1.5vw,2.25rem)] font-bold [&::-webkit-details-marker]:hidden",
              )}
            >
              {item.question}
              <span
                aria-hidden="true"
                className="flex-none text-[1.75rem] leading-none after:content-['+'] group-open:after:content-['−']"
              />
            </summary>
            <p className="max-w-[34em] pb-6 text-[clamp(1.0625rem,1.1vw,1.5625rem)]">
              {item.answer}
            </p>
          </details>
        ))}
      </div>
    </section>
  );
}
