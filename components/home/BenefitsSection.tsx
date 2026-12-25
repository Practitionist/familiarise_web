import Image from "next/image";

import { WRAP } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

import { BENEFITS } from "./data";
import { SILVER_DARK } from "./ui";

export function BenefitsSection() {
  return (
    <section
      aria-labelledby="professionals"
      className={cn(
        WRAP,
        "grid items-center gap-7 pb-[clamp(4.5rem,9vw,8rem)] md:grid-cols-2 md:gap-[5vw]",
      )}
    >
      <figure className="relative mb-[30px]">
        <Image
          src="/images/marketing/table.webp"
          alt="Two people talking across a café table, one with a notebook open"
          width={1200}
          height={800}
          sizes="(min-width: 768px) 50vw, 100vw"
          className="h-[clamp(300px,42vw,560px)] w-full rounded-[28px] object-cover md:h-[clamp(420px,40vw,940px)]"
        />
        <figcaption className="absolute -bottom-[26px] left-3 rounded-2xl bg-[#0a0a0b] px-[22px] py-4 text-white shadow-2xl md:-left-3 md:text-[clamp(1rem,1.1vw,1.625rem)]">
          <b className="block">Session complete</b>
          <span className="text-[0.85em] text-[#c4c4cc]">
            Notes are in your library
          </span>
          <span className="block text-xs text-[#c4c4cc]">Illustration</span>
        </figcaption>
      </figure>
      <div>
        <h2
          id="professionals"
          className="mb-[26px] text-balance font-headline text-[clamp(2.125rem,4.6vw,7rem)] font-extrabold leading-[1.02] tracking-[-0.045em]"
        >
          Learn live from{" "}
          <span className={SILVER_DARK}>working professionals</span>
        </h2>
        <dl className="md:text-[clamp(1rem,1.15vw,1.75rem)]">
          {BENEFITS.map((benefit) => (
            <div
              key={benefit.title}
              className="grid gap-x-5 gap-y-1.5 border-t-[1.5px] border-page-line py-4 lg:grid-cols-[11em_1fr] lg:py-[clamp(1.125rem,1.8vw,2.5rem)]"
            >
              <dt className="font-bold">{benefit.title}</dt>
              <dd className="max-w-[34em] text-zinc-600">
                {benefit.description}
              </dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  );
}
