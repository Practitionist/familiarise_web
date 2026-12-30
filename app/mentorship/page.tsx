import type { Metadata } from "next";
import Image from "next/image";
import { Suspense } from "react";

import { Closing } from "@/components/marketing/Closing";
import { TextLink } from "@/components/marketing/CtaLink";
import { Experts } from "@/components/marketing/Experts";
import { Faqs } from "@/components/marketing/Faqs";
import { Hero, Stage } from "@/components/marketing/Hero";
import { OfferCompare } from "@/components/marketing/OfferCompare";
import { PALETTES } from "@/components/marketing/palettes";
import { HEADING, LEAD, Section, WRAP } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { cn } from "@/utils/tailwind";

import { PlanPicker } from "./_components/PlanPicker";
import { BENDS, CTA, FAQS, MENTORSHIP_FITS, ONE_CALL_FITS } from "./data";

export const revalidate = 3600;

export const metadata: Metadata = {
  alternates: { canonical: "/mentorship" },
  title: "Long-Term 1:1 Mentorship in India | Familiarise",
  description:
    "The same expert, week after week, on the same goal. See the length, sessions and full price before you start. Unscheduled sessions are refunded if you stop.",
};

const FIT_CARD = "rounded-3xl p-[clamp(1.5rem,3.5vw,3rem)]";
const FIT_LIST = "mt-3 list-disc space-y-3 pl-5 text-lg";

export default function MentorshipPage() {
  return (
    <Shell palette={PALETTES.navy} cta={CTA}>
      <Hero
        title="Someone in your corner for more than one call."
        subtitle="Mentorship is the same expert, week after week, working on the same goal with you. You see the length, the sessions and the full price before you start."
        note="Stop whenever you need to. Sessions you haven’t scheduled are refunded in full."
        cta={CTA}
      />
      <Stage
        tone="soft"
        caption="Illustration. Your expert’s own roadmap is on their plan page."
      >
        <PlanPicker />
      </Stage>
      <section className="py-[clamp(4.25rem,8.5vw,8rem)]">
        <div
          className={cn(
            WRAP,
            "grid items-center gap-9 lg:grid-cols-[1fr_1.15fr] lg:gap-[6vw]",
          )}
        >
          <div>
            <h2 className={HEADING}>Meet first, if they offer a trial</h2>
            <p className={cn(LEAD, "mt-5")}>
              Some mentors offer a 30 or 60 minute trial, free or paid, one per
              expert. You’ll see it on their plan. It’s a chance to find out if
              you enjoy talking to each other, which matters more than any
              profile.
            </p>
          </div>
          <Image
            src="/images/marketing/table.webp"
            alt="Two people talking across a table with notebooks"
            width={1200}
            height={800}
            sizes="(min-width: 1024px) 640px, 92vw"
            className="h-auto w-full rounded-[28px]"
          />
        </div>
      </section>
      <Section title="Life happens. The plan can bend." tone="deep">
        <ul className="grid gap-8 md:grid-cols-3 md:gap-6">
          {BENDS.map((bend) => (
            <li key={bend.figure}>
              <p className="whitespace-nowrap font-headline text-[clamp(2.75rem,5vw,4.75rem)] font-extrabold leading-none tracking-[-0.045em] text-page-line">
                {bend.figure}
              </p>
              <p className="mt-2">{bend.text}</p>
            </li>
          ))}
        </ul>
      </Section>
      <Section title="Is it right for you now?">
        <div className="grid gap-5 lg:grid-cols-2">
          <div className={cn(FIT_CARD, "bg-page-soft")}>
            <h3 className="text-xl font-bold">Mentorship, if…</h3>
            <ul className={FIT_LIST}>
              {MENTORSHIP_FITS.map((fit) => (
                <li key={fit}>{fit}</li>
              ))}
            </ul>
          </div>
          <div className={cn(FIT_CARD, "bg-zinc-100")}>
            <h3 className="text-xl font-bold">One call is enough, if…</h3>
            <ul className={FIT_LIST}>
              {ONE_CALL_FITS.map((fit) => (
                <li key={fit}>{fit}</li>
              ))}
            </ul>
            <TextLink
              cta={{ label: "See one-to-one calls", href: "/one-to-one" }}
              className="mt-4 inline-block"
            />
          </div>
        </div>
      </Section>
      <Suspense fallback={null}>
        <Experts
          title="Find someone you’d look forward to talking to"
          intro="Open a profile to read about them and see whether they offer mentorship."
          tags={["Goal Setting", "Leadership", "Career Switching"]}
          cta={{ label: "See all experts", href: "/explore/experts" }}
        />
      </Suspense>
      <OfferCompare current="/mentorship" flush />
      <Faqs items={FAQS} flush />
      <Closing
        title="Big changes are easier with company."
        description="You don’t have to do this part by yourself."
        cta={CTA}
      />
    </Shell>
  );
}
