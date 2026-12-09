"use client";

import { StaffCaseResolution } from "@/components/support/resolution/StaffCaseResolution";
import Link from "next/link";
import { ExternalLink, Phone } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { Section } from "@/components/dashboard/Section";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { caseStatus } from "@/lib/labels/backoffice-labels";
import { caseBookingStatus } from "@/lib/support/case-booking-status";
import { buildEngineeringEscalationHref } from "@/lib/support/callback-info";
import { OperatorTime } from "@/lib/time/operator-time";
import { humanizeEnum } from "@/lib/ui/tone";
import type { CaseBooking, CaseWorkspace } from "@/types/support-case";
import { CaseChatPanel } from "./CaseChatPanel";

const SETTLED = new Set(["RESOLVED", "CLOSED"]);

const day = (iso: string | null) =>
  iso ? <OperatorTime value={iso} kind="date" /> : "—";

const linkClass =
  "text-sm font-medium text-foreground underline-offset-4 hover:underline";

function Facts({ items }: Readonly<{ items: [string, ReactNode][] }>) {
  return (
    <dl className="space-y-2 text-sm">
      {items.map(([label, value]) => (
        <div key={label}>
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className="break-words text-foreground">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function bookingStatusLabel(booking: CaseBooking): string {
  return caseBookingStatus(booking)?.label ?? "—";
}

function SentryIssuesSection({
  sentryIssues,
}: Readonly<{ sentryIssues: NonNullable<CaseWorkspace["sentryIssues"]> }>) {
  const issues = sentryIssues.issues ?? [];
  if (issues.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No unresolved errors in the last 14 days.
      </p>
    );
  }
  return (
    <ul className="space-y-2">
      {issues.map((issue) => (
        <li key={issue.shortId} className="text-sm">
          <a
            href={issue.permalink}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 font-medium text-foreground underline-offset-4 hover:underline"
          >
            <span>
              {issue.shortId} · {issue.title}
            </span>
            <ExternalLink className="h-3 w-3 shrink-0" aria-hidden />
          </a>
          <p className="text-xs text-muted-foreground">
            {issue.culprit || issue.lastSeen ? (
              <>
                {issue.culprit}
                {issue.culprit && issue.lastSeen ? " · " : null}
                {issue.lastSeen ? day(issue.lastSeen) : null}
              </>
            ) : (
              humanizeEnum(issue.level ?? "error")
            )}
          </p>
        </li>
      ))}
    </ul>
  );
}

/**
 * The case's right-hand column: Act first, with every action's form in view while
 * the case is open, then Context. Application errors and the engineering
 * escalation are shown only to a viewer who can escalate.
 */
export function CaseDetails({
  data,
  resolving,
  onResolve,
}: Readonly<{
  data: CaseWorkspace;
  resolving: boolean;
  onResolve: () => void;
}>) {
  const { basePath, can } = useBackofficeCapability();
  const { person, booking, organization } = data;
  const settled = SETTLED.has(data.status);
  // Act follows the case's state until the operator opens or closes it on this case.
  const [actChoice, setActChoice] = useState<{
    caseId: string;
    open: boolean;
  } | null>(null);
  const actOpen = actChoice?.caseId === data.caseId ? actChoice.open : !settled;
  const phone = person.phone;
  const callbackRequested = Boolean(person.callbackRequested);
  const telHref = phone ? `tel:${phone.replace(/[^\d+]/g, "")}` : null;
  const canEscalate = can("engineering.escalate");
  const refundHref =
    data.payment && can("refunds.manage") && data.payment.status === "SUCCEEDED"
      ? `${basePath}/payments/${data.payment.id}?refund=1`
      : undefined;

  const personItems: [string, ReactNode][] = [
    ["Name", person.name ?? "—"],
    ["Role", humanizeEnum(person.role) || "—"],
  ];
  if (person.email) {
    personItems.push([
      "Email",
      <CopyId key="email" value={person.email} label="email" />,
    ]);
  }
  if (phone && telHref) {
    personItems.push([
      callbackRequested ? "Callback" : "Phone",
      <div key="phone-row" className="flex flex-wrap items-center gap-2">
        <CopyId value={phone} label="phone number" />
        <a
          href={telHref}
          className="inline-flex items-center gap-1.5 font-medium text-foreground underline-offset-4 hover:underline"
        >
          <Phone className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span>Call</span>
        </a>
        {callbackRequested && (
          <Badge variant="destructive" className="text-[11px]">
            Callback requested
          </Badge>
        )}
      </div>,
    ]);
  }
  personItems.push(["Joined", day(person.joinedAt)]);

  return (
    <div className="space-y-6">
      <section aria-labelledby="case-act" className="space-y-4">
        <div className="flex items-center justify-between gap-2">
          <h3 id="case-act" className="text-sm font-semibold">
            Act
          </h3>
          {settled && (
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs"
              aria-expanded={actOpen}
              onClick={() =>
                setActChoice({ caseId: data.caseId, open: !actOpen })
              }
            >
              {actOpen ? "Hide actions" : "Show actions"}
            </Button>
          )}
        </div>
        {actOpen && (
          <>
            {!settled && (
              <Button
                size="sm"
                variant="outline"
                disabled={resolving}
                onClick={onResolve}
              >
                Resolve
              </Button>
            )}
            <StaffCaseResolution
              caseId={data.caseId}
              paymentId={data.payment?.id}
              paymentRail={data.payment?.rail}
              basePath={basePath}
              refundHref={refundHref}
            />
          </>
        )}
      </section>

      <section aria-labelledby="case-context" className="space-y-5">
        <h3 id="case-context" className="text-sm font-semibold">
          Context
        </h3>
        {can("supportChat.read") && <CaseChatPanel caseId={data.caseId} />}
        <Section title="Person">
          <Facts items={personItems} />
        </Section>

        {booking && (
          <Section title="Booking">
            <Facts
              items={[
                ["Session", `${booking.title} · ${humanizeEnum(booking.kind)}`],
                ["Expert", booking.expertName ?? "—"],
                ["Learner", booking.learnerName ?? "—"],
                [
                  "Dates",
                  booking.lastStartsAt &&
                  booking.lastStartsAt !== booking.firstStartsAt ? (
                    <>
                      {day(booking.firstStartsAt)} – {day(booking.lastStartsAt)}
                    </>
                  ) : (
                    day(booking.firstStartsAt)
                  ),
                ],
                ["Status", bookingStatusLabel(booking)],
              ]}
            />
          </Section>
        )}

        {organization && (
          <Section title="Organisation">
            <p className="text-sm text-foreground">{organization.name}</p>
            {can("organizations.manage") && (
              <Link
                href={`${basePath}/organizations/${organization.id}`}
                className={`${linkClass} mt-2 inline-block`}
              >
                Open organisation
              </Link>
            )}
          </Section>
        )}

        <Section title="Past cases">
          {data.pastCases.length === 0 ? (
            <p className="text-sm text-muted-foreground">No earlier cases.</p>
          ) : (
            <ul className="space-y-2">
              {data.pastCases.map((c) => (
                <li key={c.key} className="text-sm">
                  <Link
                    href={`${basePath}/support/${c.key}`}
                    className={linkClass}
                  >
                    {c.subject}
                  </Link>
                  <p className="text-xs text-muted-foreground">
                    {caseStatus(c.status).label} · {day(c.at)}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </Section>

        {canEscalate && data.sentryIssues?.configured && (
          <Section title="Recent errors">
            <SentryIssuesSection sentryIssues={data.sentryIssues} />
          </Section>
        )}

        {data.events && data.events.length > 0 && (
          <Section title="History">
            <details className="text-xs">
              <summary className="cursor-pointer font-medium text-foreground">
                Audit trail ({data.events.length})
              </summary>
              <ul className="mt-2 space-y-2 border-l border-border pl-2.5">
                {data.events.map((ev) => (
                  <li key={ev.id} className="space-y-0.5">
                    <p className="font-medium text-foreground">
                      {ev.actorName ?? "System"} · {humanizeEnum(ev.kind)}
                    </p>
                    {ev.summary ? (
                      <p className="text-muted-foreground">{ev.summary}</p>
                    ) : (
                      (ev.fromValue || ev.toValue) && (
                        <p className="text-muted-foreground">
                          {ev.fromValue ?? "—"} → {ev.toValue ?? "—"}
                        </p>
                      )
                    )}
                    {ev.note && (
                      <p className="italic text-foreground">{ev.note}</p>
                    )}
                    <p className="text-[11px] text-muted-foreground">
                      {day(ev.createdAt)}
                    </p>
                  </li>
                ))}
              </ul>
            </details>
          </Section>
        )}

        {canEscalate && (
          <Section title="Engineering">
            <a
              href={buildEngineeringEscalationHref({
                key: data.key,
                reference: data.reference,
              })}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 text-sm font-medium text-foreground underline-offset-4 hover:underline"
            >
              <span>Escalate to Engineering (GitHub Issue)</span>
              <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden />
            </a>
          </Section>
        )}
      </section>
    </div>
  );
}
