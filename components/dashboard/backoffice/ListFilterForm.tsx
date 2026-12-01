"use client";

import Link from "next/link";

import { listPageHref } from "@/components/dashboard/backoffice/ListPager";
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
 * filtered view is a link. Applying a filter starts again at page 1; `keep`
 * carries another list's query through Apply and Clear unchanged.
 */
export function ListFilterForm({
  action,
  selects,
  flags,
  keep = {},
}: Readonly<{
  action: string;
  selects: readonly FilterSelect[];
  flags: readonly FilterFlag[];
  keep?: Readonly<Record<string, string | undefined>>;
}>) {
  return (
    <form
      action={action}
      method="get"
      className="mb-4 flex flex-wrap items-end gap-3"
    >
      {Object.entries(keep).map(([name, value]) =>
        value ? (
          <input key={name} type="hidden" name={name} value={value} />
        ) : null,
      )}
      {selects.map((s) => (
        <div key={s.name} className="flex flex-col gap-1">
          <label
            htmlFor={`filter-${s.name}`}
            className="text-xs text-muted-foreground"
          >
            {s.label}
          </label>
          {/* Keyed by the applied value: a URL change, such as Clear, remounts it with the new default. */}
          <Select
            key={s.value ?? ANY}
            name={s.name}
            defaultValue={s.value ?? ANY}
          >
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
            key={String(f.checked)}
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
        <Link href={listPageHref(action, keep, 1)}>Clear</Link>
      </Button>
    </form>
  );
}
