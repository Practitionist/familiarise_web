import {
  CalendarCheck,
  FileText,
  Mic,
  PhoneOff,
  User,
  Video,
} from "lucide-react";

import { cn } from "@/utils/tailwind";

/* Drawings of the product, not screenshots: no names, prices or ratings. */

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri"];
const TIMES = ["10:00 AM", "4:30 PM", "7:00 PM"];

function Frame({
  children,
  className,
}: Readonly<{ children: React.ReactNode; className?: string }>) {
  return (
    <div
      aria-hidden
      className={cn(
        "rounded-3xl border border-zinc-200 bg-white p-5 text-zinc-900 shadow-2xl",
        className,
      )}
    >
      {children}
    </div>
  );
}

export function BookingMockup({ session }: Readonly<{ session: string }>) {
  return (
    <Frame>
      <div className="flex items-center gap-3">
        <span className="flex h-12 w-12 items-center justify-center rounded-full bg-indigo-100">
          <User className="h-6 w-6 text-indigo-600" />
        </span>
        <div>
          <p className="font-bold">{session}</p>
          <p className="text-fluid-sm text-zinc-500">
            1:1 video call · your expert&apos;s price
          </p>
        </div>
      </div>
      <div className="mt-5 grid grid-cols-5 gap-2 text-center text-fluid-xs">
        {DAYS.map((day, i) => (
          <span
            key={day}
            className={cn(
              "rounded-xl border py-3",
              i === 1
                ? "border-indigo-600 bg-indigo-600 text-white"
                : "border-zinc-200",
            )}
          >
            {day}
          </span>
        ))}
      </div>
      <div className="mt-3 flex gap-2 text-fluid-xs">
        {TIMES.map((time, i) => (
          <span
            key={time}
            className={cn(
              "flex-1 rounded-full border py-2 text-center",
              i === 2 ? "border-indigo-600 font-semibold" : "border-zinc-200",
            )}
          >
            {time}
          </span>
        ))}
      </div>
      <p className="mt-5 rounded-xl bg-lime-300 py-3 text-center font-bold">
        Confirm and pay
      </p>
      <p className="mt-3 text-center text-fluid-xs text-zinc-500">
        Illustration
      </p>
    </Frame>
  );
}

export function CallMockup() {
  return (
    <Frame className="bg-zinc-900 text-white">
      <div className="grid grid-cols-2 gap-3">
        {["You", "Your expert"].map((label) => (
          <div
            key={label}
            className="flex aspect-[4/5] flex-col items-center justify-center gap-3 rounded-2xl bg-zinc-800"
          >
            <User className="h-10 w-10 text-zinc-500" />
            <span className="text-fluid-xs text-zinc-300">{label}</span>
          </div>
        ))}
      </div>
      <div className="mt-4 flex justify-center gap-3">
        {[Mic, Video].map((Icon) => (
          <span key={Icon.displayName} className="rounded-full bg-zinc-700 p-3">
            <Icon className="h-4 w-4" />
          </span>
        ))}
        <span className="rounded-full bg-red-500 p-3">
          <PhoneOff className="h-4 w-4" />
        </span>
      </div>
    </Frame>
  );
}

export function NotesMockup() {
  return (
    <Frame>
      <p className="flex items-center gap-2 font-bold">
        <FileText className="h-5 w-5 text-indigo-600" />
        resume.pdf
      </p>
      <div className="mt-4 space-y-2">
        {["w-full", "w-5/6", "w-2/3"].map((width) => (
          <div key={width} className={cn("h-3 rounded bg-zinc-100", width)} />
        ))}
        <p className="rounded-xl bg-amber-100 p-3 text-fluid-sm">
          Note: lead with the project, not the coursework.
        </p>
        {["w-full", "w-3/4"].map((width) => (
          <div key={width} className={cn("h-3 rounded bg-zinc-100", width)} />
        ))}
      </div>
      <p className="mt-4 flex items-center gap-2 text-fluid-xs text-zinc-500">
        <CalendarCheck className="h-4 w-4" />
        Attached to your booking
      </p>
    </Frame>
  );
}
