import type { Metadata } from "next";
import { Suspense } from "react";

import { Closing } from "@/components/marketing/Closing";
import { Experts } from "@/components/marketing/Experts";
import { Faqs } from "@/components/marketing/Faqs";
import { Hero, Screen, Stage } from "@/components/marketing/Hero";
import { OfferCompare } from "@/components/marketing/OfferCompare";
import { PALETTES } from "@/components/marketing/palettes";
import { RefundSlider } from "@/components/marketing/RefundSlider";
import { Section } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { Trust } from "@/components/marketing/Trust";

import { BookingSteps } from "./_components/BookingSteps";
import { BRING, CTA, FAQS } from "./data";

export const revalidate = 3600;

export const metadata: Metadata = {
  title: "One-to-One Video Calls with Experts in India | Familiarise",
  description:
    "One private video call with an expert you choose. See the price in rupees before you book, and get a full refund if you cancel 24 hours ahead.",
};

export default function OneToOnePage() {
  return (
    <Shell palette={PALETTES.cobalt} cta={CTA}>
      <Hero
        title="Ask someone who’s been where you are."
        subtitle="One private video call with an expert you choose. You’ll know who they are, what it costs and how long you have before you book."
        note="Cancel 24 hours ahead and you get all of it back."
        cta={CTA}
      />
      <Stage caption="The real booking screen, on a test account.">
        <Screen
          src="/images/marketing/booking-dialog.webp"
          alt="The Familiarise booking screen: a calendar of open days beside the times on offer"
          width={1680}
          height={1178}
          priority
        />
      </Stage>
      <Section title="From “who do I even ask?” to a face on your screen">
        <BookingSteps />
      </Section>
      <Section title="Good things to bring to one call" tone="soft">
        <ul className="gap-x-[6vw] md:columns-2">
          {BRING.map((item) => (
            <li
              key={item}
              className="break-inside-avoid border-b-[1.5px] border-page-line py-[1.125rem] text-xl font-semibold"
            >
              {item}
            </li>
          ))}
        </ul>
      </Section>
      <Suspense fallback={null}>
        <Experts
          title="Find someone you’d be comfortable with"
          intro="Background, price and session length are all on the profile before you book."
          cta={{ label: "See all experts", href: "/explore/experts" }}
        />
      </Suspense>
      <Section title="If plans change, here’s what you get back" tone="deep">
        <RefundSlider />
      </Section>
      <Trust />
      <OfferCompare current="/one-to-one" flush />
      <Faqs items={FAQS} flush />
      <Closing
        title="Someone has already solved the thing you’re stuck on."
        description="Now you can ask them."
        cta={CTA}
      />
    </Shell>
  );
}
