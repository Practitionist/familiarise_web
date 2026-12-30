import type { Metadata } from "next";

import { CheckList } from "@/components/marketing/CheckList";
import { Closing } from "@/components/marketing/Closing";
import { TextLink } from "@/components/marketing/CtaLink";
import { Faqs } from "@/components/marketing/Faqs";
import { Hero, Stage } from "@/components/marketing/Hero";
import { LEAD, Section, WRAP } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { withBuildTimeRetry } from "@/lib/data/fail-open";
import { hostOrgsOpen } from "@/lib/enterprise/availability";
import {
  describeFeeRates,
  readActiveFeeSchedule,
} from "@/lib/payments/pricing/platform-fee";
import { isPlatformGstRegistered } from "@/lib/pdf/supplier";
import prisma from "@/lib/prisma";
import { ATTRIBUTION_COOKIE_MAX_AGE_S } from "@/lib/referrals/attribution-token-shape";
import { cn } from "@/utils/tailwind";

import { EarningsExample } from "./_components/EarningsExample";
import { CARE, CTA, faqs, FORMATS, needs, STEPS } from "./data";

export const metadata: Metadata = {
  alternates: { canonical: "/become-an-expert" },
  title: "Become an Expert | Familiarise",
  description:
    "Teach what you know on Familiarise. You set the price and the hours. Free to apply, with no listing fee and no minimum hours.",
};

// Fee rates come from the approved schedule; hourly regeneration picks up a new one.
export const revalidate = 3600;

const OWN_LINK_WINDOW_DAYS = ATTRIBUTION_COOKIE_MAX_AGE_S / 86_400;

const PALETTE = { deep: "#3b1230", soft: "#ffe9c9", line: "#edc48c" };

export default async function BecomeAnExpertPage() {
  const gstRegistered = isPlatformGstRegistered();
  const schedule = await withBuildTimeRetry(() =>
    readActiveFeeSchedule(prisma),
  );
  const { marketplaceFeePct, ownLinkFeePct } = describeFeeRates(schedule);

  return (
    <Shell palette={PALETTE} cta={CTA}>
      <Hero
        title="Someone needs what you already know."
        subtitle="You set the price and the hours. People book you for a call, a class or longer mentorship."
        note="Free to apply, no listing fee, no minimum hours."
        cta={CTA}
      />
      <Stage caption="An example, not a promise of bookings.">
        <EarningsExample
          marketplaceBps={schedule.marketplaceBps}
          ownLinkBps={schedule.ownLinkBps}
        />
      </Stage>
      <p className={cn(WRAP, "pt-6 text-[0.9375rem]")}>
        {schedule.ownLinkBps < schedule.marketplaceBps
          ? `The platform fee is ${marketplaceFeePct}% of the listed price on marketplace bookings. The lower rate of ${ownLinkFeePct}% applies when a buyer’s first paid booking with you comes through your own link. Each link works for ${OWN_LINK_WINDOW_DAYS} days after you create it, so share a fresh one. However that first booking arrived, the same rate applies to every later booking between that buyer and you.`
          : `The platform fee is ${marketplaceFeePct}% of the listed price. The same rate applies when the buyer comes through your own link.`}
      </p>
      <Section title="How it goes" split>
        <ol>
          {STEPS.map((step, i) => (
            <li
              key={step.title}
              className="flex gap-5 border-t-[1.5px] border-page-line py-6"
            >
              <span aria-hidden className="w-4 shrink-0 text-xl font-bold">
                {i + 1}
              </span>
              <div>
                <h3 className="text-xl font-bold">{step.title}</h3>
                <p className="mt-1.5">{step.text}</p>
              </div>
            </li>
          ))}
        </ol>
      </Section>
      <Section title="Teach it your way" flush>
        <ul className="grid gap-x-10 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
          {FORMATS.map((format) => (
            <li
              key={format.href}
              className="border-t-[1.5px] border-page-line py-6"
            >
              <h3 className="text-xl font-bold">
                <TextLink cta={{ label: format.title, href: format.href }} />
              </h3>
              <p className="mt-2">{format.text}</p>
            </li>
          ))}
        </ul>
      </Section>
      <Section title="What we take care of" tone="soft">
        <dl className="grid gap-8 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
          {CARE.map((item) => (
            <div key={item.title}>
              <dt className="text-2xl font-extrabold">{item.title}</dt>
              <dd className="mt-2">{item.text}</dd>
            </div>
          ))}
        </dl>
      </Section>
      <Section title="What we’ll need from you" split>
        <div className="rounded-[20px] bg-page-soft p-2.5">
          <CheckList items={needs(gstRegistered)} />
        </div>
      </Section>
      <Faqs items={faqs(gstRegistered, hostOrgsOpen)} flush />
      <div className={cn(WRAP, "pb-[clamp(4.25rem,8.5vw,8rem)]")}>
        <p className={LEAD}>
          Still have a question?{" "}
          <TextLink cta={{ label: "Talk to us first", href: "/contactus" }} />
        </p>
      </div>
      <Closing
        title="The person you were five years ago would have booked you."
        description="Someone is at that point now."
        cta={CTA}
      />
    </Shell>
  );
}
