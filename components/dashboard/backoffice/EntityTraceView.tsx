"use client";

import { useRouter } from "next/navigation";
import { useEffect, type ReactNode } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  TRACE_KIND_LABEL,
  TraceEmpty,
  TraceTimeline,
} from "@/components/dashboard/backoffice/trace/TraceTimeline";
import {
  DashboardContent,
  PageHeader,
} from "@/components/dashboard/PageScaffold";
import { Section } from "@/components/dashboard/Section";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import { useViewCase } from "@/hooks/usePaymentView";
import {
  traceHref,
  type EntityTrace,
  type TraceCandidates,
  type TraceKind,
} from "@/lib/backoffice/entity-trace-types";
import type { LookupResult } from "@/lib/backoffice/lookup-query";
import { forCase } from "@/lib/backoffice/payment-view-request";
import { OperatorTime } from "@/lib/time/operator-time";
import { humanizeEnum } from "@/lib/ui/tone";
import { formatCurrencyAmount } from "@/utils/formatting";

/** A found record with the trace it opens. */
export type TraceMatch = LookupResult & {
  trace: NonNullable<LookupResult["trace"]>;
};

/** Where a trace link goes, with the support case this page was opened for. */
type TraceLink = (kind: TraceKind, id: string) => string;

export type EntityTraceViewProps =
  | { mode: "lookup"; invalid: boolean; query?: string }
  | { mode: "missing"; kind: TraceKind; id: string }
  | { mode: "nothing"; query: string }
  | { mode: "matches"; query: string; matches: TraceMatch[] }
  | {
      mode: "user";
      candidates: TraceCandidates;
      query?: string;
      openId?: string;
    }
  | { mode: "trace"; trace: EntityTrace; query?: string; openId?: string };

/** What the lookup box shows: the text typed, or the id the page is tracing now. */
export function lookupText(props: EntityTraceViewProps): string {
  switch (props.mode) {
    case "trace":
      return props.query ?? props.trace.id;
    case "user":
      return props.query ?? props.candidates.userId;
    case "missing":
      return props.id;
    case "nothing":
    case "matches":
      return props.query;
    case "lookup":
      return props.query ?? "";
  }
}

/** A GET form, so a trace is a shareable URL and needs no client state. */
function LookupForm({
  basePath,
  invalid,
  text,
}: Readonly<{ basePath: string; invalid: boolean; text: string }>) {
  return (
    <Section title="Look up" variant="card">
      <form
        action={`${basePath}/trace`}
        method="get"
        className="flex flex-wrap items-end gap-2"
      >
        <div className="flex min-w-72 flex-1 flex-col gap-1">
          <label htmlFor="trace-q" className="text-xs text-muted-foreground">
            Record to trace
          </label>
          <Input
            id="trace-q"
            name="q"
            defaultValue={text}
            required
            maxLength={200}
            autoComplete="off"
            aria-invalid={invalid}
            aria-describedby={invalid ? "trace-q-hint" : undefined}
            placeholder="Email, phone, pay_, order_ or rfnd_ ID, case reference or internal ID"
          />
        </div>
        <Button type="submit">Trace</Button>
      </form>
      {invalid && (
        <p id="trace-q-hint" className="mt-2 text-sm text-destructive">
          That is not a valid id. Ids are letters, digits, dashes and
          underscores.
        </p>
      )}
    </Section>
  );
}

type CandidatePayment = TraceCandidates["payments"][number];
type CandidateBooking = TraceCandidates["appointments"][number];

const CANDIDATE_PAYMENT_COLUMNS: ResponsiveColumn<CandidatePayment>[] = [
  {
    key: "amount",
    header: "Amount",
    primary: true,
    cell: (p) => formatCurrencyAmount(p.amountPaise, p.currency),
  },
  { key: "status", header: "Status", cell: (p) => humanizeEnum(p.status) },
  {
    key: "when",
    header: "Created",
    cell: (p) => <OperatorTime value={p.createdAt} />,
  },
];

