"use client";

/** The blocks the money, health and settings pages share, on top of `record-parts`. */
import { useEffect, useRef, type ReactNode } from "react";

import { DateRangeMenu } from "@/components/dashboard/DateRangeMenu";
import { TOOLBAR_FILTERS } from "@/components/dashboard/FilterBar";
import { useUrlTab, type UrlTab } from "@/components/dashboard/UrlTabs";
import {
  Lines,
  type Line,
} from "@/components/dashboard/backoffice/record-parts";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { ListDateRange } from "@/lib/backoffice/list-date-range";
import { OperatorTime } from "@/lib/time/operator-time";
import { OPERATOR_ZONE } from "@/lib/time/operator-zone";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";
import { cn } from "@/utils/tailwind";

export const rupees = (paise: number) =>
  formatCurrencyAmountDroppingZeroFraction(paise, "INR");

export const plural = (count: number, one: string, many = `${one}s`) =>
  `${count.toLocaleString("en-IN")} ${count === 1 ? one : many}`;

export interface SectionTab<K extends string = string> {
  value: K;
  label: string;
  /** How many wait there; nothing is shown while it is unknown. */
  count?: number;
}

/** The parts of one page as a ruled line of tabs; `children` is the open part. */
export function SectionTabs<K extends string>({
  tabs,
  value,
  onChange,
  children,
}: Readonly<{
  tabs: readonly SectionTab<K>[];
  value: K;
  onChange: (value: string) => void;
  children: ReactNode;
}>) {
  const line = useRef<HTMLDivElement>(null);
  const counts = tabs.map((tab) => tab.count ?? "").join();
  // On a phone the line scrolls, so the open tab is brought into it; a count that arrives later moves it.
  useEffect(() => {
    const open = line.current?.querySelector<HTMLElement>(
      "[data-state=active]",
    );
    if (line.current && open) line.current.scrollLeft = open.offsetLeft - 48;
  }, [value, counts]);
  return (
    <Tabs value={value} onValueChange={onChange}>
      <TabsList
        ref={line}
        className="mb-6 relative flex h-auto w-full items-stretch gap-6 rounded-none border-b border-border bg-transparent p-0"
      >
        {tabs.map((tab) => (
          <TabsTrigger
            key={tab.value}
            value={tab.value}
            className="min-h-11 rounded-none border-b-2 border-transparent px-0.5 py-0 ring-offset-0 focus-visible:ring-inset focus-visible:ring-offset-0 data-[state=active]:border-foreground data-[state=active]:bg-transparent data-[state=active]:shadow-none"
          >
            {tab.label}
            {tab.count !== undefined && tab.count > 0 && (
              <>
                {" "}
                <span className="ml-1.5 tabular-nums text-muted-foreground">
                  {tab.count}
                </span>
              </>
            )}
          </TabsTrigger>
        ))}
      </TabsList>
      <TabsContent value={value} className="mt-0 space-y-6">
        {children}
      </TabsContent>
    </Tabs>
  );
}

/** `SectionTabs` whose open part lives in `?<paramName>=`, for a page rendered on the server. */
export function UrlSectionTabs({
  tabs,
  paramName,
}: Readonly<{
  tabs: (UrlTab & { count?: number })[];
  paramName?: string;
}>) {
  const visible = tabs.filter((tab) => tab.show !== false);
  const { active, onValueChange } = useUrlTab(visible, paramName);
  const open = visible.find((tab) => tab.value === active);
  if (!open) return null;
  // One part needs no line of tabs above it.
  if (visible.length === 1)
    return <div className="space-y-6">{open.content}</div>;
  return (
    <SectionTabs tabs={visible} value={open.value} onChange={onValueChange}>
      {open.content}
    </SectionTabs>
  );
}

/** A list's filters with its download at the end of the row. */
export function ListTools({
  filters,
  download,
}: Readonly<{ filters: ReactNode; download?: ReactNode }>) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className={TOOLBAR_FILTERS}>{filters}</div>
      {download}
    </div>
  );
}

/** The day a list covers, on India's calendar, both ends included. */
export function DayFilter({
  day,
  onChange,
}: Readonly<{
  day: ListDateRange;
  onChange: (range: { from: string | null; to: string | null }) => void;
}>) {
  return (
    <DateRangeMenu
      direction="past"
      zone={OPERATOR_ZONE}
      value={{ from: day.from ?? "", to: day.to ?? "" }}
      onChange={(range) =>
        onChange({ from: range.from || null, to: range.to || null })
      }
    />
  );
}

/** When something happened, at the start of its row: the day over the time. */
export function When({ at }: Readonly<{ at: string | null }>) {
  return (
    <span className="block w-[92px] whitespace-nowrap text-sm tabular-nums">
      <OperatorTime value={at} kind="date" className="block font-medium" />
      <OperatorTime
        value={at}
        kind="time"
        className="block text-xs text-muted-foreground"
      />
    </span>
  );
}

/** A row's amount and its state, in columns that line up down the list. */
export function Figures({
  amount,
  hint,
  children,
  wide = false,
}: Readonly<{
  amount?: ReactNode;
  hint?: ReactNode;
  /** The state. */
  children?: ReactNode;
  wide?: boolean;
}>) {
  return (
    <>
      {amount !== undefined && (
        <span className="text-sm font-semibold tabular-nums lg:text-right">
          {amount}
          {hint && (
            <span className="block text-xs font-normal text-muted-foreground">
              {hint}
            </span>
          )}
        </span>
      )}
      <span
        className={cn(
          "flex flex-wrap items-center gap-1 lg:justify-end",
          wide ? "lg:w-48" : "lg:w-36",
        )}
      >
        {children}
      </span>
    </>
  );
}

/** A row's buttons in one width, so the figures beside them line up down the list. */
export function RowActions({
  width,
  children,
}: Readonly<{ width: "sm" | "lg"; children?: ReactNode }>) {
  return (
    <span
      className={cn(
        "flex flex-wrap items-center gap-2 lg:justify-end",
        width === "lg" ? "lg:w-60" : "lg:w-28",
      )}
    >
      {children}
    </span>
  );
}

/** A row's title when the whole row opens something on this page. */
export function RowButton({
  onClick,
  children,
}: Readonly<{ onClick: () => void; children: ReactNode }>) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="rounded-sm text-left after:absolute after:inset-0 hover:underline hover:underline-offset-4 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
    >
      {children}
    </button>
  );
}

/** What an action does, line by line, inside its dialog. */
export function Facts({ items }: Readonly<{ items: (Line | false | null)[] }>) {
  return (
    <div className="rounded-lg border border-border">
      <Lines items={items} />
    </div>
  );
}

/** For an action only an admin has: what staff read in its place. */
export function AdminOnly({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <p className="border-t border-border px-4 py-3 text-[13px] text-muted-foreground sm:px-5">
      {children}
    </p>
  );
}
