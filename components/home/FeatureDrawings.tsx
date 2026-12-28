"use client";

import { Star } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";

import { cn } from "@/utils/tailwind";

import type { FeatureId } from "./data";

const HEAD = "mb-3.5 font-bold";
const FOOT = "mt-3.5 text-sm text-zinc-600";
const CONTROL =
  "min-h-11 rounded-[10px] border-[1.5px] border-[#8d8891] px-3.5 py-1.5 text-sm font-semibold focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[#6a1030]";
const PRESSED = "border-[#17131a] bg-[#17131a] text-white";

function Panel({
  className,
  children,
}: Readonly<{ className?: string; children: ReactNode }>) {
  return (
    <div
      className={cn(
        "flex w-full max-w-[600px] flex-col justify-center rounded-[20px] bg-white p-4 text-left text-[#17131a] lg:min-h-[330px] lg:p-[clamp(1rem,2.4vw,1.875rem)] [@media(min-width:1280px)_and_(min-height:800px)]:lg:[zoom:1.25] [@media(min-width:1800px)_and_(min-height:930px)]:lg:[zoom:1.65]",
        className,
      )}
    >
      {children}
    </div>
  );
}

const CALL_CONTROLS = [
  { off: "Mute", on: "Unmute" },
  { off: "Camera off", on: "Camera on" },
  { off: "Share screen", on: "Stop sharing" },
];

function Video() {
  const [on, setOn] = useState<string[]>([]);
  return (
    <Panel className="bg-[#17171d] text-white">
      <div className="grid grid-cols-[2fr_1fr] grid-rows-[84px_84px] gap-2.5 lg:grid-rows-[110px_110px]">
        <div className="row-span-2 flex flex-col gap-3 rounded-xl bg-white p-4 text-[#17131a]">
          <small className="text-sm">Your expert is sharing</small>
          <span className="h-2.5 rounded-full bg-[#d9d5dc]" />
          <span className="h-2.5 rounded-full bg-[#d9d5dc]" />
          <span className="h-2.5 w-3/5 rounded-full bg-[#ffd54a]" />
        </div>
        <span className="grid place-items-center rounded-xl bg-[#1b45b4] text-center text-sm font-extrabold">
          Your expert
        </span>
        <span className="grid place-items-center rounded-xl bg-[#6a1030] text-center text-sm font-extrabold">
          {on.includes("Camera off") ? "Camera off" : "You"}
        </span>
      </div>
      <div className="mt-3.5 flex flex-wrap justify-center gap-2">
        {CALL_CONTROLS.map((control) => {
          const pressed = on.includes(control.off);
          return (
            <button
              key={control.off}
              type="button"
              aria-pressed={pressed}
              onClick={() =>
                setOn((now) =>
                  pressed
                    ? now.filter((name) => name !== control.off)
                    : [...now, control.off],
                )
              }
              className={cn(
                CONTROL,
                "border-[#55555f] focus-visible:outline-white",
                pressed && "bg-white text-[#111]",
              )}
            >
              {pressed ? control.on : control.off}
            </button>
          );
        })}
      </div>
    </Panel>
  );
}

const WEEK = [
  { day: "Mon 4", slots: ["7:00 pm", "8:30 pm"] },
  { day: "Tue 5", slots: ["6:00 pm"] },
  { day: "Wed 6", slots: ["7:00 pm", "9:00 pm"] },
  { day: "Thu 7", slots: ["8:00 pm"] },
  { day: "Sat 9", slots: ["10:00 am", "11:30 am", "4:00 pm"] },
];

