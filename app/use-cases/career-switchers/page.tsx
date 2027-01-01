import type { Metadata } from "next";
import Image from "next/image";
import { Suspense } from "react";

import { CheckList } from "@/components/marketing/CheckList";
import { Closing } from "@/components/marketing/Closing";
import { Experts } from "@/components/marketing/Experts";
import { Faqs } from "@/components/marketing/Faqs";
import { Hero, Stage } from "@/components/marketing/Hero";
import { MoreWays } from "@/components/marketing/MoreWays";
import { PALETTES } from "@/components/marketing/palettes";
import { RefundSlider } from "@/components/marketing/RefundSlider";
import {
  HEADING,
  Section,
  SUBHEADING,
  WRAP,
} from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { Trust } from "@/components/marketing/Trust";
import { cn } from "@/utils/tailwind";

import { RouteMap } from "./_components/RouteMap";
import { BEFORE_RESIGNING, CTA, FAQS, TALKS } from "./data";

export const revalidate = 3600;

export const metadata: Metadata = {
  alternates: { canonical: "/use-cases/career-switchers" },
  title: "Career Switch Guidance in India | Familiarise",
  description:
    "Talk 1:1 with someone who has made the move you’re thinking about, before you resign. Compare routes, see prices in rupees, and get a full refund if you cancel 24 hours ahead.",
};

export default function CareerSwitchersPage() {
  return (
    <Shell palette={PALETTES.cobaltPink} cta={CTA}>
      <Hero
        title="Meet someone who has made your move."
        subtitle="Before you hand in your notice, spend one call with a person who has already done it. They’ll tell you what it’s like on the other side."
        note="You see the price first. Cancel 24 hours ahead and you get all of it back."
        cta={CTA}
      />
      <Stage>
        <RouteMap />
      </Stage>
      <section
        className={cn(
          WRAP,
          "grid items-center gap-10 py-[clamp(4.25rem,8.5vw,8rem)] lg:grid-cols-[1fr_1.15fr] lg:gap-[6vw]",
        )}
      >
        <div>
          <h2 className={HEADING}>Three conversations before the big one</h2>
          <ol className="mt-8">
            {TALKS.map((talk) => (
              <li
                key={talk.title}
                className="border-t-[1.5px] border-page-line py-6"
              >
                <h3 className={SUBHEADING}>{talk.title}</h3>
                <p className="mt-2 text-lg">{talk.text}</p>
              </li>
            ))}
          </ol>
        </div>
        <Image
          src="/images/marketing/table.webp"
          alt="Two people talking across a table with notebooks"
          width={1200}
          height={800}
          sizes="(min-width: 1024px) 50vw, 92vw"
          className="h-full max-h-[44rem] min-h-[18rem] w-full rounded-[28px] object-cover"
        />
      </section>
      <Section
        title="Before you resign"
        intro="The interview gets all the worry. It’s usually the paperwork that trips people up. General advice, not legal advice: your own contract decides."
        tone="soft"
        split
      >
        <CheckList items={BEFORE_RESIGNING} />
      </Section>
      <Suspense fallback={null}>
        <Experts
          title="Find someone who took your road."
          intro="Background, price and session length are all on the profile before you book."
          tags={["Career Switching"]}
          cta={{ label: "See all experts", href: "/explore/experts" }}
        />
      </Suspense>
      <Section title="If plans change, here’s what you get back" tone="deep">
        <RefundSlider />
      </Section>
      <Trust />
      <MoreWays
        title="For the months in between"
        flush
        items={[
          {
            title: "Mentorship",
            text: "Someone alongside you from the first CV to the last day.",
            cta: { label: "See how mentorship works", href: "/mentorship" },
          },
          {
            title: "Classes",
            text: "Learn the new skill on set dates, with a group.",
            cta: { label: "See how classes work", href: "/classes" },
          },
          {
            title: "Webinars",
            text: "Hear about a field before you commit to it.",
            cta: { label: "See how webinars work", href: "/webinars" },
          },
        ]}
      />
      <Faqs items={FAQS} flush />
      <Closing
        title="You don’t have to jump to find out."
        description="One conversation can tell you if it’s the right move, or the right time."
        cta={CTA}
      />
    </Shell>
  );
}
