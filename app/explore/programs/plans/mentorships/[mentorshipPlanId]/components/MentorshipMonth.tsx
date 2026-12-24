"use client";

import { useState } from "react";

import { FOCUS_LIGHT, SILVER } from "@/components/explore/details/styles";
import { cn } from "@/utils/tailwind";

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
/** Which days of a week hold its sessions, by how many there are. */
const SESSION_DAYS: Record<number, number[]> = {
  1: [2],
  2: [1, 4],
  3: [0, 2, 4],
  4: [0, 1, 3, 4],
  5: [0, 1, 2, 3, 4],
  6: [0, 1, 2, 3, 4, 5],
  7: [0, 1, 2, 3, 4, 5, 6],
};

interface Props {
  sessionsPerWeek: number;
  totalSessions: number;
  /** The plan's length in weeks. */
  weeks: number;
  /** "1 hour". */
  sessionLength: string;
  mentor: string;
}

export function MentorshipMonth({
  sessionsPerWeek,
  totalSessions,
  weeks,
  sessionLength,
  mentor,
}: Readonly<Props>) {
  const [week, setWeek] = useState(0);
  const sessionDays = SESSION_DAYS[Math.min(7, sessionsPerWeek)];
  const [day, setDay] = useState(sessionDays?.[0] ?? 0);
  if (!sessionDays || !(totalSessions > 0)) return null;

  const shownWeeks = Math.min(4, Math.max(1, weeks));
  const chatDay = DAYS.findIndex(
    (_, index) => index > sessionDays[0] && !sessionDays.includes(index),
  );
  const dayOf = (index: number) => {
    const slot = sessionDays.indexOf(index);
    const number = week * sessionDays.length + slot + 1;
    if (slot >= 0 && number <= totalSessions) {
      return {
        kind: "Session",
        session: true,
        text: `Session ${number} of ${totalSessions}: ${sessionLength} with ${mentor}.`,
      };
    }
    if (index === chatDay) {
      return {
        kind: "Chat",
        session: false,
        text: "Send a question or a file in chat. It stays open for the whole plan.",
      };
    }
    if (index === 6) {
      return { kind: "Rest", session: false, text: "A day off." };
    }
    return {
      kind: "Your time",
      session: false,
      text: "Time to try things on your own.",
    };
  };

  return (
    <section
      aria-labelledby="month-heading"
      className="mt-[clamp(2rem,3.4vw,3.5rem)] rounded-[30px] bg-black p-[clamp(1.25rem,3.4vw,2.75rem)] text-white"
    >
      <h2
        id="month-heading"
        className="font-headline text-[clamp(2rem,3vw,4rem)] font-extrabold leading-none tracking-[-0.04em]"
      >
        What a {weeks >= 4 ? "month" : "week"}{" "}
        <span className={SILVER}>looks like</span>
      </h2>
      <p className="mt-3 max-w-[40em] text-zinc-300">
        An illustration of a typical rhythm: {sessionsPerWeek}{" "}
        {sessionsPerWeek === 1 ? "session" : "sessions"} a week, {totalSessions}{" "}
        in all. You and {mentor} agree the real days.
      </p>
      {shownWeeks > 1 && (
        <div
          role="group"
          aria-label="Week"
          className="mt-6 flex gap-1.5 md:gap-2"
        >
          {Array.from({ length: shownWeeks }, (_, index) => (
            <button
              key={index}
              type="button"
              aria-pressed={index === week}
              onClick={() => setWeek(index)}
              className={cn(
                FOCUS_LIGHT,
                "min-h-14 flex-1 whitespace-nowrap rounded-[14px] border-[1.5px] text-sm font-bold md:text-base",
                index === week
                  ? "border-white bg-white text-zinc-950"
                  : "border-zinc-500",
              )}
            >
              Week {index + 1}
            </button>
          ))}
        </div>
      )}
      <div
        role="group"
        aria-label="Day"
        className="mt-4 grid gap-1.5 md:grid-cols-7"
      >
        {DAYS.map((label, index) => {
          const { kind, session } = dayOf(index);
          return (
            <button
              key={label}
              type="button"
              aria-pressed={index === day}
              onClick={() => setDay(index)}
              className={cn(
                FOCUS_LIGHT,
                "flex min-h-[3.25rem] min-w-0 items-center gap-3 rounded-[14px] p-2.5 text-left text-sm md:min-h-32 md:flex-col md:items-start md:justify-between",
                session
                  ? "bg-gradient-to-br from-white to-zinc-400 text-zinc-950"
                  : "bg-zinc-900",
                index === day &&
                  "ring-[3px] ring-white ring-offset-2 ring-offset-black",
              )}
            >
              <b className="w-10">{label}</b>
              <span>{kind}</span>
            </button>
          );
        })}
      </div>
      <p
        aria-live="polite"
        className="mt-5 min-h-[5rem] border-t-[1.5px] border-zinc-800 pt-4"
      >
        <b>
          Week {week + 1} · {DAYS[day]}
        </b>
        <br />
        {dayOf(day).text}
      </p>
    </section>
  );
}