function Scheduling() {
  const [picked, setPicked] = useState("");
  return (
    <Panel>
      <p className={HEAD}>Times shown in IST</p>
      <div className="grid grid-cols-3 gap-x-2 gap-y-4 lg:grid-cols-5">
        {WEEK.map(({ day, slots }) => (
          <div key={day} className="flex flex-col gap-2 text-center">
            <b className="whitespace-nowrap border-b-2 border-[#17131a] pb-1.5 text-sm">
              {day}
            </b>
            {slots.map((slot) => {
              const value = `${day}, ${slot}`;
              return (
                <button
                  key={slot}
                  type="button"
                  aria-pressed={picked === value}
                  aria-label={value}
                  onClick={() => setPicked(value)}
                  className={cn(
                    CONTROL,
                    "whitespace-nowrap px-0.5 text-[0.8125rem]",
                    picked === value && PRESSED,
                  )}
                >
                  {slot}
                </button>
              );
            })}
          </div>
        ))}
      </div>
      <p className={FOOT} aria-live="polite">
        {picked ? `You picked ${picked}.` : "Pick a time."}
      </p>
    </Panel>
  );
}

function Payments() {
  return (
    <Panel>
      <p className={HEAD}>Before you pay</p>
      <dl>
        {[
          ["One-to-one call, 60 min", "₹1,200"],
          ["Booking fee", "₹0"],
        ].map(([term, value]) => (
          <div
            key={term}
            className="flex justify-between gap-3.5 border-t-[1.5px] border-dashed border-[#c9c4cc] py-4"
          >
            <dt>{term}</dt>
            <dd className="whitespace-nowrap font-bold">{value}</dd>
          </div>
        ))}
        <div className="flex items-center justify-between gap-3.5 border-y-[2.5px] border-[#17131a] py-4 font-headline text-[2rem] font-extrabold">
          <dt>Total</dt>
          <dd className="whitespace-nowrap">₹1,200</dd>
        </div>
      </dl>
      <p className={FOOT}>
        Paid through Razorpay. We don’t store card details.
      </p>
    </Panel>
  );
}

function Rows({
  head,
  rows,
  foot,
}: Readonly<{
  head: string;
  rows: [string, string, string][];
  foot: string;
}>) {
  return (
    <Panel>
      <p className={HEAD}>{head}</p>
      <ul>
        {rows.map(([mark, title, note]) => (
          <li
            key={mark}
            className="flex items-center gap-4 border-t-[1.5px] border-[#e4e1e6] py-3.5"
          >
            <b className="w-[76px] flex-none whitespace-nowrap font-headline text-[1.375rem] font-extrabold text-[#6a1030]">
              {mark}
            </b>
            <span className="font-bold">
              {title}
              <small className="block text-sm font-normal text-zinc-600">
                {note}
              </small>
            </span>
          </li>
        ))}
      </ul>
      <p className={FOOT}>{foot}</p>
    </Panel>
  );
}

function Recordings() {
  const [agreed, setAgreed] = useState(false);
  return (
    <Panel>
      <p className={HEAD}>Record this call?</p>
      <div className="flex items-center justify-between border-t-[1.5px] border-[#e4e1e6] py-3.5 text-xl font-bold">
        <span>Your expert</span>
        <span
          className={cn(
            CONTROL,
            PRESSED,
            "grid min-w-[120px] place-items-center",
          )}
        >
          Agrees
        </span>
      </div>
      <div className="flex items-center justify-between border-t-[1.5px] border-[#e4e1e6] py-3.5 text-xl font-bold">
        <span>You</span>
        <button
          type="button"
          aria-pressed={agreed}
          aria-label="You agree"
          onClick={() => setAgreed((now) => !now)}
          className={cn(CONTROL, "min-w-[120px]", agreed && PRESSED)}
        >
          {agreed ? "Agrees" : "Not yet"}
        </button>
      </div>
      <p
        aria-live="polite"
        className={cn(
          "mt-2 flex items-center gap-3 rounded-xl p-[18px] font-bold",
          agreed ? "bg-[#fde4e8] text-[#8d0f2f]" : "bg-[#f1eff2]",
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            "h-4 w-4 flex-none rounded-full",
            agreed ? "bg-[#c4123f] motion-safe:animate-pulse" : "bg-[#8d8891]",
          )}
        />
        {agreed ? "Recording, because you both agreed" : "Not recording"}
      </p>
    </Panel>
  );
}

