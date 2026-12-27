"use client";

import Link from "next/link";
import { ExternalLink, Phone } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { Panel, PanelLink, PanelRows } from "@/components/dashboard/Panel";
import { Button } from "@/components/ui/button";
import { caseStatus } from "@/lib/labels/backoffice-labels";
import { paymentStatusBadge } from "@/lib/labels/session-labels";
import { caseBookingStatus } from "@/lib/support/case-booking-status";
import { OperatorTime } from "@/lib/time/operator-time";
import { humanizeEnum } from "@/lib/ui/tone";
import type { CaseWorkspace } from "@/types/support-case";
import { formatCurrencyAmount } from "@/utils/formatting";

const day = (iso: string | null) =>
  iso ? <OperatorTime value={iso} kind="date" /> : "—";

const linkClass = "font-medium underline underline-offset-4";

/** Label and value on one ruled line each. */
function Lines({ items }: Readonly<{ items: [string, ReactNode][] }>) {
  return (
    <dl className="divide-y divide-border px-4 sm:px-5">
      {items.map(([label, value]) => (
        <div
          key={label}
          className="flex min-w-0 items-baseline justify-between gap-4 py-2.5"
        >
          <dt className="shrink-0 text-[13px] text-muted-foreground">
            {label}
          </dt>
          <dd className="min-w-0 break-words text-right text-sm">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function BookingFacts({
  booking,
  href,
}: Readonly<{
  booking: NonNullable<CaseWorkspace["booking"]>;
  href?: string;
}>) {
  const items: [string, ReactNode][] = [
    ["What", `${booking.title} · ${humanizeEnum(booking.kind)}`],
    [
      "When",
      booking.lastStartsAt && booking.lastStartsAt !== booking.firstStartsAt ? (
        <>
          {day(booking.firstStartsAt)} – {day(booking.lastStartsAt)}
        </>
      ) : (
        day(booking.firstStartsAt)
      ),
    ],
    ["Expert", booking.expertName ?? "—"],
    ["Learner", booking.learnerName ?? "—"],
    ["Status", caseBookingStatus(booking)?.label ?? "—"],
  ];
  return (
    <Panel
      title="The booking"
      action={href && <PanelLink href={href}>Open booking</PanelLink>}
    >
      <Lines items={items} />
    </Panel>
  );
}

function PaymentFacts({
  data,
}: Readonly<{ data: CaseWorkspace & { payment: object } }>) {
  const { basePath } = useBackofficeCapability();
  const { payment, booking } = data;
  const badge = paymentStatusBadge(payment.status);
  const items: [string, ReactNode][] = [
    ["Paid", formatCurrencyAmount(payment.amountPaise, payment.currency)],
    ["On", day(payment.createdAt)],
    ["Status", badge.label],
  ];
  const refunded = booking?.facts.refunded;
  if (refunded)
    items.push([
      "Refunded",
      formatCurrencyAmount(refunded.paise, refunded.currency),
    ]);
  return (
    <Panel
      title="The payment"
      action={
        <PanelLink href={`${basePath}/payments/${payment.id}`}>
          Open payment
        </PanelLink>
      }
    >
      <Lines items={items} />
    </Panel>
  );
}

function PersonFacts({ data }: Readonly<{ data: CaseWorkspace }>) {
  const { basePath, can } = useBackofficeCapability();
  const { person, organization } = data;
  const telHref = person.phone
    ? `tel:${person.phone.replace(/[^\d+]/g, "")}`
    : null;
  const items: [string, ReactNode][] = [
    ["Role", humanizeEnum(person.role) || "—"],
  ];
  if (person.email)
    items.push([
      "Email",
      <CopyId key="email" value={person.email} label="email" />,
    ]);
  if (person.phone && telHref)
    items.push([
      person.callbackRequested ? "Wants a call" : "Phone",
      <span
        key="phone"
        className="inline-flex flex-wrap items-center justify-end gap-2"
      >
        <CopyId value={person.phone} label="phone number" />
        <a
          href={telHref}
          className={`${linkClass} inline-flex items-center gap-1.5`}
        >
          <Phone className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span>Call</span>
        </a>
      </span>,
    ]);
  items.push(["Joined", day(person.joinedAt)]);
  if (organization)
    items.push([
      "Organisation",
      can("organizations.manage") ? (
        <Link
          key="org"
          href={`${basePath}/organizations/${organization.id}`}
          className={linkClass}
        >
          {organization.name}
        </Link>
      ) : (
        organization.name
      ),
    ]);
  return (
    <Panel
      title={person.name ?? "Unknown user"}
      action={
        can("users.read") && (
          <PanelLink href={`${basePath}/users/${person.id}`}>
            Open person
          </PanelLink>
        )
      }
    >
      <Lines items={items} />
    </Panel>
  );
}

function PastCases({ data }: Readonly<{ data: CaseWorkspace }>) {
  const { basePath } = useBackofficeCapability();
  const open = data.duplicateOpenCases ?? [];
  if (data.pastCases.length === 0 && open.length === 0) return null;
  return (
    <Panel title="Their other cases">
      <PanelRows>
        {open.map((c) => (
          <li key={c.id} className="px-4 py-2.5 text-sm sm:px-5">
            <Link href={`${basePath}/support/c_${c.id}`} className={linkClass}>
              {c.reference}
            </Link>
            <p className="text-[13px] text-muted-foreground">
              Open now · {c.title}
            </p>
          </li>
        ))}
        {data.pastCases.map((c) => (
          <li key={c.key} className="px-4 py-2.5 text-sm sm:px-5">
            <Link href={`${basePath}/support/${c.key}`} className={linkClass}>
              {c.subject}
            </Link>
            <p className="text-[13px] text-muted-foreground">
              {caseStatus(c.status).label} · {day(c.at)}
            </p>
          </li>
        ))}
      </PanelRows>
    </Panel>
  );
}

const HISTORY_SHOWN = 5;

function History({
  events,
}: Readonly<{ events: NonNullable<CaseWorkspace["events"]> }>) {
  const [all, setAll] = useState(false);
  const shown = all ? events : events.slice(-HISTORY_SHOWN);
  return (
    <Panel title="What happened to this case">
      <PanelRows>
        {shown.map((ev) => (
          <li key={ev.id} className="px-4 py-2.5 text-sm sm:px-5">
            <p>
              {ev.actorName ?? "System"} · {humanizeEnum(ev.kind)}
            </p>
            <p className="break-words text-[13px] text-muted-foreground">
              {ev.summary ??
                ((ev.fromValue || ev.toValue) &&
                  `${ev.fromValue ?? "—"} → ${ev.toValue ?? "—"}`)}
            </p>
            {ev.note && <p className="break-words text-[13px]">{ev.note}</p>}
            <p className="text-xs text-muted-foreground">{day(ev.createdAt)}</p>
          </li>
        ))}
      </PanelRows>
      {events.length > shown.length && (
        <div className="border-t border-border px-4 py-2 sm:px-5">
          <Button
            variant="ghost"
            className="min-h-10"
            onClick={() => setAll(true)}
          >
            Show all {events.length}
          </Button>
        </div>
      )}
    </Panel>
  );
}

function RecentErrors({
  issues,
}: Readonly<{
  issues: NonNullable<NonNullable<CaseWorkspace["sentryIssues"]>["issues"]>;
}>) {
  return (
    <Panel title="Recent errors">
      {issues.length === 0 ? (
        <p className="px-4 py-3 text-sm text-muted-foreground sm:px-5">
          No unresolved errors in the last 14 days.
        </p>
      ) : (
        <PanelRows>
          {issues.map((issue) => (
            <li key={issue.shortId} className="px-4 py-2.5 text-sm sm:px-5">
              <a
                href={issue.permalink}
                target="_blank"
                rel="noopener noreferrer"
                className={`${linkClass} inline-flex items-center gap-1 break-words`}
              >
                <span>
                  {issue.shortId} · {issue.title}
                </span>
                <ExternalLink className="h-3 w-3 shrink-0" aria-hidden />
              </a>
              <p className="text-[13px] text-muted-foreground">
                {issue.culprit ?? humanizeEnum(issue.level ?? "error")}
                {issue.lastSeen && <> · {day(issue.lastSeen)}</>}
              </p>
            </li>
          ))}
        </PanelRows>
      )}
    </Panel>
  );
}

/**
 * The facts beside a case. Application errors are shown only to a viewer who
 * can escalate them.
 */
export function CaseDetails({
  data,
  bookingLink,
}: Readonly<{ data: CaseWorkspace; bookingLink?: string }>) {
  const { can } = useBackofficeCapability();
  const { booking, payment, events, sentryIssues } = data;
  return (
    <div className="min-w-0 space-y-6">
      {booking && <BookingFacts booking={booking} href={bookingLink} />}
      {payment && <PaymentFacts data={{ ...data, payment }} />}
      <PersonFacts data={data} />
      <PastCases data={data} />
      {events && events.length > 0 && <History events={events} />}
      {can("engineering.escalate") && sentryIssues?.configured && (
        <RecentErrors issues={sentryIssues.issues ?? []} />
      )}
    </div>
  );
}
