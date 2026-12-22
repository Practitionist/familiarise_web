"use client";

import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useState, type KeyboardEvent } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  detectLookupKind,
  lookupResponseSchema,
  type LookupResult,
} from "@/lib/backoffice/lookup-query";
import { cn } from "@/utils/tailwind";

const SEARCH_DEBOUNCE_MS = 250;

type PickableKind = Extract<LookupResult["kind"], "person" | "organization">;

const NONE_FOUND: Record<PickableKind, string> = {
  person: "No matching people.",
  organization: "No matching organisations.",
};

/** What the field shows for the record a list is filtered to. */
export interface PickedRecord {
  title: string;
  detail?: string | null;
}

async function fetchMatches(
  tree: string,
  kind: PickableKind,
  search: string,
): Promise<LookupResult[]> {
  const res = await fetch(
    `/api/backoffice/lookup?tree=${tree}&q=${encodeURIComponent(search)}`,
  );
  if (!res.ok) throw new Error("Lookup failed");
  const { results } = lookupResponseSchema.parse(await res.json());
  return results.filter((result) => result.kind === kind);
}

function statusText(args: {
  kind: PickableKind;
  searching: boolean;
  failed: boolean;
  searched: boolean;
  count: number;
}): string {
  if (!args.searched) return "";
  if (args.searching) return "Searching…";
  if (args.failed) return "Search failed. Try again.";
  return args.count === 0 ? NONE_FOUND[args.kind] : "";
}

function Picked({
  picked,
  onClear,
}: Readonly<{ picked: PickedRecord; onClear: () => void }>) {
  return (
    <div className="flex h-9 max-w-full items-center gap-2 rounded-md border border-border px-3 text-sm">
      <span className="min-w-0 truncate">
        <span className="font-medium">{picked.title}</span>
        {picked.detail ? (
          <span className="text-muted-foreground"> · {picked.detail}</span>
        ) : null}
      </span>
      <Button type="button" size="sm" variant="ghost" onClick={onClear}>
        Change
      </Button>
    </div>
  );
}

/**
 * Picks one person or organisation by name or email through the console's
 * record lookup, so an operator never types a record id. The caller keeps the
 * chosen id (in the URL) and passes back what to show for it.
 */
export function RecordPicker({
  kind,
  label,
  placeholder,
  picked,
  onPick,
  onClear,
}: Readonly<{
  kind: PickableKind;
  /** The field's accessible name, e.g. "Expert". */
  label: string;
  placeholder: string;
  /** The current choice; null shows the search box. */
  picked: PickedRecord | null;
  onPick: (record: LookupResult) => void;
  onClear: () => void;
}>) {
  const { tree } = useBackofficeCapability();
  const listId = useId();
  const [text, setText] = useState("");
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  useEffect(() => {
    const timer = setTimeout(() => setSearch(text.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text]);

  // A query too short to look up is not sent, as in Find.
  const searched = detectLookupKind(search) !== null;
  const results = useQuery({
    queryKey: ["backoffice-record-picker", tree, kind, search],
    enabled: searched,
    staleTime: 30_000,
    queryFn: () => fetchMatches(tree, kind, search),
  });
  const matches = searched ? (results.data ?? []) : [];

  if (picked) {
    return (
      <Picked
        picked={picked}
        onClear={() => {
          setText("");
          onClear();
        }}
      />
    );
  }

  const pick = (record: LookupResult) => {
    setOpen(false);
    setText("");
    onPick(record);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setOpen(true);
      setActive((i) => Math.min(i + 1, Math.max(matches.length - 1, 0)));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((i) => Math.max(i - 1, 0));
    } else if (event.key === "Enter" && open && matches[active]) {
      event.preventDefault();
      pick(matches[active]);
    } else if (event.key === "Escape") {
      setOpen(false);
    }
  };
  const shown = open && matches.length > 0;
  const status = statusText({
    kind,
    searching: results.isFetching,
    failed: results.isError,
    searched,
    count: matches.length,
  });

  return (
    <div className="relative w-64 max-w-full">
      <Input
        role="combobox"
        aria-label={label}
        aria-expanded={shown}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={
          shown && matches[active]
            ? `${listId}-${matches[active].id}`
            : undefined
        }
        autoComplete="off"
        className="h-9"
        value={text}
        placeholder={placeholder}
        onChange={(event) => {
          setText(event.target.value);
          setActive(0);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={onKeyDown}
      />
      <div
        hidden={!open || (!shown && !status)}
        className="absolute z-50 mt-1 w-full rounded-md border border-border bg-popover text-sm shadow-md"
      >
        <ul
          id={listId}
          role="listbox"
          aria-label={`Matches for ${label}`}
          hidden={!shown}
          className="max-h-56 overflow-y-auto py-1"
        >
          {matches.map((match, index) => (
            <li
              key={match.id}
              id={`${listId}-${match.id}`}
              role="option"
              aria-selected={index === active}
              className={cn(
                "cursor-pointer px-3 py-1.5",
                index === active && "bg-muted",
              )}
              onMouseDown={(event) => {
                event.preventDefault();
                pick(match);
              }}
            >
              <span className="font-medium">{match.title}</span>
              <span className="text-muted-foreground"> · {match.detail}</span>
            </li>
          ))}
        </ul>
        {status && !shown ? (
          <p className="px-3 py-1.5 text-muted-foreground">{status}</p>
        ) : null}
      </div>
      <p aria-live="polite" className="sr-only">
        {status}
      </p>
    </div>
  );
}