function Ratings() {
  const [stars, setStars] = useState(4);
  return (
    <Panel className="items-center text-center">
      <p className={HEAD}>How was your call?</p>
      <fieldset aria-label="Your rating" className="flex gap-1">
        {[1, 2, 3, 4, 5].map((n) => (
          <button
            key={n}
            type="button"
            aria-label={n === 1 ? "1 star" : `${n} stars`}
            aria-pressed={n === stars}
            onClick={() => setStars(n)}
            className="grid h-[52px] w-[52px] place-items-center rounded-lg focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-[#6a1030]"
          >
            <Star
              aria-hidden="true"
              className={cn(
                "h-10 w-10 fill-current",
                n <= stars ? "text-[#17131a]" : "text-[#d5d1d8]",
              )}
            />
          </button>
        ))}
      </fieldset>
      <p className="mt-5 max-w-[16em] font-headline text-[1.625rem] font-extrabold leading-tight">
        “Stopped me at the right moment and asked why.”
      </p>
      <p className={FOOT} aria-live="polite">
        {stars} of 5 stars chosen
      </p>
    </Panel>
  );
}

function Verified() {
  return (
    <Panel className="items-center text-center">
      <p className="font-headline text-3xl font-extrabold">Your expert</p>
      <ul className="mt-4 w-full">
        {[
          "Profile reviewed",
          "Documents reviewed",
          "Listed in the directory",
        ].map((check) => (
          <li
            key={check}
            className="border-t-[1.5px] border-[#e4e1e6] py-3 font-semibold"
          >
            <span aria-hidden="true" className="font-extrabold text-[#0f6b52]">
              ✓{" "}
            </span>
            {check}
          </li>
        ))}
      </ul>
    </Panel>
  );
}

const OPENING = [
  { id: 1, mine: false, text: "Send me the job description before Wednesday." },
  { id: 2, mine: true, text: "Sending it tonight. Should I add my resume?" },
  { id: 3, mine: false, text: "Yes please. One page is plenty." },
];

function Messaging() {
  const [messages, setMessages] = useState(OPENING);
  const [draft, setDraft] = useState("");
  const send = (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text) return;
    setMessages((now) =>
      [...now, { id: now[now.length - 1].id + 1, mine: true, text }].slice(-4),
    );
    setDraft("");
  };
  return (
    <Panel>
      <p className={HEAD}>Your expert</p>
      <ul className="flex flex-col gap-2">
        {messages.map((message) => (
          <li
            key={message.id}
            className={cn(
              "max-w-[80%] break-words rounded-[14px] px-3.5 py-2.5",
              message.mine
                ? "self-end rounded-br-[4px] bg-[#1b45b4] text-white"
                : "self-start rounded-bl-[4px] bg-[#f1eff2]",
            )}
          >
            {message.text}
          </li>
        ))}
      </ul>
      <form onSubmit={send} className="mt-4 flex gap-2">
        <input
          type="text"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          aria-label="Message your expert"
          placeholder="Write a message"
          autoComplete="off"
          className="min-h-[46px] min-w-0 flex-1 rounded-xl border-[1.5px] border-[#8d8891] bg-white px-3.5"
        />
        <button type="submit" className={CONTROL}>
          Send
        </button>
      </form>
    </Panel>
  );
}

const CASE_STEPS = [
  { title: "Opened", note: "Wed, 7:12 pm", state: "done" },
  { title: "Picked up by support", note: "Wed, 7:40 pm", state: "done" },
  { title: "Checking the session record", note: "In progress", state: "now" },
  { title: "Decision, and a refund if due", note: "Next", state: "next" },
];

function Support() {
  return (
    <Panel>
      <p className={HEAD}>Case: the call didn’t start</p>
      <p className="mb-4 self-start rounded-md bg-[#fde4e8] px-2.5 py-1 text-sm font-bold text-[#8d0f2f]">
        High priority
      </p>
      <ol>
        {CASE_STEPS.map((step) => (
          <li
            key={step.title}
            className={cn(
              "relative border-l-[3px] pb-4 pl-5 last:pb-0",
              step.state === "done" ? "border-[#17131a]" : "border-[#d5d1d8]",
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                "absolute -left-2 top-1.5 h-[13px] w-[13px] rounded-full",
                step.state === "done" && "bg-[#17131a]",
                step.state === "now" &&
                  "border-[3px] border-[#6a1030] bg-white",
                step.state === "next" && "bg-[#d5d1d8]",
              )}
            />
            <b className="block">{step.title}</b>
            <small className="block text-sm text-zinc-600">{step.note}</small>
          </li>
        ))}
      </ol>
    </Panel>
  );
}

