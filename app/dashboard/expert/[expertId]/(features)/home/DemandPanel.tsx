"use client";

import Link from "next/link";
import { useId, useState } from "react";
import { ChevronDown } from "lucide-react";

import { Panel } from "@/components/dashboard/Panel";
import { Button } from "@/components/ui/button";
import { cn } from "@/utils/tailwind";

import { useDemandNotice } from "../requests/use-demand-notice";

const ACTION = "min-h-10 w-full justify-start";

/** Home's demand notice: the facts, with every action behind one button. */
export function DemandPanel({ expertId }: Readonly<{ expertId: string }>) {
  const notice = useDemandNotice(expertId);
  const [open, setOpen] = useState(false);
  const optionsId = useId();
  if (!notice) return null;

  return (
    <Panel title="You're in demand" padded>
      <ul className="space-y-1 text-sm text-muted-foreground">
        {notice.lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      <Button
        variant="outline"
        className="mt-3 min-h-10 gap-1.5"
        aria-expanded={open}
        aria-controls={optionsId}
        onClick={() => setOpen((value) => !value)}
      >
        See your options
        <ChevronDown
          className={cn("h-4 w-4", open && "rotate-180")}
          aria-hidden
        />
      </Button>
      <div id={optionsId} hidden={!open} className="mt-2">
        {open && (
          <div className="grid gap-1.5">
            {notice.addHoursHref && (
              <Button variant="outline" className={ACTION} asChild>
                <Link href={notice.addHoursHref}>Add more hours</Link>
              </Button>
            )}
            {notice.reviewFirst && (
              <Button
                variant="outline"
                className={ACTION}
                disabled={notice.pending}
                onClick={notice.reviewFirst}
              >
                Review requests first
              </Button>
            )}
            {notice.planLimitHref && (
              <Button variant="outline" className={ACTION} asChild>
                <Link href={notice.planLimitHref}>Limit plan clients</Link>
              </Button>
            )}
            {notice.pause && (
              <Button
                variant="outline"
                className={ACTION}
                disabled={notice.pending}
                onClick={notice.pause}
              >
                Pause new bookings
              </Button>
            )}
            <Button variant="ghost" className={ACTION} onClick={notice.dismiss}>
              Dismiss for 7 days
            </Button>
          </div>
        )}
      </div>
    </Panel>
  );
}
