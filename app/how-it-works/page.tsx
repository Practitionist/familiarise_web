import type { Metadata } from "next";

import { Closing } from "@/components/marketing/Closing";
import { Faqs } from "@/components/marketing/Faqs";
import { Hero, Screen, Stage } from "@/components/marketing/Hero";
import { OfferCompare } from "@/components/marketing/OfferCompare";
import { PALETTES } from "@/components/marketing/palettes";
import { RefundSlider } from "@/components/marketing/RefundSlider";
import { Section, SUBHEADING } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { Trust } from "@/components/marketing/Trust";
import { CONSULTATION_HOST_NO_SHOW_ANSWER } from "@/lib/support/session-outcome-copy";
import { cn } from "@/utils/tailwind";

export const metadata: Metadata = {
  title: "How It Works | Familiarise",
  description:
    "Choose an expert, see the price, pick a time and meet on video. What happens at each step, how each way of learning differs, and what you get back if plans change.",
};

const CTA = { label: "Find your person", href: "/explore/experts" };

const STEPS = [
  {
    title: "Choose someone",
    text: "Search by skill, field, company, language or price. Our team reviews every expert’s profile and documents before it is listed.",
  },
  {
    title: "Pick a time and pay",
    text: "You see the price and the length before you choose. Pay in rupees by UPI, card or net banking.",
  },
  {
    title: "Send what helps",
    text: "Once you’re confirmed, chat opens and you can upload files for your expert to read before you meet.",
  },
  {
    title: "Meet on video",
    text: "Join from your browser. We’ll remind you a day before, an hour before and just before it starts.",
  },
  {
    title: "Carry on, or don’t",
    text: "Leave a review, book again, or stop there. Nothing renews by itself after a one-to-one call.",
  },
];

const CONFIRMING = [
  {
    title: "Instant",
    text: "Choose a time, pay, and it’s booked.",
  },
  {
    title: "By request",
    text: "Ask for a time without paying. Your expert accepts, suggests another time or says no within 48 hours. You pay only after a yes.",
  },
];

const REFUNDS = [
  {
    offer: "One-to-one",
    you: "All of it with 24 hours’ notice, half until 2 hours before.",
    them: "All of it, whenever they cancel.",
  },
  {
    offer: "Mentorship",
    you: "All of every session you haven’t scheduled. Scheduled ones follow the one-to-one scale.",
    them: "A missed session goes back into your plan.",
  },
  {
    offer: "Class",
    you: "Each session still to come follows the one-to-one scale.",
    them: "A missed session is made up within 14 days or refunded.",
  },
  {
    offer: "Webinar",
    you: "All of it until the date shown before you pay, at least 24 hours ahead.",
    them: "All of it.",
  },
  {
    offer: "Digital product",
    you: "All of it until you first download or play a file. Ask our support team.",
    them: "It stays in your library.",
  },
];

const FAQS = [
  {
    question: "Is there a booking fee?",
    answer:
      "No. You pay the expert’s price, and you see the total before you pay.",
  },
  {
    question: "Will my call be recorded?",
    answer:
      "A one-to-one call is recorded only if you both agree. For classes and webinars it’s up to the host, and the page tells you.",
  },
  {
    question: "Can I change the time?",
    answer:
      "You can move a one-to-one call up to twice. With less than 24 hours to go, your expert has to agree.",
  },
  {
    question: "What if my expert doesn’t turn up?",
    answer: CONSULTATION_HOST_NO_SHOW_ANSWER,
  },
  {
    question: "Do I need to install anything?",
    answer: "No. Calls run in your browser, on a laptop or a phone.",
  },
];

export default function HowItWorksPage() {
  return (
    <Shell palette={PALETTES.blush} cta={CTA}>
      <Hero
        title="Find your person. Here’s how it goes from there."
        subtitle="Choose an expert, see the price, pick a time and meet on video. You’ll know what happens next at every step, and what you’d get back if plans change."
        cta={CTA}
      />
      <Stage
        tone="soft"
        caption="Session lengths and prices, as they appear on a profile. Sample prices."
      >
        <Screen
          src="/images/marketing/session-prices.webp"
          alt="A booking panel listing three session lengths with their prices and a Book Now button"
          width={1000}
          height={1200}
          priority
          className="max-w-[460px]"
        />
      </Stage>
      <Section title="From “who do I even ask?” to a face on your screen">
        <ol>
          {STEPS.map((step) => (
            <li
              key={step.title}
              className="grid gap-2 border-t-[1.5px] border-page-line py-7 md:grid-cols-[1fr_1.3fr] md:gap-[6vw]"
            >
              <h3 className={SUBHEADING}>{step.title}</h3>
              <p className="max-w-[34em] text-lg md:text-xl">{step.text}</p>
            </li>
          ))}
        </ol>
      </Section>
      <Section
        title="Two ways to get a yes"
        intro="Each expert chooses one. You’ll see which before you book."
        tone="soft"
      >
        <div className="grid gap-5 md:grid-cols-2">
          {CONFIRMING.map((way, i) => (
            <div
              key={way.title}
              className={cn(
                "flex min-h-[15rem] flex-col justify-between gap-6 rounded-[28px] p-[clamp(1.625rem,4vw,3.25rem)]",
                i === 0 ? "bg-page-deep text-white" : "bg-white",
              )}
            >
              <h3 className={SUBHEADING}>{way.title}</h3>
              <p className="text-lg md:text-xl">{way.text}</p>
            </div>
          ))}
        </div>
      </Section>
      <OfferCompare title="Five ways to learn. Which one fits you?" />
      <Section title="If you cancel a one-to-one call" tone="deep">
        <RefundSlider />
      </Section>
      <Section title="What you get back, for everything else">
        <div className="overflow-x-auto">
          <table className="w-full text-left max-md:block">
            <thead className="max-md:sr-only">
              <tr className="[&>th]:pb-4 [&>th]:pr-8 [&>th]:font-semibold">
                <th scope="col">What you booked</th>
                <th scope="col">If you cancel</th>
                <th scope="col">If they do</th>
              </tr>
            </thead>
            <tbody className="max-md:block">
              {REFUNDS.map((row) => (
                <tr
                  key={row.offer}
                  className="border-t-[1.5px] border-page-line align-top max-md:block max-md:py-5 md:[&>*]:py-6 md:[&>*]:pr-8"
                >
                  <th
                    scope="row"
                    className="whitespace-nowrap text-xl font-bold max-md:block max-md:pb-2"
                  >
                    {row.offer}
                  </th>
                  <td className="max-md:block max-md:pb-2">
                    <span className="font-semibold md:hidden">
                      If you cancel:{" "}
                    </span>
                    {row.you}
                  </td>
                  <td className="max-md:block">
                    <span className="font-semibold md:hidden">
                      If they do:{" "}
                    </span>
                    {row.them}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>
      <Trust flush />
      <Faqs items={FAQS} flush />
      <Closing
        title="The hard part is deciding to ask."
        description="Everything after that takes a few minutes."
        cta={CTA}
      />
    </Shell>
  );
}
