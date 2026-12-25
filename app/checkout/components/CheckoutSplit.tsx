import Link from "next/link";
import { CreditCard as CreditCardIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "@/utils/tailwind";

export interface BackLink {
  href: string;
  label: string;
}

const QUIET_LINK =
  "inline-flex min-h-11 items-center text-right underline-offset-4 hover:underline";

/**
 * The page every checkout shares: what is bought on the grey side, the price on
 * the white side. On a phone the right side's children join the page's own
 * column, so a `PayCard`'s button can stick to the bottom of the screen.
 */
export function CheckoutSplit({
  back,
  children,
  aside,
}: Readonly<{ back: BackLink; children: ReactNode; aside: ReactNode }>) {
  return (
    <main className="flex min-h-screen w-full flex-col lg:grid lg:grid-cols-[minmax(0,60%)_minmax(0,40%)]">
      <div className="flex min-w-0 flex-col gap-6 border-border bg-gradient-to-br from-muted via-background to-muted p-6 sm:p-8 lg:border-r [&_:focus]:scroll-mb-40 lg:[&_:focus]:scroll-mb-0">
        <div className="flex items-center justify-between gap-4 border-b border-border pb-4">
          <Link href="/" className={cn(QUIET_LINK, "text-lg font-bold")}>
            Familiarise
          </Link>
          <Link
            href={back.href}
            className={cn(QUIET_LINK, "text-sm text-muted-foreground")}
          >
            {back.label}
          </Link>
        </div>
        {children}
      </div>
      <div className="contents lg:block lg:bg-card lg:p-8">{aside}</div>
    </main>
  );
}

/**
 * The price card. It stays in view beside a long page and never grows taller
 * than the screen: the summary scrolls inside it and the footer, which holds
 * the button, stays visible. On a phone the footer is a bar at the bottom.
 */
export function PayCard({
  label,
  children,
  footer,
}: Readonly<{ label: string; children: ReactNode; footer?: ReactNode }>) {
  return (
    <div className="contents lg:sticky lg:top-6 lg:flex lg:max-h-[calc(100dvh-3rem)] lg:flex-col lg:overflow-hidden lg:rounded-xl lg:border lg:border-border lg:bg-card lg:shadow-sm">
      <div
        role="region"
        aria-label={label}
        tabIndex={0}
        className="m-6 grid content-start gap-4 rounded-xl border border-border bg-card p-6 lg:m-0 lg:min-h-32 lg:overflow-y-auto lg:rounded-none lg:border-0"
      >
        {children}
      </div>
      {footer && (
        <div className="sticky bottom-0 z-40 mt-auto grid max-h-[55dvh] shrink-0 gap-3 overflow-y-auto border-t border-border bg-card px-4 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-3 lg:static lg:mt-0 lg:max-h-[60dvh] lg:px-6 lg:pb-6 lg:pt-4">
          {footer}
        </div>
      )}
    </div>
  );
}

/** On a phone, the figure the button beside it is about. */
export function PayBar({
  total,
  children,
}: Readonly<{ total: string | null; children: ReactNode }>) {
  return (
    <div className="flex items-center gap-4">
      {total && (
        <div className="shrink-0 lg:hidden">
          <div className="text-sm text-muted-foreground">Total</div>
          <div className="font-semibold tabular-nums">{total}</div>
        </div>
      )}
      <div className="grid min-w-0 flex-1 gap-2">{children}</div>
    </div>
  );
}

/** The one way to pay, named beside the button on a wide screen. */
export function PaymentMethodLine() {
  return (
    <div className="hidden items-center gap-4 lg:flex">
      <CreditCardIcon
        aria-hidden
        className="h-8 w-8 shrink-0 text-muted-foreground"
      />
      <div>
        <div className="font-semibold">UPI, card or bank transfer</div>
        <div className="text-sm text-muted-foreground">
          Paid through Razorpay
        </div>
      </div>
    </div>
  );
}

/** One ruled part of the left side; an empty one takes no room and draws no line. */
export function CheckoutSection({
  title,
  label,
  children,
}: Readonly<{ title?: string; label?: string; children: ReactNode }>) {
  return (
    <section
      aria-label={label}
      className="grid gap-3 border-t border-border pt-6 empty:hidden first-of-type:border-t-0 first-of-type:pt-0"
    >
      {title && <h2 className="font-semibold">{title}</h2>}
      {children}
    </section>
  );
}

/** One label and value line of the details or the price. */
export function CheckoutDetailRow({
  label,
  children,
  className,
}: Readonly<{ label: string; children: ReactNode; className?: string }>) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="text-muted-foreground">{label}</div>
      <div className={cn("min-w-0 break-words text-right", className)}>
        {children}
      </div>
    </div>
  );
}

