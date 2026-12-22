"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { IncidentRemedyKind } from "@prisma/client";
import Link from "next/link";
import { useState, type ReactNode } from "react";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { ReasonDialog } from "@/components/dashboard/backoffice/money/ReasonDialog";
import { TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";
import { useOpsDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { Section } from "@/components/dashboard/Section";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import { useListParams } from "@/hooks/useListParams";
import { traceHref } from "@/lib/backoffice/entity-trace-types";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import { incidentPhase, isKeyOf } from "@/lib/labels/backoffice-labels";
import { OperatorTime } from "@/lib/time/operator-time";
import {
  fromOperatorWallTime,
  toOperatorWallTime,
} from "@/lib/time/operator-zone";

const QUERY_KEY = ["system-incidents"] as const;
const count = z.number().int().nonnegative();

/** The route's body; a malformed one takes the error path. */
export const incidentsPageSchema = z.object({
  incidents: z.array(
    z.object({
      id: z.string(),
      startsAt: z.string(),
      endsAt: z.string(),
      reason: z.string(),
      declaredBy: z.string().nullable(),
      createdAt: z.string(),
      enumeratedAt: z.string().nullable(),
      reportedAt: z.string().nullable(),
      settledAt: z.string().nullable(),
      remedies: z.object({
        due: count,
        done: count,
        rebooked: count,
        failed: count,
      }),
      failedRemedies: z.array(
        z.object({
          id: z.string(),
          kind: z.string(),
          paymentId: z.string().nullable(),
          error: z.string(),
        }),
      ),
    }),
  ),
  total: count,
  page: z.number().int().positive(),
  pageSize: z.number().int().positive(),
  suggestions: z.array(
    z.object({ startsAt: z.string(), endsAt: z.string(), signals: count }),
  ),
});
type IncidentListRow = z.infer<typeof incidentsPageSchema>["incidents"][number];

const STATES = [
  { value: "open", label: "Open" },
  { value: "resolved", label: "Resolved" },
];

/** What each remedy gives the learner. */
const REMEDY_KIND: Record<IncidentRemedyKind, string> = {
  REFUND_AT_DUE: "Refund",
  REFUND_NOW: "Refund",
  TRIAL_REOFFER: "New trial",
  MENTORSHIP_EXTEND: "Plan extension",
  CLASS_EXISTING: "Class make-up or refund",
};

const remedyWords = (kind: string): string =>
  isKeyOf(REMEDY_KIND, kind) ? REMEDY_KIND[kind] : "Remedy";

async function fetchIncidents(page: number, state: string | null) {
  const query = new URLSearchParams({ page: String(page) });
  if (state) query.set("state", state);
  const res = await fetch(`/api/admin/incidents?${query.toString()}`);
  return readListBody(res, incidentsPageSchema, "Failed to load");
}

/** A card's body: its failure, its empty text, or its rows. */
function ListBody({
  failure,
  empty,
  emptyText,
  children,
}: Readonly<{
  failure: string | null;
  empty: boolean;
  emptyText: string;
  children: ReactNode;
}>) {
  if (failure) return <p className="text-sm text-destructive">{failure}</p>;
  if (empty)
    return <p className="text-sm text-muted-foreground">{emptyText}</p>;
  return <>{children}</>;
}

/** An IST window as typed, or null while either end is empty or malformed. */
export function incidentWindowBody(startsAt: string, endsAt: string) {
  const start = fromOperatorWallTime(startsAt);
  const end = fromOperatorWallTime(endsAt);
  return start && end
    ? { startsAt: start.toISOString(), endsAt: end.toISOString() }
    : null;
}

/**
 * The remedy counts, then each remedy that needs a person with its payment and
 * trace. The list is for a viewer who may act on an incident, in this tree;
 * the route sends it to nobody else.
 */
function Remedies({ incident }: Readonly<{ incident: IncidentListRow }>) {
  const { basePath, can } = useBackofficeCapability();
  const { remedies } = incident;
  const failedRemedies = can("incidents.declare")
    ? incident.failedRemedies
    : [];
  return (
    <div className="space-y-1 text-sm">
      <p className="text-muted-foreground">
        {remedies.due} due, {remedies.done} done, {remedies.rebooked} rebooked
        free, {remedies.failed} need a person
      </p>
      {failedRemedies.length > 0 && (
        <ul className="space-y-1">
          {failedRemedies.map((remedy) => (
            <li key={remedy.id} className="text-xs">
              <span className="font-medium">
                {remedyWords(remedy.kind)} failed
              </span>
              {remedy.error && (
                <span className="text-muted-foreground">: {remedy.error}</span>
              )}
              {remedy.paymentId && (
                <span className="ml-2 space-x-3 whitespace-nowrap">
                  <Link
                    href={`${basePath}/payments/${encodeURIComponent(remedy.paymentId)}`}
                    className="underline underline-offset-2"
                  >
                    Payment
                  </Link>
                  <Link
                    href={traceHref(basePath, "payment", remedy.paymentId)}
                    className="underline underline-offset-2"
                  >
                    Trace
                  </Link>
                </span>
              )}
            </li>
          ))}
          {remedies.failed > failedRemedies.length && (
            <li className="text-xs text-muted-foreground">
              Showing the oldest {failedRemedies.length} of {remedies.failed}.
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

const COLUMNS: ResponsiveColumn<IncidentListRow>[] = [
  {
    key: "window",
    header: "Outage",
    primary: true,
    cell: (i) => (
      <div>
        <p className="font-medium">
          <OperatorTime value={i.startsAt} /> to{" "}
          <OperatorTime value={i.endsAt} />
        </p>
        <p className="text-muted-foreground">{i.reason}</p>
      </div>
    ),
  },
  {
    key: "status",
    header: "Status",
    cell: (i) => <StatusBadge {...incidentPhase(i)} size="sm" />,
  },
  {
    key: "remedies",
    header: "Remedies",
    cell: (i) => <Remedies incident={i} />,
  },
  {
    key: "declaredBy",
    header: "Declared by",
    cell: (i) => i.declaredBy ?? "—",
  },
];

/** The row's Settle now button, offered until the incident is settled and while a remedy that gave up can be tried again. */
function settleAction(onSettle: (incident: IncidentListRow) => void) {
  return (i: IncidentListRow) =>
    i.settledAt && i.remedies.failed === 0 ? null : (
      <Button variant="outline" size="sm" onClick={() => onSettle(i)}>
        Settle now
      </Button>
    );
}

/**
 * Declared platform incidents, newest first, and the hours that look like one.
 * The suggestions never declare anything; an admin declares a window here.
 */
export function IncidentsTab({
  canDeclare,
}: Readonly<{ canDeclare: boolean }>) {
  const { page, filters, setPage, setFilter } = useListParams({
    filterKeys: ["state"] as const,
  });
  const state = filters.state;
  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState("");
  const [declaring, setDeclaring] = useState(false);
  const [settling, setSettling] = useState<IncidentListRow | null>(null);
  const { data, error, refetch } = useQuery({
    queryKey: [...QUERY_KEY, state, page],
    queryFn: () => fetchIncidents(page, state),
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  });
  const declare = useOpsDoor({
    success: "Incident declared",
    invalidate: [QUERY_KEY],
    onDone: () => setDeclaring(false),
  });
  const settle = useOpsDoor({
    success: "Settle run finished",
    invalidate: [QUERY_KEY],
    onDone: () => setSettling(null),
  });
  const failed = Boolean(error) && !data;
  const suggestions = data?.suggestions ?? [];
  const declared = incidentWindowBody(startsAt, endsAt);
  const windowReady = declared !== null;

  return (
    <div className="space-y-6">
      {failed ? (
        <ErrorState
          title="Incidents could not load."
          onRetry={() => void refetch()}
        />
      ) : (
        <div className="space-y-2">
          <ResponsiveTable<IncidentListRow>
            columns={COLUMNS}
            rows={data?.incidents ?? []}
            getRowId={(i) => i.id}
            isLoading={!data}
            toolbar={
              <FilterBar
                chips={{
                  label: "State",
                  options: STATES,
                  value: state,
                  onChange: (value) => setFilter("state", value),
                  clearable: true,
                }}
              />
            }
            rowActions={canDeclare ? settleAction(setSettling) : undefined}
            empty={
              state ? (
                <NoResults
                  title={`No ${state === "open" ? "open" : "resolved"} incidents`}
                  onClear={() => setFilter("state", null)}
                />
              ) : (
                <EmptyState title="No incident has been declared." />
              )
            }
          />
          <TablePagination
            page={page}
            pageSize={data?.pageSize ?? 20}
            total={data?.total ?? 0}
            onPageChange={setPage}
          />
        </div>
      )}
      <Section variant="card" title="Hours that look like an outage">
        <ListBody
          failure={failed ? "Outage signals could not load." : null}
          empty={suggestions.length === 0}
          emptyText="No hour in the last 7 days stands out from the baseline."
        >
          <ul className="divide-y divide-border">
            {suggestions.map((s) => (
              <li
                key={s.startsAt}
                className="flex flex-wrap items-center justify-between gap-3 py-2 text-sm"
              >
                <span>
                  <OperatorTime value={s.startsAt} /> to{" "}
                  <OperatorTime value={s.endsAt} />: {s.signals} signals
                </span>
                {canDeclare && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setStartsAt(toOperatorWallTime(s.startsAt));
                      setEndsAt(toOperatorWallTime(s.endsAt));
                    }}
                  >
                    Declare this window
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </ListBody>
        <p className="mt-3 text-sm text-muted-foreground">
          Signals are unverified or outage session verdicts, unexpected call
          ends and failed webhooks. Nothing here declares an incident.
        </p>
      </Section>
      {canDeclare && (
        <Section variant="card" title="Declare an incident">
          <div className="flex flex-wrap items-end gap-4">
            <div className="space-y-1.5">
              <Label htmlFor="incident-starts">Started (IST)</Label>
              <Input
                id="incident-starts"
                type="datetime-local"
                value={startsAt}
                onChange={(e) => setStartsAt(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="incident-ends">Ended (IST)</Label>
              <Input
                id="incident-ends"
                type="datetime-local"
                value={endsAt}
                onChange={(e) => setEndsAt(e.target.value)}
              />
            </div>
            <Button disabled={!windowReady} onClick={() => setDeclaring(true)}>
              Declare
            </Button>
            <p className="w-full text-sm text-muted-foreground">
              The window must have ended within the last 7 days and last at most
              24 hours. A declared incident cannot be edited; declare a new one
              to correct it, or overturn one session from its booking.
            </p>
          </div>
        </Section>
      )}
      <ReasonDialog
        open={declaring}
        onOpenChange={(o) => !o && setDeclaring(false)}
        title="Declare a platform incident"
        description="Only sessions that overlap the window are touched; if none do, nothing is refunded."
        confirmLabel="Declare"
        pending={declare.isPending}
        canConfirm={windowReady}
        requireTyped={TYPED_CONFIRM_WORDS.refund}
        warning="Within about an hour every session that overlaps this window is voided and each affected booking gets its remedy, refunds included. This cannot be undone."
        onConfirm={(reason, typed) =>
          declared &&
          declare.mutate({
            url: "/api/admin/incidents",
            body: { ...declared, reason, confirm: typed },
          })
        }
      />
      <ReasonDialog
        open={settling !== null}
        onOpenChange={(o) => !o && setSettling(null)}
        title="Settle this incident now"
        description="Remedies that need a person are tried again. If it is already being settled, nothing starts twice."
        confirmLabel="Settle"
        pending={settle.isPending}
        requireTyped={TYPED_CONFIRM_WORDS.refund}
        warning="Every session that overlaps the window is voided and each affected booking's remedy is sent, refunds included. This cannot be undone."
        onConfirm={(reason, typed) =>
          settling &&
          settle.mutate({
            url: `/api/admin/incidents/${settling.id}/settle`,
            body: { reason, confirm: typed },
          })
        }
      />
    </div>
  );
}
