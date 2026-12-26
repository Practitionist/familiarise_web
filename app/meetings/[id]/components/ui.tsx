"use client";

import Link from "next/link";
import { ArrowLeft, Loader2 } from "lucide-react";
import { type ComponentProps, forwardRef, type ReactNode } from "react";

import { cn } from "@/utils/tailwind";

export const FOCUS =
  "focus-visible:[outline-style:solid] focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-current";

export const HEADLINE = "font-headline font-extrabold tracking-[-0.035em]";

export type ButtonKind = "main" | "ghost" | "red";

const KINDS: Record<ButtonKind, string> = {
  main: "rm-silver text-zinc-950 hover:brightness-95",
  ghost: "border-[1.5px] border-zinc-400 bg-transparent hover:bg-white/10",
  red: "bg-red-700 text-white hover:bg-red-800",
};

export function roomButton(kind: ButtonKind = "main", className?: string) {
  return cn(
    "inline-flex h-auto min-h-12 items-center justify-center gap-2 whitespace-normal rounded-xl px-5 py-2.5 text-center text-base font-bold leading-tight disabled:opacity-60",
    KINDS[kind],
    FOCUS,
    className,
  );
}

/** The dialog surface for a question the room asks before it acts. */
export const ASK_PANEL =
  "rm-panel max-h-[90dvh] max-w-[30rem] overflow-y-auto border-white/15 text-white sm:rounded-3xl";
export const ASK_TITLE = cn(HEADLINE, "text-2xl leading-tight text-white");
export const ASK_TEXT = "text-base text-zinc-200";
export const ASK_FOOTER = "flex-col gap-3 sm:flex-col sm:space-x-0";

/** A control in the bar: an icon with its word, the same place in every kind of session. */
export const BarButton = forwardRef<
  HTMLButtonElement,
  ComponentProps<"button"> & {
    label: string;
    icon: ReactNode;
    /** `on` is an open panel or a running share; `off` is a muted device. */
    look?: "plain" | "on" | "off" | "leave";
    badge?: number;
    /** What the badge counts, read before the number. */
    badgeLabel?: string;
  }
>(function BarButton(
  { label, icon, look = "plain", badge, badgeLabel, className, ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      {...props}
      className={cn(
        "relative flex min-h-14 min-w-0 flex-1 flex-col items-center justify-center gap-1 rounded-xl px-1 text-center text-[0.8125rem] font-semibold leading-tight disabled:opacity-60 lg:h-16 lg:w-[5.5rem] lg:flex-none landscape-compact:min-h-12 landscape-compact:gap-0",
        look === "plain" && "text-white hover:bg-white/10",
        look === "on" && "rm-silver text-zinc-950",
        look === "off" && "bg-red-100 text-red-900 hover:bg-red-200",
        look === "leave" && "bg-red-700 text-white hover:bg-red-800",
        FOCUS,
        className,
      )}
    >
      <span aria-hidden className="grid h-6 place-items-center">
        {icon}
      </span>
      <span>{label}</span>
      {Boolean(badge) && (
        <span className="absolute left-1/2 top-1 ml-1.5 grid h-5 min-w-5 place-items-center rounded-full bg-amber-300 px-1 text-xs font-bold text-black">
          {badgeLabel && <span className="sr-only">, {badgeLabel}: </span>}
          {badge}
        </span>
      )}
    </button>
  );
});

export function Spinner({ className }: Readonly<{ className?: string }>) {
  return (
    <Loader2
      aria-hidden
      className={cn("h-5 w-5 shrink-0 animate-spin", className)}
    />
  );
}

export function BackLink({
  href,
  children,
}: Readonly<{ href: string; children: ReactNode }>) {
  return (
    <Link
      href={href}
      className={cn(
        "inline-flex min-h-11 items-center gap-2 rounded-lg font-bold text-white underline-offset-4 hover:underline",
        FOCUS,
      )}
    >
      <ArrowLeft aria-hidden className="h-5 w-5" />
      {children}
    </Link>
  );
}

export interface PageRow {
  label: string;
  text: string;
  href: string;
}

/** The one page style for everything that says something instead of showing the room. */
export function RoomPage({
  title,
  children,
  actions,
  rows,
  back,
  role,
  testId,
  failureKind,
}: Readonly<{
  title: string;
  children?: ReactNode;
  actions?: ReactNode;
  rows?: PageRow[];
  back?: { href: string; label: string };
  role?: "alert" | "status";
  testId?: string;
  failureKind?: string;
}>) {
  return (
    <div
      data-testid={testId}
      data-failure-kind={failureKind}
      className="rm-page flex min-h-dvh w-full flex-col text-white"
    >
      {back && (
        <div className="px-4 pt-3 md:px-8">
          <BackLink href={back.href}>{back.label}</BackLink>
        </div>
      )}
      <div className="mx-auto flex w-full max-w-[76rem] flex-1 flex-col justify-center px-4 pb-16 pt-6 md:px-8">
        <div role={role}>
          <h1
            className={cn(
              HEADLINE,
              "rm-word max-w-[14em] text-balance pb-[0.12em] text-[clamp(2.25rem,5vw,4.75rem)] leading-none",
            )}
          >
            {title}
          </h1>
          <div className="mt-5 max-w-[36em] space-y-3 text-lg text-zinc-300">
            {children}
          </div>
        </div>
        {actions && <div className="mt-7 flex flex-wrap gap-3">{actions}</div>}
        {rows && rows.length > 0 && (
          <ul className="mt-11 max-w-[48rem] border-b border-white/15">
            {rows.map((row) => (
              <li key={row.label} className="border-t border-white/15">
                <Link
                  href={row.href}
                  className={cn(
                    "grid w-full gap-x-8 gap-y-0.5 rounded-lg py-4 sm:grid-cols-[15rem_1fr]",
                    FOCUS,
                  )}
                >
                  <span className="font-bold underline underline-offset-4">
                    {row.label}
                  </span>
                  <span className="text-zinc-300">{row.text}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
