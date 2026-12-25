"use client";

import Image from "next/image";
import Link from "next/link";
import { useState, type ReactNode } from "react";

import { WRAP } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

import { HOW_IT_WORKS } from "./data";
import { BUTTON, FOCUS, PAD, SectionHead } from "./ui";
import { useNearestStep } from "./useNearestStep";

const LIBRARY = [
  {
    kind: "PDF",
    colour: "bg-[#1b45b4]",
    name: "Mock round notes",
    note: "From your expert, after your call",
  },
  {
    kind: "PDF",
    colour: "bg-[#6a1030]",
    name: "The resume guide",
    note: "Bought once, yours to keep",
  },
  {
    kind: "MP4",
    colour: "bg-[#0f6b52]",
    name: "A resume, rewritten live",
    note: "18 minutes, watched 12",
  },
  {
    kind: "ZIP",
    colour: "bg-[#2b0a2e]",
    name: "Practice sheets",
    note: "Class materials",
  },
];

function Screenshot({
  src,
  alt,
  width,
  height,
  className,
}: Readonly<{
  src: string;
  alt: string;
  width: number;
  height: number;
  className?: string;
}>) {
  return (
    <Image
      src={src}
      alt={alt}
      width={width}
      height={height}
      sizes="(min-width: 1024px) 55vw, 100vw"
      className={cn(
        "h-auto max-h-[420px] w-auto max-w-full rounded-[18px] lg:max-h-full",
        className,
      )}
    />
  );
}

/** The black booking window's step: it stands on pink, the other pictures on black. */
const ON_PINK = 1;
const backdrop = (step: number) =>
  step === ON_PINK ? "bg-page-soft" : "bg-[#0a0a0b]";

const PICTURES: ReactNode[] = [
  <Screenshot
    key="prices"
    src="/images/marketing/session-prices.webp"
    alt="The booking box on an expert’s profile, with session lengths and prices"
    width={1000}
    height={1558}
  />,
  <Screenshot
    key="dialog"
    className="drop-shadow-[0_12px_18px_rgb(0_0_0/0.45)] lg:drop-shadow-[0_28px_36px_rgb(0_0_0/0.5)]"
    src="/images/marketing/booking-dialog.webp"
    alt="Choosing a date and a time slot while booking"
    width={1680}
    height={1130}
  />,
  <div
    key="room"
    className="w-full max-w-[520px] text-white [@media(min-width:1280px)]:lg:[zoom:1.35] [@media(min-width:1800px)]:lg:[zoom:1.8]"
  >
    <div
      role="img"
      aria-label="A call in progress with your expert, you and a shared screen"
    >
      <div className="grid gap-2.5 rounded-2xl bg-white p-5 text-[#17131a]">
        <p className="text-[0.8125rem] text-zinc-600">
          Shared screen · resume.pdf
        </p>
        <span className="h-2 rounded-full bg-[#dcd8de]" />
        <span className="h-2 w-4/5 rounded-full bg-[#dcd8de]" />
        <span className="h-2 w-3/4 rounded-full bg-[#ffd54a]" />
        <span className="h-2 w-11/12 rounded-full bg-[#dcd8de]" />
        <span className="justify-self-end rounded-[10px] bg-[#6a1030] px-3 py-2 text-sm font-bold text-white">
          Say what changed because of you
        </span>
      </div>
      <div className="mt-2.5 grid grid-cols-2 gap-2.5 text-[0.8125rem]">
        <span className="grid h-24 place-items-center rounded-[14px] bg-[#1b45b4] font-bold">
          Your expert
        </span>
        <span className="grid h-24 place-items-center rounded-[14px] bg-[#6a1030] font-bold">
          You
        </span>
      </div>
      <div className="mt-3 flex justify-center gap-2 text-[0.8125rem] font-semibold">
        {["Mic", "Camera", "Share", "Leave"].map((control) => (
          <span
            key={control}
            className={cn(
              "rounded-[10px] px-3.5 py-2",
              control === "Leave" ? "bg-[#b3173f]" : "bg-[#2b2b33]",
            )}
          >
            {control}
          </span>
        ))}
      </div>
    </div>
  </div>,
  <div
    key="library"
    className="w-full max-w-[520px] text-white [@media(min-width:1280px)]:lg:[zoom:1.35] [@media(min-width:1800px)]:lg:[zoom:1.8]"
  >
    <p className="mb-3 font-headline text-3xl font-extrabold tracking-[-0.03em]">
      Your library
    </p>
    <ul>
      {LIBRARY.map((item) => (
        <li
          key={item.name}
          className="flex items-center gap-3.5 border-t border-[#33333b] py-3.5"
        >
          <span
            className={cn(
              "grid h-[54px] w-[46px] flex-none place-items-center rounded-lg font-headline text-[0.8125rem] font-extrabold",
              item.colour,
            )}
          >
            {item.kind}
          </span>
          <span>
            <b className="block">{item.name}</b>
            <small className="block text-[0.8125rem] text-[#b9b9c1]">
              {item.note}
            </small>
          </span>
        </li>
      ))}
    </ul>
    <p className="mt-2.5 rounded-xl bg-white px-4 py-3 font-bold text-[#111]">
      Next: Monday, 7:00 pm
    </p>
  </div>,
];

