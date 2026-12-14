"use client";

/**
 * "Find" quick-jump: a box under the switcher (an icon on the collapsed rail,
 * a row in the mobile Menu sheet) and Ctrl/⌘ K open a dialog listing every
 * page and settings section this viewer can open, grouped as in the sidebar.
 * In the back office it also looks up records: a pasted id, email or phone
 * lists the records it names ahead of the pages, each with its trace. Arrows
 * move, Enter opens, Esc closes.
 */

import { useQuery } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useMemo,
  useState,
  type KeyboardEvent,
} from "react";
import { Search } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalDescription,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { BackofficeTree } from "@/lib/backoffice/capability";
import {
  detectLookupKind,
  lookupResponseSchema,
  type LookupResult,
  type LookupResultKind,
} from "@/lib/backoffice/lookup-query";
import { filterFind, type FindEntry } from "@/lib/dashboard/nav/find-index";
import {
  traceOptions,
  type FindOption,
} from "@/components/dashboard/find-options";
import { cn } from "@/utils/tailwind";

const OpenFindContext = createContext<(() => void) | null>(null);

/** The shell hands its Find opener to the page it wraps. */
export const OpenFindProvider = OpenFindContext.Provider;

/** Opens the shell's Find dialog from inside a page; null outside a dashboard shell. */
export function useOpenFind(): (() => void) | null {
  return useContext(OpenFindContext);
}

/** Ctrl/⌘ K opens Find; Ctrl/⌘ \ stays the rail toggle. */
export function useFindShortcut(open: () => void) {
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key.toLowerCase() !== "k") return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) {
        return;
      }
      event.preventDefault();
      open();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);
}

