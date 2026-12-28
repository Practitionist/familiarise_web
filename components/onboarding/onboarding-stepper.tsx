"use client";

/**
 * The list of steps. Beside the step on a wide screen; on a phone "Step 2 of 5"
 * over one bar per step. One list serves both, so every item keeps its name for
 * assistive tech, and only a finished step can be pressed.
 */

import { Check } from "lucide-react";
import { cn } from "@/utils/tailwind";

interface OnboardingStepperProps {
  steps: { key: string; label: string }[];
  /** Zero-based index of the active step. */
  current: number;
  /** Going back to an already-completed step. */
  onGoToStep?: (index: number) => void;
  className?: string;
}

const DOT =
  "hidden h-8 w-8 shrink-0 items-center justify-center rounded-full border-2 text-[0.9375rem] font-bold lg:flex";
const BAR = "h-1.5 w-full rounded-full lg:hidden";
const ROW =
  "flex w-full items-center gap-3 text-left lg:min-h-12 lg:rounded-xl lg:px-3";

export function OnboardingStepper({
  steps,
  current,
  onGoToStep,
  className,
}: Readonly<OnboardingStepperProps>) {
  const total = steps.length;

  return (
    <nav aria-label="Onboarding steps" className={cn("w-full", className)}>
      <p className="font-bold lg:hidden">
        Step {current + 1} of {total}
      </p>
      <ol className="flex items-center gap-1.5 lg:flex-col lg:items-stretch lg:gap-1">
        {steps.map((step, index) => {
          const isCurrent = index === current;
          const isDone = index < current;
          const canGoBack = isDone && typeof onGoToStep === "function";

          return (
            <li key={step.key} className="min-w-0 flex-1 lg:flex-none">
              {canGoBack ? (
                <button
                  type="button"
                  onClick={() => onGoToStep?.(index)}
                  aria-label={`Step ${index + 1} of ${total}: ${step.label} (completed, go back)`}
                  className={cn(
                    ROW,
                    "min-h-11 font-semibold focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-zinc-950 lg:hover:bg-zinc-100",
                  )}
                >
                  <span aria-hidden="true" className={cn(BAR, "bg-zinc-950")} />
                  <span
                    aria-hidden="true"
                    className={cn(DOT, "border-zinc-950")}
                  >
                    <Check className="h-4 w-4" strokeWidth={3} />
                  </span>
                  <span className="sr-only lg:not-sr-only">{step.label}</span>
                </button>
              ) : (
                <span
                  aria-current={isCurrent ? "step" : undefined}
                  className={cn(
                    ROW,
                    "min-h-11",
                    isCurrent ? "font-bold lg:bg-zinc-100" : "text-zinc-600",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      BAR,
                      isCurrent || isDone ? "bg-zinc-950" : "bg-zinc-200",
                    )}
                  />
                  <span
                    aria-hidden="true"
                    className={cn(
                      DOT,
                      isCurrent
                        ? "border-zinc-950 bg-zinc-950 text-white"
                        : "border-zinc-300",
                    )}
                  >
                    {index + 1}
                  </span>
                  <span className="sr-only lg:not-sr-only">{step.label}</span>
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
