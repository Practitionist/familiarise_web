"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { useWatch } from "react-hook-form";
import { z } from "zod";

import { requireJsonResponse } from "@/lib/fetch-helpers";

const OpenHoursSchema = z.object({
  hasHours: z.boolean(),
  sessionsAWeek: z.number(),
});

/** What the hours mean for this offering; null when there is nothing to say. */
function noteFor(
  type: "consultation" | "subscription",
  { hasHours, sessionsAWeek }: z.infer<typeof OpenHoursSchema>,
): { text: string; link: string; warns: boolean } | null {
  if (!hasHours) {
    return {
      text:
        type === "consultation"
          ? "You have no open hours, so learners can't pick a time for this yet."
          : "You have no open hours, so sessions and trials can't be scheduled yet.",
      link: "Set your hours",
      warns: true,
    };
  }
  if (sessionsAWeek === 0) {
    return {
      text: "Your open hours are too short for a session this long.",
      link: "Edit your hours",
      warns: true,
    };
  }
  if (type === "consultation") return null;
  return {
    text: `Your open hours can fit about ${sessionsAWeek} session${sessionsAWeek === 1 ? "" : "s"} a week. You schedule them after someone buys.`,
    link: "Edit your hours",
    warns: false,
  };
}

/** The expert's own open hours, said beside a 1:1 offering's session length. */
export function OpenHoursNote({
  type,
  consultantId,
}: Readonly<{ type: "consultation" | "subscription"; consultantId: string }>) {
  const hours = useWatch({
    name:
      type === "consultation" ? "durationInHours" : "sessionDurationInHours",
  });
  const sessionMinutes = Math.round(Number(hours) * 60);
  const base = `/dashboard/consultant/${encodeURIComponent(consultantId)}`;
  const { data } = useQuery({
    queryKey: ["open-hours", consultantId, sessionMinutes],
    queryFn: async () =>
      OpenHoursSchema.parse(
        await requireJsonResponse(
          await fetch(
            `/api${base}/open-hours?sessionMinutes=${sessionMinutes}`,
          ),
          "Couldn't read your open hours",
        ),
      ),
    enabled: sessionMinutes >= 30,
    staleTime: 60_000,
    placeholderData: (previous) => previous,
  });
  const note = data ? noteFor(type, data) : null;
  if (!note) return null;
  return (
    <p
      className={`mb-4 text-sm ${note.warns ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground"}`}
    >
      {note.text}{" "}
      <Link
        href={`${base}/availability`}
        className="font-medium underline underline-offset-4"
      >
        {note.link}
      </Link>
    </p>
  );
}