/** The sidebar / sheet entry point; icon-only on the collapsed rail. */
export function FindButton({
  onOpen,
  collapsed = false,
  label = "Find",
}: Readonly<{
  onOpen: () => void;
  collapsed?: boolean;
  /** The words in the box; a page that leads with Find says what it looks up. */
  label?: string;
}>) {
  const button = (
    <button
      type="button"
      onClick={onOpen}
      aria-label={collapsed ? "Find a page" : undefined}
      aria-haspopup="dialog"
      aria-keyshortcuts="Control+K Meta+K"
      className={cn(
        "flex items-center gap-2 rounded-lg border border-border bg-background text-sm text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        collapsed ? "h-9 w-9 justify-center" : "h-9 w-full px-3",
      )}
    >
      <Search className="h-4 w-4 shrink-0" aria-hidden />
      {!collapsed && (
        <>
          <span className="min-w-0 flex-1 truncate text-left">{label}</span>
          <kbd
            aria-hidden
            className="rounded border border-border px-1.5 font-mono text-[10px] text-muted-foreground"
          >
            Ctrl/⌘ K
          </kbd>
        </>
      )}
    </button>
  );
  if (!collapsed) return button;
  return (
    <TooltipProvider delayDuration={0}>
      <Tooltip>
        <TooltipTrigger asChild>{button}</TooltipTrigger>
        <TooltipContent side="right">Find (Ctrl/⌘ K)</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

const RECORD_GROUP: Record<LookupResultKind, string> = {
  person: "People",
  payment: "Payments",
  refund: "Refunds",
  dispute: "Disputes",
  booking: "Bookings",
  case: "Cases",
  organization: "Organizations",
};

const LOOKUP_DEBOUNCE_MS = 250;

function useDebounced(value: string, ms: number): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}

async function fetchLookup(
  tree: BackofficeTree,
  q: string,
): Promise<LookupResult[]> {
  const res = await fetch(
    `/api/backoffice/lookup?tree=${tree}&q=${encodeURIComponent(q)}`,
  );
  if (!res.ok) throw new Error("Lookup failed");
  return lookupResponseSchema.parse(await res.json()).results;
}

function FindList({
  entries,
  lookupTree,
  onClose,
}: Readonly<{
  entries: FindEntry[];
  lookupTree?: BackofficeTree;
  onClose: () => void;
}>) {
  const router = useRouter();
  const baseId = useId();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const pages = useMemo(() => filterFind(entries, query), [entries, query]);

  const lookupQuery = useDebounced(query.trim(), LOOKUP_DEBOUNCE_MS);
  const lookupOn =
    lookupTree !== undefined && detectLookupKind(lookupQuery) !== null;
  const lookup = useQuery({
    queryKey: ["backoffice-lookup", lookupTree, lookupQuery],
    queryFn: () => fetchLookup(lookupTree ?? "staff", lookupQuery),
    enabled: lookupOn,
    staleTime: 30_000,
  });
  // Records are listed only for exactly what is in the box: Enter must never
  // open a record an earlier query found.
  const settled = query.trim() === lookupQuery;
  const records = useMemo(
    () => (lookupOn && settled ? (lookup.data ?? []) : []),
    [lookupOn, settled, lookup.data],
  );
  const searching =
    lookupTree !== undefined &&
    detectLookupKind(query) !== null &&
    (!settled || lookup.isFetching);
  // A lookup that failed found nothing out: it must not read as "no record matches".
  const lookupFailed = lookupOn && settled && !searching && lookup.isError;

  const results = useMemo<FindOption[]>(
    () => [
      ...records.map((r) => ({
        key: `${r.kind}:${r.id}`,
        label: r.title,
        detail: r.detail,
        group: RECORD_GROUP[r.kind],
        href: r.href,
      })),
      ...traceOptions(records, lookupTree),
      ...pages.map((e) => ({
        key: e.href,
        label: e.label,
        group: e.group,
        href: e.href,
      })),
    ],
    [records, pages, lookupTree],
  );
  const current = Math.min(active, Math.max(0, results.length - 1));
  const optionId = (i: number) => `${baseId}-option-${i}`;
  const what = lookupTree ? "Find a record or a page" : "Find a page";

  const go = (entry: FindOption | undefined) => {
    if (!entry) return;
    onClose();
    router.push(entry.href);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const last = results.length - 1;
    const moves: Record<string, number> = {
      ArrowDown: current >= last ? 0 : current + 1,
      ArrowUp: current <= 0 ? last : current - 1,
      Home: 0,
      End: last,
    };
    if (event.key in moves && results.length > 0) {
      event.preventDefault();
      setActive(moves[event.key]);
      document
        .getElementById(optionId(moves[event.key]))
        ?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter") {
      event.preventDefault();
      go(results[current]);
    }
  };

  // Consecutive entries share a group: render a caption where it changes.
  // A title can recur (two unlabelled nav groups, or ranking splitting one),
  // so groups key by their first entry, never by title.
  const groups: {
    title: string;
    items: { entry: FindOption; index: number }[];
  }[] = [];
  results.forEach((entry, index) => {
    const last = groups.at(-1);
    if (last?.title === entry.group) last.items.push({ entry, index });
    else groups.push({ title: entry.group, items: [{ entry, index }] });
  });

  return (
    <div className="space-y-3">
      <div className="relative">
        <Search
          className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
          aria-hidden
        />
        <Input
          role="combobox"
          aria-expanded
          aria-controls={`${baseId}-list`}
          aria-activedescendant={
            results.length > 0 ? optionId(current) : undefined
          }
          aria-autocomplete="list"
          aria-label={what}
          placeholder={
            lookupTree
              ? "Paste an ID, email or phone, or type a page name"
              : "Type a page name, e.g. invoices"
          }
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
          className="h-10 pl-8"
        />
      </div>
      <p
        role="status"
        aria-live="polite"
        className={
          results.length === 0
            ? "px-2 py-6 text-center text-sm text-muted-foreground"
            : "sr-only"
        }
      >
        {searching && "Searching…"}
        {!searching && !lookupFailed && results.length === 0 && (
          <>
            {lookupTree ? "Nothing matches" : "No pages match"} &ldquo;{query}
            &rdquo;
          </>
        )}
      </p>
      {lookupFailed && (
        <div className="flex items-center justify-between gap-2 px-2 text-sm">
          <p role="alert" className="text-muted-foreground">
            The record lookup failed, so only pages are listed.
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void lookup.refetch()}
          >
            Try again
          </Button>
        </div>
      )}
      <div
        id={`${baseId}-list`}
        role="listbox"
        aria-label={lookupTree ? "Records and pages" : "Pages"}
        className="max-h-[60vh] overflow-y-auto"
      >
        {groups.map((group, gi) => (
          <div
            key={group.items[0].entry.key}
            role="group"
            aria-labelledby={`${baseId}-group-${gi}`}
            className="pb-2"
          >
            <p
              id={`${baseId}-group-${gi}`}
              className="px-2 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground"
            >
              {group.title}
            </p>
            {group.items.map(({ entry, index }) => (
              <div
                key={entry.key}
                id={optionId(index)}
                role="option"
                aria-selected={index === current}
                tabIndex={-1}
                onMouseEnter={() => setActive(index)}
                onClick={() => go(entry)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") go(entry);
                }}
                className={cn(
                  "cursor-pointer rounded-md px-2 py-2 text-sm",
                  index === current
                    ? "bg-muted text-foreground"
                    : "text-muted-foreground",
                )}
              >
                {entry.label}
                {entry.detail && (
                  <span className="block truncate text-xs text-muted-foreground">
                    {entry.detail}
                  </span>
                )}
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

export function FindDialog({
  open,
  onOpenChange,
  entries,
  lookupTree,
}: Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  entries: FindEntry[];
  /** Set in the back office: Find also looks up records in this tree. */
  lookupTree?: BackofficeTree;
}>) {
  return (
    <ResponsiveModal open={open} onOpenChange={onOpenChange}>
      <ResponsiveModalContent className="sm:max-w-lg">
        <ResponsiveModalTitle>
          {lookupTree ? "Find" : "Find a page"}
        </ResponsiveModalTitle>
        <ResponsiveModalDescription className="sr-only">
          {lookupTree
            ? "Look up a person, payment, booking or case, or jump to any page you can open here."
            : "Jump to any page or settings section you can open here."}
        </ResponsiveModalDescription>
        {/* Mounted per open, so each opening starts from an empty search. */}
        {open && (
          <FindList
            entries={entries}
            lookupTree={lookupTree}
            onClose={() => onOpenChange(false)}
          />
        )}
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
}
