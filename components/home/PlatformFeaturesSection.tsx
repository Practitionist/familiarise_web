"use client";

import {
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";

import { WRAP } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

import { PLATFORM_FEATURES } from "./data";
import { FEATURE_DRAWINGS } from "./FeatureDrawings";
import { FOCUS, PAD, SectionHead } from "./ui";
import { useNearestStep } from "./useNearestStep";

/** From this width the list sits beside the panel; below it each row folds its own open. */
const SIDE_BY_SIDE = "(min-width: 1024px)";
const sideBySide = () => window.matchMedia(SIDE_BY_SIDE).matches;

/**
 * The twelve features. On a wide screen tall enough for the whole list
 * (`[@media(min-width:1024px)_and_(min-height:660px)]`), the list and its
 * picture stay put while a step per feature scrolls past behind them.
 */
export function PlatformFeaturesSection() {
  const [selected, setSelected] = useState(0);
  const [folded, setFolded] = useState(false);
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const steps = useNearestStep<HTMLDivElement>(setSelected);

  /** While the section stays put, choosing a feature scrolls to its step. */
  const scrollToStep = (i: number) => {
    const step = steps.current[i];
    if (step?.offsetHeight) {
      step.scrollIntoView({ block: "center", behavior: "instant" });
    }
  };

  const choose = (i: number) => {
    const phone = !sideBySide();
    setFolded(phone && i === selected && !folded);
    setSelected(i);
    if (phone) buttons.current[i]?.scrollIntoView({ block: "nearest" });
    else scrollToStep(i);
  };

  const onKeyDown = (event: KeyboardEvent, i: number) => {
    const last = PLATFORM_FEATURES.length - 1;
    const to = {
      ArrowDown: i === last ? 0 : i + 1,
      ArrowUp: i === 0 ? last : i - 1,
      Home: 0,
      End: last,
    }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    buttons.current[to]?.focus({ preventScroll: sideBySide() });
    if (sideBySide()) {
      setSelected(to);
      scrollToStep(to);
    }
  };

  return (
    <section aria-labelledby="features" className={PAD}>
      <SectionHead
        id="features"
        title="Everything you need around the conversation"
      >
        <p>
          <span className="[@media(min-width:1024px)_and_(min-height:660px)]:hidden">
            Choose one to see it.
          </span>
          <span className="hidden [@media(min-width:1024px)_and_(min-height:660px)]:inline">
            Scroll or choose one.
          </span>{" "}
          These are drawings with sample details.
        </p>
      </SectionHead>
      <div className="relative [@media(min-width:1024px)_and_(min-height:660px)]:h-[calc(100vh-7.5rem+11*var(--step))] [--step:32vh]">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-[calc((100vh-7.5rem-var(--step))/2)] hidden [@media(min-width:1024px)_and_(min-height:660px)]:block"
        >
          {PLATFORM_FEATURES.map((feature, i) => (
            <div
              key={feature.id}
              ref={(node) => {
                steps.current[i] = node;
              }}
              className="h-[var(--step)]"
            />
          ))}
        </div>
        <div
          className={cn(
            WRAP,
            "lg:grid lg:grid-cols-[minmax(0,0.75fr)_minmax(0,1.7fr)] lg:grid-rows-[repeat(12,auto)] lg:gap-x-[4vw] [@media(min-width:1024px)_and_(min-height:660px)]:sticky [@media(min-width:1024px)_and_(min-height:660px)]:top-[100px] [@media(min-width:1024px)_and_(min-height:660px)]:h-[calc(100vh-7.5rem)] [@media(min-width:1024px)_and_(min-height:660px)]:grid-rows-[repeat(12,minmax(0,1fr))]",
          )}
        >
          {/* One box for every feature on a wide screen; only what is in it changes. */}
          <div
            aria-hidden="true"
            className="hidden rounded-[32px] bg-[#0a0a0b] lg:col-start-2 lg:block lg:[grid-row:1/-1]"
          />
          {PLATFORM_FEATURES.map((feature, i) => {
            const chosen = i === selected;
            const expanded = chosen && !folded;
            return (
              <div key={feature.id} className="contents">
                <button
                  type="button"
                  id={`feature-${feature.id}`}
                  ref={(node) => {
                    buttons.current[i] = node;
                  }}
                  aria-expanded={expanded}
                  aria-controls={`panel-${feature.id}`}
                  onClick={() => choose(i)}
                  onKeyDown={(event) => onKeyDown(event, i)}
                  style={{ "--row": i + 1 } as CSSProperties}
                  className={cn(
                    FOCUS,
                    "flex min-h-[58px] w-full scroll-mt-20 items-center justify-between gap-3.5 border-t-[1.5px] border-page-line py-2 pr-4 text-left font-headline text-[clamp(1.3125rem,1.6vw,2.5rem)] font-extrabold leading-tight tracking-[-0.025em] transition-[padding,background-color,color] duration-500 motion-reduce:transition-none lg:col-start-1 lg:min-h-[clamp(58px,4.2vw,104px)] lg:[grid-row:var(--row)] [@media(min-width:1024px)_and_(min-height:660px)]:min-h-0 [@media(min-width:1024px)_and_(min-height:660px)]:py-0 [@media(min-width:1024px)_and_(min-height:660px)]:text-[clamp(1.125rem,min(1.6vw,2.7vh),2.5rem)]",
                    i === PLATFORM_FEATURES.length - 1 && "border-b-[1.5px]",
                    chosen
                      ? "lg:rounded-xl lg:border-transparent lg:bg-[#0a0a0b] lg:px-[18px] lg:text-white"
                      : "hover:pl-2",
                    expanded &&
                      "rounded-t-2xl border-transparent bg-[#0a0a0b] px-[18px] text-white",
                  )}
                >
                  {feature.title}
                  <span aria-hidden="true" className="text-[1.75rem] lg:hidden">
                    {expanded ? "−" : "+"}
                  </span>
                  <span
                    aria-hidden="true"
                    className={cn("hidden lg:inline", !chosen && "opacity-0")}
                  >
                    →
                  </span>
                </button>
                <section
                  id={`panel-${feature.id}`}
                  aria-labelledby={`feature-${feature.id}`}
                  className={cn(
                    "mb-3 flex-col items-center justify-center gap-4 rounded-b-[22px] bg-[#0a0a0b] px-3 pb-3.5 pt-1.5 text-white lg:col-start-2 lg:mb-0 lg:flex lg:gap-[26px] lg:rounded-none lg:bg-transparent lg:transition-[opacity,transform,visibility] lg:duration-500 lg:motion-reduce:transition-none lg:p-[clamp(1.25rem,3.4vw,3rem)] lg:[grid-row:1/-1]",
                    expanded ? "flex" : "hidden",
                    !chosen && "lg:invisible lg:translate-y-8 lg:opacity-0",
                  )}
                >
                  <p className="max-w-[34em] text-[clamp(1.125rem,1.4vw,2rem)] lg:text-center">
                    {feature.description}
                  </p>
                  {FEATURE_DRAWINGS[feature.id]}
                </section>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
