"use client";

import Link from "next/link";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

/** The select value that applies no filter; the page's schema reads it as absent. */
export const ANY = "all";

export interface FilterSelect {
  name: string;
  label: string;
  value: string | undefined;
  options: readonly { value: string; label: string }[];
}

export interface FilterFlag {
  name: string;
  label: string;
  checked: boolean;
}

/**
 * A GET form over a server-rendered list, so every filter is in the URL and a
 * filtered view is a link. Applying a filter starts again at page 1.
 */
export function ListFilterForm({
  action,
  selects,
  flags,
}: Readonly<{
  action: string;
  selects: readonly FilterSelect[];
  flags: readonly FilterFlag[];
}>) {
  return (
    <form
      action={action}
      method="get"
      className="mb-4 flex flex-wrap items-end gap-3"
    >
      {selects.map((s) => (
        <div key={s.name} className="flex flex-col gap-1">
          <label
            htmlFor={`filter-${s.name}`}
            className="text-xs text-muted-foreground"
          >
            {s.label}
          </label>
          <Select name={s.name} defaultValue={s.value ?? ANY}>
            <SelectTrigger id={`filter-${s.name}`} className="h-9 w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ANY}>All</SelectItem>
              {s.options.map((o) => (
                <SelectItem key={o.value} value={o.value}>
                  {o.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ))}
      {flags.map((f) => (
        <div key={f.name} className="flex h-9 items-center gap-2">
          <Checkbox
            id={`filter-${f.name}`}
            name={f.name}
            value="1"
            defaultChecked={f.checked}
          />
          <label htmlFor={`filter-${f.name}`} className="text-sm">
            {f.label}
          </label>
        </div>
      ))}
      <Button type="submit" size="sm" className="h-9">
        Apply
      </Button>
      <Button asChild type="button" size="sm" variant="ghost" className="h-9">
        <Link href={action}>Clear</Link>
      </Button>
    </form>
  );
}
