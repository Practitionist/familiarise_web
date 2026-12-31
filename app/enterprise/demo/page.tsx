import type { Metadata } from "next";
import { z } from "zod";

import { PALETTES } from "@/components/marketing/palettes";
import { HEADING, LEAD, WRAP } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { orgBillingNotice } from "@/lib/enterprise/availability";
import { cn } from "@/utils/tailwind";

import { DEMO_USE_CASE_VALUES, type DemoUseCase } from "./constants";
import { DemoForm } from "./DemoForm";

export const metadata: Metadata = {
  alternates: { canonical: "/enterprise/demo" },
  title: "Talk to Us | Familiarise for Business",
  description:
    "Tell us about your team and what they keep getting stuck on. Seats or a shared budget for sessions with experts outside the company.",
};

const NEXT = [
  {
    title: "We read your request",
    text: "It goes straight to the team that sets up organisations.",
  },
  {
    title: "We talk it through",
    text: "A short call about who you’d like to cover, how you’d want to pay and what your people need.",
  },
  {
    title: "We help you start",
    text: "Verifying your email domain, setting up the program and inviting your first people.",
  },
];

const UseCaseParam = z.enum(DEMO_USE_CASE_VALUES);

function parseUseCase(value: unknown): DemoUseCase | "" {
  return UseCaseParam.safeParse(value).data ?? "";
}

export default async function EnterpriseDemoPage({
  searchParams,
}: Readonly<{
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>) {
  const initialUseCase = parseUseCase((await searchParams).useCase);

  return (
    <Shell
      palette={PALETTES.business}
      cta={{ label: "Go to the form", href: "#demo-form" }}
    >
      <div
        className={cn(
          WRAP,
          "grid items-start gap-10 py-10 md:py-16 lg:grid-cols-2 lg:gap-[5vw] 2xl:grid-cols-[1.15fr_1fr]",
        )}
      >
        <div>
          <h1 className={HEADING}>Tell us about your team.</h1>
          <p className={cn(LEAD, "mt-5")}>
            Who they are, what they keep getting stuck on and how you’d like to
            cover them.
          </p>
          {orgBillingNotice && (
            <p className="mt-5 inline-block rounded-[14px] bg-page-soft px-5 py-4 text-[0.9375rem] font-semibold text-page-deep">
              {orgBillingNotice}
            </p>
          )}
          <h2 className="mt-10 text-xl font-extrabold">What happens next</h2>
          <ol className="mt-3">
            {NEXT.map((step, i) => (
              <li
                key={step.title}
                className="flex gap-4 border-t-[1.5px] border-page-line py-5"
              >
                <span
                  aria-hidden
                  className="grid h-9 w-9 flex-none place-items-center rounded-full bg-page-deep font-bold text-white"
                >
                  {i + 1}
                </span>
                <div>
                  <h3 className="text-lg font-bold">{step.title}</h3>
                  <p>{step.text}</p>
                </div>
              </li>
            ))}
          </ol>
        </div>
        <div
          id="demo-form"
          className="min-w-0 scroll-mt-24 rounded-[28px] bg-page-soft p-3 md:p-7"
        >
          <div className="rounded-[20px] bg-white p-4 md:p-8">
            <h2 className="text-2xl font-extrabold">Your details</h2>
            <p className="mb-6 mt-1 text-zinc-600">
              Work email please, so we can confirm your organisation.
            </p>
            <DemoForm initialUseCase={initialUseCase} />
          </div>
        </div>
      </div>
    </Shell>
  );
}
