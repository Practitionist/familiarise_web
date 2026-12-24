import Image from "next/image";
import type { ReactNode } from "react";

import { LEAD, SUBHEADING } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

const FILTERS = [
  { label: "Hindi", on: true },
  { label: "Under ₹2,000", on: true },
  { label: "5+ years" },
  { label: "Technology" },
  { label: "Company" },
];

const DOCUMENTS = ["Offer letter.pdf", "My questions.docx"];

function Card({
  caption,
  children,
}: Readonly<{ caption: string; children: ReactNode }>) {
  return (
    <figure className="w-full rounded-[20px] bg-white p-6 shadow-[0_24px_70px_rgba(0,0,0,0.15)]">
      {children}
      <figcaption className="mt-3 text-sm text-zinc-600">{caption}</figcaption>
    </figure>
  );
}

const STEPS: { title: string; text: string; visual: ReactNode }[] = [
  {
    title: "Look for someone like you, a few years ahead",
    text: "Search by skill, field, company, language or price. Read how they work before you decide.",
    visual: (
      <Card caption="Illustration">
        <p className="font-bold">Career transition</p>
        <ul className="mt-3.5 flex flex-wrap gap-2">
          {FILTERS.map((filter) => (
            <li
              key={filter.label}
              className={cn(
                "whitespace-nowrap rounded-full border-[1.5px] px-3.5 py-2 text-[0.9375rem]",
                filter.on
                  ? "border-page-deep bg-page-deep text-white"
                  : "border-zinc-300",
              )}
            >
              {filter.label}
            </li>
          ))}
        </ul>
      </Card>
    ),
  },
  {
    title: "See the price before anything else",
    text: "Experts set their own prices. The total is shown before you pay, and there’s no booking fee.",
    visual: (
      <Image
        src="/images/marketing/session-prices.webp"
        alt="Session lengths and prices on an expert’s profile"
        width={1000}
        height={1200}
        sizes="(min-width: 1024px) 420px, 80vw"
        className="h-auto w-full max-w-[26rem] rounded-[18px]"
      />
    ),
  },
  {
    title: "Help them help you",
    text: "Once you’re confirmed, chat opens and you can upload a resume, a portfolio or a contract. Your expert can read it before you meet.",
    visual: (
      <Card caption="Up to 10 MB each. Illustration.">
        <p className="font-bold">Documents for this booking</p>
        <ul>
          {DOCUMENTS.map((name) => (
            <li
              key={name}
              className="flex items-center justify-between gap-3 border-b border-zinc-200 py-3.5"
            >
              <span className="break-all">{name}</span>
              <span className="rounded-full bg-page-soft px-3 py-1 text-sm font-semibold text-page-deep">
                You
              </span>
            </li>
          ))}
        </ul>
      </Card>
    ),
  },
  {
    title: "Just show up",
    text: "We’ll remind you by email and in the app a day, an hour and 15 minutes before. The call runs in your browser, with screen sharing. It isn’t recorded unless you both agree.",
    visual: (
      <figure className="w-full">
        <div
          role="img"
          aria-label="A video call with your expert and you"
          className="grid grid-cols-[2fr_1fr] gap-3 rounded-[18px] bg-[#141a2b] p-4 text-sm text-white"
        >
          <span className="flex min-h-[13.75rem] items-end rounded-xl bg-[#3a5cc0] p-3.5">
            Your expert
          </span>
          <span className="flex items-end rounded-xl bg-[#2b3657] p-3.5">
            You
          </span>
        </div>
        <figcaption className="mt-3 text-sm text-zinc-600">
          Illustration
        </figcaption>
      </figure>
    ),
  },
];

/** The four moments between looking for someone and meeting them. */
export function BookingSteps() {
  return (
    <ol>
      {STEPS.map((step, i) => (
        <li
          key={step.title}
          className="grid items-center gap-8 py-9 lg:grid-cols-[1fr_1.15fr] lg:gap-[7vw] lg:py-14"
        >
          <div className={cn(i % 2 === 1 && "lg:order-2")}>
            <h3 className={SUBHEADING}>{step.title}</h3>
            <p className={cn(LEAD, "mt-4")}>{step.text}</p>
          </div>
          <div className="grid min-h-[22.5rem] min-w-0 place-items-center rounded-[28px] bg-page-soft p-[clamp(1.25rem,4vw,3.5rem)]">
            {step.visual}
          </div>
        </li>
      ))}
    </ol>
  );
}