/** The date or start the buyer is paying for, larger than the rows under it. */
export function CheckoutWhen({
  label,
  value,
  detail,
  change,
}: Readonly<{
  label: string;
  value: ReactNode;
  detail?: ReactNode;
  change?: BackLink | null;
}>) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-x-4">
      <div>
        <div className="text-muted-foreground">{label}</div>
        <div className="text-xl font-semibold">{value}</div>
        {detail && <div className="text-lg">{detail}</div>}
      </div>
      {change && (
        <Link
          href={change.href}
          className="inline-flex min-h-11 items-center font-medium underline underline-offset-4"
        >
          {change.label}
        </Link>
      )}
    </div>
  );
}

/** A figure in the price: the label, then the amount. */
export function PriceRow({
  label,
  children,
  className,
}: Readonly<{ label: ReactNode; children: ReactNode; className?: string }>) {
  return (
    <div className={cn("flex items-baseline justify-between gap-4", className)}>
      <div>{label}</div>
      <div className="whitespace-nowrap tabular-nums">{children}</div>
    </div>
  );
}

export function PriceTotal({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <div className="flex items-end justify-between gap-4 border-t border-border pt-4">
      <div className="font-semibold">Total</div>
      <div className="whitespace-nowrap text-2xl font-semibold tabular-nums">
        {children}
      </div>
    </div>
  );
}

const TONES = {
  bad: "border-red-300 bg-red-50 text-red-950",
  warn: "border-amber-300 bg-amber-50 text-amber-950",
  info: "border-border bg-muted text-foreground",
} as const;

export type NoticeTone = keyof typeof TONES;

/** A message that stays where it is until the buyer acts again. */
export function CheckoutNotice({
  tone,
  role = tone === "info" ? "status" : "alert",
  title,
  children,
}: Readonly<{
  tone: NoticeTone;
  role?: "alert" | "status";
  title?: ReactNode;
  children?: ReactNode;
}>) {
  return (
    <div
      role={role}
      className={cn(
        "grid gap-1 rounded-md border px-3 py-2 text-sm",
        TONES[tone],
      )}
    >
      {title && <p className="font-semibold">{title}</p>}
      {children}
    </div>
  );
}

/** A page with nothing to pay for: what happened on the left, what to do on the right. */
export function CheckoutStop({
  back,
  title,
  message,
  actions,
}: Readonly<{
  back: BackLink;
  title: string;
  message: ReactNode;
  actions: ReactNode;
}>) {
  return (
    <CheckoutSplit
      back={back}
      aside={
        <div className="m-6 grid content-start gap-3 rounded-xl border border-border bg-card p-6 shadow-sm lg:m-0">
          {actions}
        </div>
      }
    >
      <div role="alert" className="grid gap-2">
        <h1 className="text-xl font-semibold">{title}</h1>
        <p className="max-w-prose text-muted-foreground">{message}</p>
      </div>
    </CheckoutSplit>
  );
}

/** "1 hour", "2 hours". */
export function hoursText(hours: number): string {
  return `${hours} hour${hours === 1 ? "" : "s"}`;
}
