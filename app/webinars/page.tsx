import type { Metadata } from "next";
import { Suspense } from "react";

import { Closing } from "@/components/marketing/Closing";
import { Faqs } from "@/components/marketing/Faqs";
import { Hero, Stage } from "@/components/marketing/Hero";
import { ProgramListings } from "@/components/marketing/Listings";
import { OfferCompare } from "@/components/marketing/OfferCompare";
import { PALETTES } from "@/components/marketing/palettes";
import {
  HEADING,
  LEAD,
  Section,
  SUBHEADING,
  WRAP,
} from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { cn } from "@/utils/tailwind";

import { LiveRoom } from "./_components/LiveRoom";
import { CTA, FAQS, WAYS } from "./data";

export const revalidate = 3600;

export const metadata: Metadata = {
  alternates: { canonical: "/webinars" },
  title: "Live Webinars With Room for Questions | Familiarise",
  description:
    "One topic, one live session, in your browser. Listen, ask a question or raise your hand. The price is shown before you register.",
};

const ON_WHITE = "bg-[#d61f74] text-white";

export default function WebinarsPage() {
  return (
    <Shell palette={PALETTES.ink} cta={CTA} ctaClassName={ON_WHITE}>
      <Hero
        title="One topic, live, with room for your questions."
        subtitle="A webinar is a single session with someone who knows the subject. Come to listen, or put your hand up and join in."
        note="Some are free. The price is always shown before you register."
        cta={CTA}
        ctaClassName={ON_WHITE}
      />
      <Stage caption="An illustration of the live room. Try voting for a question.">
        <LiveRoom />
      </Stage>
      <Section title="Three ways to be there">
        <div className="grid gap-5 md:grid-cols-3">
          {WAYS.map((way) => (
            <div
              key={way.title}
              className={cn(
                "flex min-h-[15.625rem] min-w-0 flex-col justify-between gap-6 rounded-3xl p-8",
                way.className,
              )}
            >
              <h3 className={SUBHEADING}>{way.title}</h3>
              <p>{way.text}</p>
            </div>
          ))}
        </div>
      </Section>
      <section className="bg-page-soft py-[clamp(4.25rem,8.5vw,8rem)]">
        <div
          className={cn(
            WRAP,
            "grid items-center gap-8 lg:grid-cols-[1fr_1.15fr] lg:gap-[6vw]",
          )}
        >
          <h2 className={HEADING}>Can’t make it after all?</h2>
          <p className={LEAD}>
            Each webinar has a free cancellation window, shown before you pay.
            It closes at least 24 hours before the start, and there’s no refund
            after that. If the host cancels, you’re refunded in full. Recording
            is up to the host, so check the page if you’re counting on one.
          </p>
        </div>
      </section>
      <div className="[&>section+section]:pt-0">
        <Suspense fallback={null}>
          <ProgramListings
            type="webinar"
            title="Recently added"
            cta={{ label: "See all webinars", href: CTA.href }}
          />
        </Suspense>
        <OfferCompare current="/webinars" />
      </div>
      <Faqs items={FAQS} />
      <Closing
        title="Bring the question you’ve been sitting on."
        description="There’s a good chance someone else in the room has it too."
        cta={CTA}
        ctaClassName="bg-[#ff5fa8] text-[#1b061d] focus-visible:outline-white"
      />
    </Shell>
  );
}