function Documents() {
  return (
    <Panel className="gap-[18px] lg:flex-row lg:items-center">
      <div className="grid flex-1 gap-3 border-[1.5px] border-[#d5d1d8] p-5 shadow-[8px_8px_0_#ece9ee]">
        <b>Your name</b>
        <span className="h-2 w-3/4 rounded-full bg-[#dcd8de]" />
        <span className="h-2 rounded-full bg-[#dcd8de]" />
        <span className="h-2 w-3/4 rounded-full bg-[#ffd54a]" />
        <span className="h-2 rounded-full bg-[#dcd8de]" />
        <span className="h-2 w-3/4 rounded-full bg-[#ffd54a]" />
      </div>
      <div className="grid flex-1 gap-3">
        {[
          "Lead with the project, not the college.",
          "Which part did you build?",
        ].map((note) => (
          <p
            key={note}
            className="border-l-4 border-[#6a1030] py-1 pl-3 text-[0.9375rem]"
          >
            <b className="block text-[0.8125rem]">Your expert</b>
            {note}
          </p>
        ))}
        <p className="text-sm text-zinc-600">resume.pdf · 240 KB</p>
      </div>
    </Panel>
  );
}

function Seats() {
  const [open, setOpen] = useState(false);
  return (
    <Panel>
      <p className={HEAD}>System design from the ground up</p>
      <div aria-hidden="true" className="grid grid-cols-5 gap-2">
        {Array.from({ length: 20 }, (_, i) => (
          <span
            key={`seat-${i + 1}`}
            className={cn(
              "h-[38px] rounded-b rounded-t-[10px] border-2 border-[#6a1030]",
              i < 12 && "bg-[#6a1030]",
              i >= 15 && !open && "border-dashed border-[#c9c4cc]",
            )}
          />
        ))}
      </div>
      <p
        aria-live="polite"
        className="mb-3 mt-4 font-headline text-3xl font-extrabold"
      >
        {open ? "8 of 20 seats left" : "3 of 15 seats left"}
      </p>
      <button
        type="button"
        aria-pressed={open}
        onClick={() => setOpen((now) => !now)}
        className={cn(CONTROL, "self-start", open && PRESSED)}
      >
        {open
          ? "Host view: close the extra seats"
          : "Host view: open 5 more seats"}
      </button>
    </Panel>
  );
}

export const FEATURE_DRAWINGS: Record<FeatureId, ReactNode> = {
  video: <Video />,
  schedule: <Scheduling />,
  payments: <Payments />,
  dashboard: (
    <Rows
      head="Coming up"
      rows={[
        ["Mon 4", "Writing that gets read", "Class, 7:00 pm"],
        ["Wed 6", "Mock round with your expert", "One-to-one, 7:00 pm"],
        ["Tue 12", "Guesstimates, out loud", "Webinar, 7:30 pm"],
      ]}
      foot="Reminders arrive about a day, an hour and 15 minutes ahead, by email and in the app."
    />
  ),
  recordings: <Recordings />,
  reviews: <Ratings />,
  verified: <Verified />,
  messaging: <Messaging />,
  support: <Support />,
  documents: <Documents />,
  materials: (
    <Rows
      head="Practice circle, materials"
      rows={[
        ["W1", "Arrays without panic", "Sheet, 12 problems"],
        ["W2", "Two pointers", "Notes and worked answers"],
        ["W3", "Trees, drawn by hand", "Video, 24 minutes"],
      ]}
      foot="Yours to open alongside the class."
    />
  ),
  seats: <Seats />,
};
