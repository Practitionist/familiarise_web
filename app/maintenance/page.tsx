"use client";

import { useEffect, useState } from "react";
import { z } from "zod";

import { BrandWordmark } from "@/components/brand/BrandWordmark";
import { hanken } from "@/components/marketing/font";
import { HEADING, WRAP } from "@/components/marketing/Section";
import { COMPANY_INFO } from "@/lib/company";
import { cn } from "@/utils/tailwind";

import { returnPath } from "./return-path";

const CHECK_EVERY_MS = 30_000;

const HEALTH = z.object({
  maintenance: z.object({
    phase: z.string(),
    reason: z.string().nullable().optional(),
    estimatedEnd: z.string().nullable().optional(),
  }),
});

const india = (options: Intl.DateTimeFormatOptions, date: Date) =>
  new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    ...options,
  }).format(date);

/** The expected return in India time; null when unset, unreadable or past. */
function returnTime(estimatedEnd: string | null) {
  const end = new Date(estimatedEnd ?? "");
  if (Number.isNaN(end.getTime()) || end.getTime() <= Date.now()) return null;
  const clock = india({ hour: "numeric", minute: "2-digit" }, end);
  const day = india({ day: "numeric", month: "long" }, end);
  const today = day === india({ day: "numeric", month: "long" }, new Date());
  return today
    ? { short: clock, long: `${clock} today` }
    : { short: `${clock}, ${day}`, long: `${clock} on ${day}` };
}

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

export default function MaintenancePage() {
  const [estimatedEnd, setEstimatedEnd] = useState<string | null>(null);
  const [reason, setReason] = useState<string | null>(null);
  const [back, setBack] = useState(false);

  useEffect(() => {
    // `mayReload` is false on the first check: a page that was just rewritten
    // here would otherwise reload at once, over and over, if the two disagree.
    const check = async (mayReload: boolean) => {
      try {
        const res = await fetch("/api/health");
        const { maintenance } = HEALTH.parse(await res.json());
        // Reduced service keeps the site open, so only OFFLINE holds people here.
        if (maintenance.phase !== "OFFLINE") {
          const path = returnPath(window.location);
          if (path === null && !mayReload) return;
          setBack(true);
          clearInterval(interval);
          if (path === null) window.location.reload();
          else window.location.replace(path);
          return;
        }
        setEstimatedEnd(maintenance.estimatedEnd ?? null);
        setReason(maintenance.reason ?? null);
      } catch {
        // The health check is exempt from maintenance; try again next time.
      }
    };

    const interval = setInterval(() => void check(true), CHECK_EVERY_MS);
    void check(false);
    return () => clearInterval(interval);
  }, []);

  const time = returnTime(estimatedEnd);
  let title = "We’re fixing a few things.";
  if (back) title = "We’re back. Taking you in.";
  else if (time) title = `${title} Back by ${time.short}.`;

  return (
    <main
      className={cn(
        hanken.variable,
        "flex min-h-screen flex-col bg-black text-white",
      )}
    >
      <header className={cn(WRAP, "flex min-h-20 items-center")}>
        <BrandWordmark size="md" tone="inverse" />
      </header>
      <div
        className={cn(WRAP, "flex flex-1 flex-col justify-center pb-24 pt-8")}
      >
        <h1 className={cn(HEADING, "max-w-[11em]")}>{title}</h1>
        <div className="mt-6 max-w-[36em] space-y-4 text-lg text-zinc-300">
          {back ? (
            <p role="status">Opening the page you were on.</p>
          ) : (
            <>
              <p>
                {reason
                  ? sentence(reason)
                  : "Familiarise is closed for a short while."}{" "}
                Your bookings, files and payments are safe.
              </p>
              <p>
                {time
                  ? `That’s ${time.long}, India time.`
                  : "We don’t have a time yet."}{" "}
                This page checks every 30 seconds and opens by itself.
              </p>
            </>
          )}
        </div>
        {!back && (
          <ul className="mt-10 max-w-[44rem] border-b border-zinc-700">
            {[
              [
                "Is your session today?",
                "Keep this page open. When we’re back, join from your booking as usual.",
              ],
              ["Need us now?", `Write to ${COMPANY_INFO.email}.`],
            ].map(([question, answer]) => (
              <li
                key={question}
                className="grid gap-x-8 gap-y-1 border-t border-zinc-700 py-4 sm:grid-cols-[14rem_1fr]"
              >
                <b>{question}</b>
                <span className="text-zinc-300">{answer}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </main>
  );
}
