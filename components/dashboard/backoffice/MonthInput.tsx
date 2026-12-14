"use client";

import { useId } from "react";

import { Input } from "@/components/ui/input";

/**
 * One India calendar month of a list, typed as `YYYY-MM`. Sits at the end of a
 * `FilterBar`; each change goes straight to the URL.
 */
export function MonthInput({
  value,
  onChange,
}: Readonly<{
  value: string | undefined;
  onChange: (month: string | null) => void;
}>) {
  const id = useId();
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
      <label htmlFor={id}>Month</label>
      <Input
        id={id}
        type="month"
        className="h-9 w-auto text-sm"
        value={value ?? ""}
        onChange={(event) => onChange(event.target.value || null)}
      />
    </div>
  );
}
