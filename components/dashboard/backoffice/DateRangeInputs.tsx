"use client";

import { useId } from "react";

import { Input } from "@/components/ui/input";
import type { ListDateRange } from "@/lib/backoffice/list-date-range";

/**
 * The From and To days of a money list, as India days, both inclusive. Sits at
 * the end of a `FilterBar`; each change goes straight to the URL.
 */
export function DateRangeInputs({
  value,
  onChange,
}: Readonly<{
  value: ListDateRange;
  onChange: (side: "from" | "to", day: string | null) => void;
}>) {
  const fromId = useId();
  const toId = useId();
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
      <label htmlFor={fromId}>From</label>
      <Input
        id={fromId}
        type="date"
        className="h-9 w-auto text-sm"
        value={value.from ?? ""}
        max={value.to}
        onChange={(event) => onChange("from", event.target.value || null)}
      />
      <label htmlFor={toId}>To</label>
      <Input
        id={toId}
        type="date"
        className="h-9 w-auto text-sm"
        value={value.to ?? ""}
        min={value.from}
        onChange={(event) => onChange("to", event.target.value || null)}
      />
    </div>
  );
}
