"use client";

import Image from "next/image";
import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { WRAP } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

import { HOW_IT_WORKS } from "./data";
import { BUTTON, FOCUS, Illustration, PAD, SectionHead } from "./ui";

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
}: Readonly<{ src: string; alt: string; width: number; height: number }>) {
  return (
    <Image
      src={src}
      alt={alt}
      width={width}
      height={height}
      sizes="(min-width: 1024px) 55vw, 100vw"
      className="h-auto max-h-[420px] w-auto max-w-full rounded-[18px] lg:max-h-full"
    />
  );
}

const PICTURES: ReactNode[] = [
  <Screenshot
    key="prices"
    src="/images/marketing/session-prices.webp"
    alt="The booking box on an expert’s profile, with session lengths and prices"
    width={1000}
    height={1200}
  />,
  <Screenshot
    key="dialog"
    src="/images/marketing/booking-dialog.webp"
    alt="Choosing a date and a time slot while booking"
    width={1680}
    height={1178}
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
    <Illustration />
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
    <Illustration />
  </div>,
];

export function HowItWorksSection() {
  const [active, setActive] = useState(0);
  const steps = useRef<(HTMLLIElement | null)[]>([]);

  // The step nearest the middle of the screen is the one the picture shows.
  useEffect(() => {
    let frame = 0;
    const pick = () => {
      frame = 0;
      const middle = window.innerHeight / 2;
      let best = 0;
      let distance = Infinity;
      steps.current.forEach((step, i) => {
        if (!step) return;
        const box = step.getBoundingClientRect();
        const away = Math.abs((box.top + box.bottom) / 2 - middle);
        if (away < distance) {
          distance = away;
          best = i;
        }
      });
      setActive(best);
    };
    const onScroll = () => {
      frame ||= window.requestAnimationFrame(pick);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.cancelAnimationFrame(frame);
    };
  }, []);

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
              <div className="mt-5 flex justify-center rounded-[22px] bg-[#0a0a0b] p-3.5 lg:hidden">
                {PICTURES[i]}
              </div>
            </li>
          ))}
        </ol>
        <div className="sticky top-[100px] hidden h-[calc(100vh-7.5rem)] min-h-[520px] overflow-hidden rounded-[32px] bg-[#0a0a0b] lg:block">
          {PICTURES.map((picture, i) => (
            <div
              key={HOW_IT_WORKS[i].title}
              className={cn(
                "absolute inset-0 flex items-center justify-center p-[30px] pb-14 transition-[opacity,transform,visibility] duration-500 motion-reduce:transition-none",
                i === active
                  ? "visible opacity-100"
                  : "invisible translate-y-8 opacity-0",
              )}
            >
              {picture}
            </div>
          ))}
          <p className="absolute bottom-[18px] left-[30px] text-sm text-[#c4c4cc]">
            {active + 1} of {HOW_IT_WORKS.length}
          </p>
        </div>
      </div>
    </section>
  );
}
