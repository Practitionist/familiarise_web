import type { Metadata } from "next";

import { Closing } from "@/components/marketing/Closing";
import { TextLink } from "@/components/marketing/CtaLink";
import { Faqs } from "@/components/marketing/Faqs";
import { Hero, Stage } from "@/components/marketing/Hero";
import { RefundSlider } from "@/components/marketing/RefundSlider";
import { LEAD, Section, SUBHEADING } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { Trust } from "@/components/marketing/Trust";
import { withBuildTimeRetry } from "@/lib/data/fail-open";
import {
  describeFeeRates,
  readActiveFeeSchedule,
} from "@/lib/payments/pricing/platform-fee";
import { isPlatformGstRegistered } from "@/lib/pdf/supplier";
import prisma from "@/lib/prisma";
import { ATTRIBUTION_COOKIE_MAX_AGE_S } from "@/lib/referrals/attribution-token-shape";

import { PAGE_META, PRICING_DATA, pricingFaqs } from "../constants";
import { PriceSplit } from "./_components/PriceSplit";
import { COSTS, CTA } from "./data";

// The GST wording follows PLATFORM_GSTIN and the fee the approved schedule; hourly
// regeneration picks up a registration or a newly approved schedule.
export const revalidate = 3600;

export const metadata: Metadata = {
  alternates: { canonical: "/pricing" },
  title: `${PAGE_META.pricing.title} | Familiarise`,
  description: PAGE_META.pricing.description,
};

const PALETTE = { deep: "#0f4a52", soft: "#ffe3df", line: "#f0b3aa" };

const OWN_LINK_WINDOW_DAYS = ATTRIBUTION_COOKIE_MAX_AGE_S / 86_400;

export default async function PricingPage() {
  const gstRegistered = isPlatformGstRegistered();
  const schedule = await withBuildTimeRetry(() =>
    readActiveFeeSchedule(prisma),
  );
  const { marketplaceFeePct, ownLinkFeePct } = describeFeeRates(schedule);
  return (
    <Shell palette={PALETTE} cta={CTA}>
      <Hero
        title="You see the price before you decide."
        subtitle="Each expert sets their own price, and the total is on the screen before you pay. We don’t add a booking fee."
        cta={CTA}
      />
      <Stage
        caption={`An illustration, not a price list. ${
          gstRegistered
            ? "Any discount is applied to the listed price before GST. "
            : ""
        }Tax deducted at source from the expert’s payout, where the law requires it, is separate.`}
      >
        <PriceSplit
          marketplaceBps={schedule.marketplaceBps}
          marketplaceFeePct={marketplaceFeePct}
          gstRegistered={gstRegistered}
        />
      </Stage>
      <Section title="What each thing costs">
        <dl>
          {COSTS.map((row) => (
            <div
              key={row.offer}
              className="grid gap-2 border-t-[1.5px] border-page-line py-6 md:grid-cols-[1fr_1fr_1.6fr] md:gap-8"
            >
              <dt className="text-xl font-bold">
                <TextLink cta={{ label: row.offer, href: row.href }} />
              </dt>
              <dd className="text-xl font-semibold">{row.priced}</dd>
              <dd>{row.text}</dd>
            </div>
          ))}
        </dl>
      </Section>
      <Section title="If you cancel a one-to-one call" tone="deep">
        <RefundSlider />
        <p className="mt-10 flex flex-col items-start gap-4 text-lg">
          <TextLink
            cta={{
              label: "See refunds for classes, webinars and more",
              href: "/how-it-works",
            }}
          />
          <TextLink
            cta={{
              label: "Read the cancellation and refund policy",
              href: "/refund",
            }}
          />
        </p>
      </Section>
      <Section title="What experts pay" tone="soft" split>
        <div className="space-y-5">
          <p className={SUBHEADING}>{marketplaceFeePct}% of the listed price</p>
          <p className={LEAD}>
            That’s the platform fee on each booking made through the
            marketplace. It comes out of the expert’s share and is never added
            to your total.
          </p>
          {schedule.ownLinkBps < schedule.marketplaceBps ? (
            <p className={LEAD}>
              The lower rate of <strong>{ownLinkFeePct}%</strong> applies when a
              buyer’s first paid booking with an expert comes through that
              expert’s own link. Each link works for {OWN_LINK_WINDOW_DAYS} days
              after the expert creates it. However that first booking arrived,
              the same rate applies to every later booking between that buyer
              and that expert.
            </p>
          ) : (
            <p className={LEAD}>
              The same rate applies when the buyer comes through the expert’s
              own link.
            </p>
          )}
          <p>
            <TextLink
              cta={{ label: "Become an expert", href: "/become-an-expert" }}
            />
          </p>
        </div>
      </Section>
      <Section title="Ways to pay" split>
        <ul className="flex flex-wrap gap-2.5">
          {PRICING_DATA.paymentMethods.map((method) => (
            <li
              key={method}
              className="whitespace-nowrap rounded-full border-2 border-page-deep px-5 py-3 font-semibold"
            >
              {method}
            </li>
          ))}
        </ul>
        <p className={`${LEAD} mt-6`}>
          All prices are in Indian rupees (INR). Razorpay processes your
          payment, and your card details are not stored on our servers. To reach
          Razorpay about a payment, use{" "}
          <a
            href="https://razorpay.com/support/"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-4"
          >
            its support page
          </a>
          .
        </p>
      </Section>
      <Trust flush />
      <Faqs items={pricingFaqs(gstRegistered)} flush />
      <Closing
        title="Ask for an hour. Know what it costs."
        description="Choose an expert and see the total before you pay."
        cta={CTA}
      />
    </Shell>
  );
}
