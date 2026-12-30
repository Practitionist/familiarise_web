import type { Metadata } from "next";
import Image from "next/image";
import { Suspense } from "react";

import { Closing } from "@/components/marketing/Closing";
import { Faqs } from "@/components/marketing/Faqs";
import { Hero } from "@/components/marketing/Hero";
import { ProgramListings } from "@/components/marketing/Listings";
import { OfferCompare } from "@/components/marketing/OfferCompare";
import { PALETTES } from "@/components/marketing/palettes";
import { HEADING, LEAD, Section, WRAP } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { cn } from "@/utils/tailwind";

import { LateJoin } from "./_components/LateJoin";
import { CTA, FAQS, REMEDIES } from "./data";

export const revalidate = 3600;

export const metadata: Metadata = {
  alternates: { canonical: "/classes" },
  title: "Live Group Classes With a Teacher | Familiarise",
  description:
    "Classes run on set dates with a set number of seats. See every session, the full price and who’s teaching before you join.",
};

export default function ClassesPage() {
  return (
    <Shell palette={PALETTES.rose} cta={CTA}>
      <Hero
        title="Learn it live, with a group and a teacher."
        subtitle="A class runs on set dates with a set number of seats. You’ll know every session, the full price and who’s teaching before you join."
        note="Full? Where the teacher turns on a waitlist, we’ll tell you if a seat opens."
        cta={CTA}
      />
      <LateJoin />
      <Section title="If something doesn’t go to plan" tone="deep">
        {REMEDIES.map((remedy) => (
          <div
            key={remedy.title}
            className="grid gap-2 border-t-[1.5px] border-white/40 py-7 md:grid-cols-[1fr_1.6fr] md:gap-[5vw]"
          >
            <h3 className="text-2xl font-bold md:text-[1.625rem]">
              {remedy.title}
            </h3>
            <p className={LEAD}>{remedy.text}</p>
          </div>
        ))}
      </Section>
      <section className="py-[clamp(4.25rem,8.5vw,8rem)]">
        <div
          className={cn(
            WRAP,
            "grid items-center gap-10 lg:grid-cols-[1fr_1.15fr] lg:gap-[6vw]",
          )}
        >
          <Image
            src="/images/marketing/notes.webp"
            alt="Someone taking notes beside a laptop"
            width={1200}
            height={800}
            sizes="(min-width: 1024px) 45vw, 92vw"
            className="h-auto w-full rounded-[28px]"
          />
          <div className="min-w-0">
            <h2 className={HEADING}>You won’t be a name in a list</h2>
            <p className={cn(LEAD, "mt-5")}>
              Ask in the room, vote up a question you share, or raise your hand
              and be brought on stage to speak. The class has its own chat
              between sessions.
            </p>
          </div>
        </div>
      </section>
      <div className="[&>section+section]:pt-0">
        <Suspense fallback={null}>
          <ProgramListings
            type="class"
            title="Recently added"
            cta={{ label: "See all classes", href: CTA.href }}
          />
        </Suspense>
        <OfferCompare current="/classes" />
      </div>
      <Faqs items={FAQS} />
      <Closing
        title="It’s easier to keep going when others are too."
        description="Find a class that starts soon, or one you can still join."
        cta={CTA}
        ctaClassName="focus-visible:outline-white"
      />
    </Shell>
  );
}
