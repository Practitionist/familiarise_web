import Link from "next/link";
import { Check, ChevronRight } from "lucide-react";

import { Panel } from "@/components/dashboard/Panel";
import type { ActivationStep } from "@/lib/enterprise/org-activation";
import { cn } from "@/utils/tailwind";

const ROW = "flex min-h-[52px] items-center gap-3 px-4 py-2.5 text-sm sm:px-5";

/** The tick and the label of one step. */
function StepFacts({ step }: Readonly<{ step: ActivationStep }>) {
  return (
    <>
      <span
        aria-hidden
        className={cn(
          "grid h-6 w-6 shrink-0 place-items-center rounded-full border",
          step.done
            ? "border-foreground bg-foreground text-background"
            : "border-muted-foreground/40",
        )}
      >
        {step.done && <Check className="h-3.5 w-3.5" />}
      </span>
      <span
        className={cn(
          "min-w-0 flex-1 font-medium",
          step.done && "text-muted-foreground",
        )}
      >
        {step.label}
        <span className="sr-only">{step.done ? " (done)" : " (to do)"}</span>
      </span>
    </>
  );
}

/** The "Get started" card shared by the organization and expert Homes. */
export function SetupChecklist({
  steps,
}: Readonly<{ steps: ActivationStep[] }>) {
  const done = steps.filter((s) => s.done).length;
  return (
    <Panel title="Get started" count={`${done} of ${steps.length} done`}>
      <ul className="divide-y divide-border">
        {steps.map((step) => (
          <li key={step.key}>
            {step.who ? (
              <div className={ROW}>
                <StepFacts step={step} />
                <span className="shrink-0 text-right text-[13px] text-muted-foreground">
                  {step.who}
                </span>
              </div>
            ) : (
              <Link
                href={step.href}
                className={cn(
                  ROW,
                  "hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                )}
              >
                <StepFacts step={step} />
                {step.done ? (
                  <span
                    aria-hidden
                    className="text-[13px] text-muted-foreground"
                  >
                    Done
                  </span>
                ) : (
                  <ChevronRight
                    aria-hidden
                    className="h-4 w-4 shrink-0 text-muted-foreground"
                  />
                )}
              </Link>
            )}
          </li>
        ))}
      </ul>
    </Panel>
  );
}
