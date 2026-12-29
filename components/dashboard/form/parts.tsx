"use client";

/** The blocks around the organisation's forms and record pages. */
import { MoreHorizontal } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/utils/tailwind";

const NOTE_CLASS = {
  warning: "border-amber-200 bg-amber-50 text-amber-950",
  error: "border-rose-200 bg-rose-50 text-rose-950",
  plain: "border-border bg-muted/50 text-foreground",
} as const;
const NOTE_ROLE = {
  warning: { role: "status" },
  error: { role: "alert" },
  plain: { "aria-live": "polite" },
} as const;

/** Something the person should know before going on, with what to do about it. */
export function Note({
  children,
  action,
  tone = "warning",
}: Readonly<{
  children: ReactNode;
  action?: ReactNode;
  /** `plain` is progress to follow, not a warning; it is read out as its words change. */
  tone?: keyof typeof NOTE_CLASS;
}>) {
  return (
    <div
      {...NOTE_ROLE[tone]}
      className={cn(
        "flex flex-wrap items-center gap-3 rounded-xl border px-4 py-3 text-sm sm:px-5",
        NOTE_CLASS[tone],
      )}
    >
      <div className="min-w-0 flex-1 basis-60">{children}</div>
      {action}
    </div>
  );
}

/** Three figures in one ruled band. */
export function Facts({
  items,
}: Readonly<{ items: { label: string; value: ReactNode; hint?: string }[] }>) {
  return (
    <dl className="grid overflow-hidden rounded-xl border border-border bg-card shadow-elevation-1 sm:grid-cols-3">
      {items.map((item) => (
        <div
          key={item.label}
          className="min-w-0 border-t border-border p-4 first:border-t-0 sm:border-l sm:border-t-0 sm:px-5 sm:first:border-l-0"
        >
          <dt className="text-[13px] text-muted-foreground">{item.label}</dt>
          <dd className="mt-1 break-words text-xl font-semibold tabular-nums tracking-tight">
            {item.value}
          </dd>
          {item.hint && (
            <dd className="text-xs text-muted-foreground">{item.hint}</dd>
          )}
        </div>
      ))}
    </dl>
  );
}

export interface MoreItem {
  label: string;
  onSelect?: () => void;
  href?: string;
  destructive?: boolean;
  /** What the item does, where the label alone doesn't say. */
  title?: string;
}

/** The rest of a page's or row's actions, behind one button. */
export function More({
  label = "More actions",
  items,
}: Readonly<{ label?: string; items: MoreItem[] }>) {
  if (items.length === 0) return null;
  return (
    // Not modal, so a dialog opened from an item keeps the page clickable after it closes.
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          size="icon"
          aria-label={label}
          className="h-10 w-10 sm:!w-10"
        >
          <MoreHorizontal className="h-4 w-4" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        {items.map((item) =>
          item.href ? (
            <DropdownMenuItem key={item.label} asChild className="min-h-10">
              <Link href={item.href}>{item.label}</Link>
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem
              key={item.label}
              title={item.title}
              onSelect={item.onSelect}
              className={cn("min-h-10", item.destructive && "text-destructive")}
            >
              {item.label}
            </DropdownMenuItem>
          ),
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Something stops this: say what, link each one, offer only Close. */
export function Blocked({
  title,
  description,
  blockers,
  onClose,
}: Readonly<{
  title: string;
  description: string;
  blockers: {
    title: string;
    detail: string;
    href: string;
    link: string;
    /** The link's name where "Open" alone wouldn't say what it opens. */
    linkLabel?: string;
  }[];
  onClose: () => void;
}>) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader className="text-left">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <ul className="max-h-72 divide-y divide-border overflow-y-auto rounded-lg border border-border">
          {blockers.map((b) => (
            <li key={b.title} className="flex items-center gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium">{b.title}</p>
                <p className="text-[13px] text-muted-foreground">{b.detail}</p>
              </div>
              <Button asChild variant="outline" className="min-h-10">
                <Link href={b.href} aria-label={b.linkLabel}>
                  {b.link}
                </Link>
              </Button>
            </li>
          ))}
        </ul>
        <DialogFooter>
          <Button variant="outline" className="min-h-10" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** A list whose next page is on its way: the old rows stay, dimmed and marked busy. */
export function Refreshing({
  when,
  children,
}: Readonly<{ when: boolean; children: ReactNode }>) {
  return (
    <div aria-busy={when} className={when ? "opacity-60" : undefined}>
      {children}
    </div>
  );
}