const CANDIDATE_BOOKING_COLUMNS: ResponsiveColumn<CandidateBooking>[] = [
  {
    key: "type",
    header: "Booking",
    primary: true,
    cell: (a) => humanizeEnum(a.type),
  },
  { key: "role", header: "As", cell: (a) => humanizeEnum(a.role) },
  {
    key: "when",
    header: "Created",
    cell: (a) => <OperatorTime value={a.createdAt} />,
  },
];

function UserPicker({
  linkTo,
  candidates,
}: Readonly<{ linkTo: TraceLink; candidates: TraceCandidates }>) {
  return (
    <>
      <Section
        title={`Payments of ${candidates.name}`}
        description="The most recent payments. Pick one to trace."
      >
        <ResponsiveTable
          columns={CANDIDATE_PAYMENT_COLUMNS}
          rows={candidates.payments}
          getRowId={(p) => p.id}
          getRowHref={(p) => linkTo("payment", p.id)}
          empty={<TraceEmpty>No payments.</TraceEmpty>}
        />
      </Section>
      <Section
        title={`Bookings of ${candidates.name}`}
        description="The most recent seats. Pick one to trace."
      >
        <ResponsiveTable
          columns={CANDIDATE_BOOKING_COLUMNS}
          rows={candidates.appointments}
          getRowId={(a) => a.id}
          getRowHref={(a) => linkTo("appointment", a.id)}
          empty={<TraceEmpty>No bookings.</TraceEmpty>}
        />
      </Section>
    </>
  );
}

const MATCH_COLUMNS: ResponsiveColumn<TraceMatch>[] = [
  { key: "record", header: "Record", primary: true, cell: (m) => m.title },
  { key: "detail", header: "Detail", cell: (m) => m.detail },
  { key: "kind", header: "Kind", cell: (m) => humanizeEnum(m.kind) },
];

/** Several records answer the text: each opens its own trace. */
function MatchPicker({
  linkTo,
  matches,
}: Readonly<{ linkTo: TraceLink; matches: TraceMatch[] }>) {
  return (
    <Section title="Several records match" description="Pick the one to trace.">
      <ResponsiveTable
        columns={MATCH_COLUMNS}
        rows={matches}
        getRowId={(m) => `${m.kind}:${m.id}`}
        getRowHref={(m) => linkTo(m.trace.kind, m.trace.id)}
      />
    </Section>
  );
}

function traceBody(props: EntityTraceViewProps, linkTo: TraceLink): ReactNode {
  switch (props.mode) {
    case "missing":
      return (
        <TraceEmpty>
          No {TRACE_KIND_LABEL[props.kind].toLowerCase()} has the id {props.id}.
        </TraceEmpty>
      );
    case "nothing":
      return (
        <TraceEmpty>
          Nothing to trace matches &ldquo;{props.query}&rdquo;.
        </TraceEmpty>
      );
    case "matches":
      return <MatchPicker linkTo={linkTo} matches={props.matches} />;
    case "user":
      return <UserPicker linkTo={linkTo} candidates={props.candidates} />;
    case "trace":
      return <TraceTimeline trace={props.trace} />;
    case "lookup":
      return null;
  }
}

/** The opens this browser tab has shown. */
const shownOpens = new Set<string>();

/** Going back can show a trace from the router's own copy, which no server read logged; then it is read again. */
function ReadEachOpen({ openId }: Readonly<{ openId: string }>) {
  const router = useRouter();
  useEffect(() => {
    if (shownOpens.has(openId)) router.refresh();
    shownOpens.add(openId);
  }, [openId, router]);
  return null;
}

/** The read-only entity trace: one payment's or booking's life as a timeline. */
export function EntityTraceView(props: Readonly<EntityTraceViewProps>) {
  const { basePath } = useBackofficeCapability();
  const caseId = useViewCase();
  const openId = "openId" in props ? props.openId : undefined;
  const text = lookupText(props);
  return (
    <>
      {openId && <ReadEachOpen openId={openId} />}
      <PageHeader title="Trace" />
      <DashboardContent>
        <LookupForm
          // A new trace remounts the form, so its text follows the URL.
          key={text}
          basePath={basePath}
          invalid={props.mode === "lookup" && props.invalid}
          text={text}
        />
        {traceBody(props, (kind, id) =>
          forCase(traceHref(basePath, kind, id), caseId),
        )}
      </DashboardContent>
    </>
  );
}