export function HowItWorksSection() {
  const [active, setActive] = useState(0);
  // The step nearest the middle of the screen is the one the picture shows.
  const steps = useNearestStep<HTMLLIElement>(setActive);

  return (
    <section
      id="how-it-works"
      aria-labelledby="how-heading"
      className={cn(PAD, "scroll-mt-20 bg-[#f6f2f3]")}
    >
      <SectionHead id="how-heading" title="How it works">
        <p>Four steps, from “who could help?” to the next booking.</p>
        <Link
          href="/explore/experts"
          className={cn(
            BUTTON,
            FOCUS,
            "mt-3.5 border-page-deep bg-page-deep text-white",
          )}
        >
          Find an expert
        </Link>
      </SectionHead>
      <div
        className={cn(
          WRAP,
          "grid items-start gap-[4vw] lg:grid-cols-[0.62fr_1.38fr]",
        )}
      >
        <ol>
          {HOW_IT_WORKS.map((step, i) => (
            <li
              key={step.title}
              ref={(node) => {
                steps.current[i] = node;
              }}
              className={cn(
                "flex flex-col justify-center border-l-2 border-page-line pb-12 pl-[18px] transition-opacity lg:min-h-[66vh] lg:border-l-0 lg:pb-0 lg:pl-0",
                i !== active && "lg:opacity-70",
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "font-headline text-7xl font-extrabold leading-[0.9] tracking-[-0.06em] text-page-deep lg:text-[clamp(5rem,9vw,13.75rem)]",
                  i !== active &&
                    "lg:text-transparent lg:[-webkit-text-stroke:2px_var(--page-deep)]",
                )}
              >
                {i + 1}
              </span>
              <h3 className="mb-2.5 mt-3.5">
                <button
                  type="button"
                  onClick={() => {
                    setActive(i);
                    steps.current[i]?.scrollIntoView({ block: "center" });
                  }}
                  className={cn(
                    FOCUS,
                    "min-h-12 text-left font-headline text-[clamp(1.875rem,3vw,4.5rem)] font-extrabold leading-[1.1] tracking-[-0.04em]",
                  )}
                >
                  {step.title}
                </button>
              </h3>
              <p className="max-w-[24em] text-[clamp(1.125rem,1.3vw,1.875rem)]">
                {step.description}
              </p>
              <div
                className={cn(
                  "mt-5 flex justify-center overflow-hidden rounded-[22px] p-3.5 lg:hidden",
                  backdrop(i),
                  i === ON_PINK && "px-4 pb-8 pt-5",
                )}
              >
                {PICTURES[i]}
              </div>
            </li>
          ))}
        </ol>
        <div
          className={cn(
            "sticky top-[100px] hidden h-[calc(100vh-7.5rem)] min-h-[520px] overflow-hidden rounded-[32px] transition-colors duration-500 motion-reduce:transition-none lg:block",
            backdrop(active),
          )}
        >
          {PICTURES.map((picture, i) => (
            <div
              key={HOW_IT_WORKS[i].title}
              className={cn(
                "absolute inset-0 flex items-center justify-center p-[clamp(1.875rem,3vw,3.5rem)] transition-[opacity,transform,visibility] duration-500 motion-reduce:transition-none",
                i === active
                  ? "visible opacity-100"
                  : "invisible translate-y-8 opacity-0",
              )}
            >
              {picture}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
