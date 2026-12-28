"use client";

/** What a new expert sees once: where the profile stands, and what to do next. */

import { motion, useReducedMotion } from "framer-motion";
import Link from "next/link";
import {
  MUTED,
  Panel,
  PAGE_TITLE,
  PRIMARY_BUTTON,
  SECONDARY_BUTTON,
} from "@/components/onboarding/parts";
import { OnboardingNotice } from "@/components/onboarding/OnboardingNotice";
import { OnboardingShell } from "@/components/onboarding/OnboardingShell";
import { stepHidden, stepTransition, stepVisible } from "@/lib/motion";
import { cn } from "@/utils/tailwind";

export interface FinishedExpert {
  name: string;
  expertProfileId: string;
  /** Sent for checking, still to be sent, or sent and failed. */
  check: "sent" | "later" | "failed";
  /** The server's words for a check that failed. */
  warning?: string;
}

export function OnboardingFinished({
  name,
  expertProfileId,
  check,
  warning,
}: Readonly<FinishedExpert>) {
  const reduceMotion = useReducedMotion();
  const dashboard = `/dashboard/expert/${expertProfileId}`;
  const verification = `${dashboard}/settings/verification`;
  const firstName = name.trim().split(/\s+/)[0];
  const next = [
    {
      href: `${dashboard}/sell/sessions`,
      title: "Add what you sell",
      text: "Set the price and length of your calls, or plan a class.",
    },
    {
      href: `${dashboard}/settings/get-paid`,
      title: "Add how we pay you",
      text: "Your bank details, so that money can reach you.",
    },
    {
      href: `${dashboard}/settings/profile`,
      title: "Finish your profile",
      text: "A photo and your past work help learners choose.",
    },
  ];

  return (
    <OnboardingShell>
      <motion.div
        initial={reduceMotion ? false : stepHidden}
        animate={stepVisible}
        transition={stepTransition}
        className="grid items-start gap-8 pt-4 md:pt-10 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] lg:gap-[6vw]"
      >
        <div>
          <h1
            className={cn(
              PAGE_TITLE,
              "text-[clamp(2.25rem,4.4vw,4.5rem)] leading-[1.05]",
            )}
          >
            {firstName ? `You’re all set, ${firstName}` : "You’re all set"}
          </h1>
          <p className="mt-4 max-w-[34em] text-lg">
            {check === "sent" &&
              "Your profile is saved, and our team is checking it. We’ll email you when the check is done."}
            {check === "later" &&
              "Your profile is saved. It isn’t listed yet: add your LinkedIn profile and one document, and our team can check it."}
            {check === "failed" &&
              "Your profile is saved, and you can use your dashboard now."}
          </p>
          {warning && (
            <OnboardingNotice tone="warning" className="mt-5 max-w-2xl">
              {warning}
            </OnboardingNotice>
          )}
          <div className="mt-7 flex flex-col gap-3 sm:flex-row">
            {check !== "sent" && (
              <Link href={verification} className={PRIMARY_BUTTON}>
                {check === "later"
                  ? "Finish the identity check"
                  : "Send it again"}
              </Link>
            )}
            <Link
              href={dashboard}
              replace
              className={check === "sent" ? PRIMARY_BUTTON : SECONDARY_BUTTON}
            >
              Open my dashboard
            </Link>
          </div>
        </div>
        <Panel title="What to do next" className="bg-zinc-50">
          <ul className="divide-y divide-zinc-200 border-t border-zinc-200">
            {next.map((item) => (
              <li key={item.href}>
                <Link
                  href={item.href}
                  className="block py-3.5 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-zinc-950"
                >
                  <span className="block font-bold underline underline-offset-4">
                    {item.title}
                  </span>
                  <span className={cn("block", MUTED)}>{item.text}</span>
                </Link>
              </li>
            ))}
          </ul>
        </Panel>
      </motion.div>
    </OnboardingShell>
  );
}
